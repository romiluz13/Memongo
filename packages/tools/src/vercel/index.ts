import type { MemongoScope } from "@memongo/client"
// Canonical scope enum from the single contract source (P2.2).
import { MEMORY_SCOPE_VALUES } from "@memongo/lib"
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai"
import { renderMemoryContextBlock } from "../memory-context.js"
import {
	createMemongoMiddlewareCore,
	type MemongoCoreOptions,
	type MemongoRequestIdentity,
	newUserMessage,
} from "../middleware-core.js"
import { _clearCache } from "../cache-identity.js"

export type { MemongoCoreOptions } from "../middleware-core.js"

/** Taken from the installed `ai`, whose provider interface has a new version in each major. */
type CallOptions = Parameters<
	NonNullable<LanguageModelMiddleware["transformParams"]>
>[0]["params"]

/** Retained as a no-op for compatibility with existing imports. */
export { _clearCache }

/* ------------------------------------------------------------------ */
/*  Per-request identity via providerOptions (P1.5)                    */
/*                                                                     */
/*  The Vercel AI SDK's official channel into middleware is            */
/*  `providerOptions` -> `params.providerOptions.memongo`:             */
/*    { agentId?, userId?, scope?, scopeRef?, sessionId?, mode? }       */
/*  Identity is read per request — never from module closures — so     */
/*  concurrent Fluid Compute invocations for different tenants sharing */
/*  one warm process never share retrieved state.                      */
/* ------------------------------------------------------------------ */

const VALID_SCOPES: ReadonlySet<string> = new Set(MEMORY_SCOPE_VALUES)

/** Apps often use numeric ids. Anything else, or a number too large to be exact, becomes a blank, unusable id. */
function idFromOption(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value === "string") return value
	return Number.isSafeInteger(value) ? String(value) : ""
}

function identityFromParams(params: CallOptions): MemongoRequestIdentity {
	const raw = params.providerOptions?.memongo
	if (!raw || typeof raw !== "object") {
		return {}
	}
	const identity: MemongoRequestIdentity = {}
	identity.agentId = idFromOption(raw.agentId)
	// The core reads a userId key with no value as a lost id, so never add one.
	// null is a lost id too.
	if ("userId" in raw) {
		identity.userId = raw.userId === null ? "" : idFromOption(raw.userId)
	}
	identity.scopeRef = idFromOption(raw.scopeRef)
	identity.sessionId = idFromOption(raw.sessionId)
	if (typeof raw.requestId === "string") identity.requestId = raw.requestId
	if (typeof raw.scope === "string" && VALID_SCOPES.has(raw.scope)) {
		identity.scope = raw.scope as MemongoScope
	}
	if (raw.mode === "wake-up" || raw.mode === "full") {
		identity.mode = raw.mode
	}
	return identity
}

/* ------------------------------------------------------------------ */
/*  Helpers: extract user query, extract response text                */
/* ------------------------------------------------------------------ */

function userText(
	message: CallOptions["prompt"][number] | undefined,
): string | undefined {
	if (message?.role !== "user") return undefined
	const text = message.content
		.flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
		.join("\n")
	return text || undefined
}

function extractUserQuery(prompt: CallOptions["prompt"]): string | undefined {
	for (let i = prompt.length - 1; i >= 0; i--) {
		const text = userText(prompt[i])
		if (text) return text
	}
	return undefined
}

function extractResponseText(
	content: Array<{ type: string; text?: string }>,
): string {
	return content
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text!)
		.join("")
}

/* ------------------------------------------------------------------ */
/*  Public API                                                        */
/* ------------------------------------------------------------------ */

// The public contract derives from the declared `ai` peer itself, so it
// follows the consumer's installed major: under ai 5.x both aliases are
// LanguageModelV2 (V2 in, V2 out — today's contract); under ai 7.x the
// peer's own wrapper accepts V2/V3/V4 and returns its V4 wrapper. Keeping
// the aliases as Parameters/ReturnType computations makes the emitted
// declarations resolve against the consumer's `ai`, leaving no undeclared
// @ai-sdk/provider import on the public surface. ai 5.0.237's
// wrapLanguageModel constructs a new V2 object (input extension fields
// are not preserved), so no generic return-model promise is made.
type WrapArg = Parameters<typeof wrapLanguageModel>
export type MemongoModelInput = WrapArg[0]["model"]
export type MemongoWrappedModel = ReturnType<typeof wrapLanguageModel>

export function withMemongo(
	model: MemongoModelInput,
	options: MemongoCoreOptions,
): MemongoWrappedModel {
	const core = createMemongoMiddlewareCore(options)

	const middleware: LanguageModelMiddleware = {
		transformParams: async ({ params }) => {
			const identity = identityFromParams(params)
			const userQuery = extractUserQuery(params.prompt)
			const rendered = await core.getContextBundle(identity, userQuery)

			if (!rendered) return params

			const newPrompt: CallOptions["prompt"] = [
				{
					role: "system" as const,
					content: renderMemoryContextBlock(rendered),
				},
				...params.prompt,
			]
			return { ...params, prompt: newPrompt }
		},

		wrapGenerate: async ({ doGenerate, params }) => {
			const identity = identityFromParams(params)
			const result = await doGenerate()

			// After-turn capture (P1.4). The AI SDK's middleware has
			// no `onEnd` lifecycle callback — only transformParams / wrapGenerate /
			// wrapStream — so capture runs here, after doGenerate resolves. It is
			// awaited so a serverless invocation cannot be frozen before the write
			// lands; captureTurn never throws (failures go to onError).
			const newText = userText(newUserMessage(params.prompt))
			const responseText = extractResponseText(
				result.content as Array<{ type: string; text?: string }>,
			)
			await core.captureTurn(identity, {
				user: newText,
				assistant: responseText,
			})

			return result
		},

		wrapStream: async ({ doStream, params }) => {
			const identity = identityFromParams(params)
			const result = await doStream()

			// Awaited capture of the user message before streaming starts (P1.4).
			const newText = userText(newUserMessage(params.prompt))
			if (newText) {
				await core.captureTurn(identity, { user: newText })
			}

			// Collect streamed text chunks; the TransformStream flush() is the
			// stream equivalent of an onEnd callback — it runs after the last
			// chunk and may return a promise the stream waits for, so the
			// assistant capture is awaited there too.
			const originalStream = result.stream
			const chunks: string[] = []
			const transformedStream = originalStream.pipeThrough(
				new TransformStream({
					transform(chunk, controller) {
						if (chunk.type === "text-delta" && chunk.delta) {
							chunks.push(chunk.delta)
						}
						controller.enqueue(chunk)
					},
					async flush() {
						const fullText = chunks.join("")
						if (fullText) {
							await core.captureTurn(identity, { assistant: fullText })
						}
					},
				}),
			)

			return { ...result, stream: transformedStream }
		},
	}

	return wrapLanguageModel({ model, middleware })
}
