import type {
	LanguageModelV2,
	LanguageModelV2CallOptions,
	LanguageModelV2StreamPart,
} from "@ai-sdk/provider"
import { generateText, isStepCount, jsonSchema, streamText, tool } from "ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemongoMiddlewareCore } from "./middleware-core.js"
import { createOpenAIMiddleware } from "./openai/index.js"
import { withMemongo } from "./vercel/index.js"

const options = {
	apiUrl: "http://127.0.0.1:3847",
	apiKey: "synthetic-test-key",
	agentId: "agent",
	sessionId: "session",
}
type Write = { customId: string; role: string; body: string }
let writes: Write[]
let queries: unknown[]

beforeEach(() => {
	writes = []
	queries = []
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body))
			if (url.includes("/v1/write-event")) {
				writes.push(body as Write)
				return Response.json({ ok: true, eventId: "synthetic" })
			}
			queries.push(body.query)
			return Response.json({ rendered: "" })
		}),
	)
})
afterEach(() => vi.unstubAllGlobals())

function written() {
	return writes.map((write) => [write.role, write.body])
}
function keys() {
	return new Set(writes.map((write) => write.customId))
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }

function textModel(): LanguageModelV2 {
	return {
		specificationVersion: "v2",
		provider: "synthetic",
		modelId: "synthetic",
		supportedUrls: {},
		doGenerate: async () => ({
			content: [{ type: "text", text: "answer" }],
			finishReason: "stop",
			usage,
			warnings: [],
		}),
		doStream: async () => ({
			stream: new ReadableStream<LanguageModelV2StreamPart>({
				start(controller) {
					controller.enqueue({ type: "text-start", id: "text" })
					controller.enqueue({
						type: "text-delta",
						id: "text",
						delta: "answer",
					})
					controller.enqueue({ type: "text-end", id: "text" })
					controller.enqueue({ type: "finish", finishReason: "stop", usage })
					controller.close()
				},
			}),
		}),
	}
}

function userPrompt(...texts: string[]): LanguageModelV2CallOptions {
	return {
		prompt: [
			{ role: "user", content: texts.map((text) => ({ type: "text", text })) },
		],
	}
}

async function drain(stream: ReadableStream<unknown>) {
	const reader = stream.getReader()
	while (!(await reader.read()).done) {}
}

function openAI() {
	return createOpenAIMiddleware(
		{
			chat: {
				completions: {
					create: async (_params: {
						messages: Array<{ role: string; content: string | null }>
					}) => ({
						choices: [{ message: { role: "assistant", content: "answer" } }],
					}),
				},
			},
		},
		options,
	)
}

describe("a repeated message is a new turn", () => {
	const twice = [
		["user", "yes"],
		["assistant", "answer"],
		["user", "yes"],
		["assistant", "answer"],
	]

	it("writes the same core turn twice under different keys", async () => {
		const core = createMemongoMiddlewareCore(options)
		await core.captureTurn({}, { user: "yes", assistant: "answer" })
		await core.captureTurn({}, { user: "yes", assistant: "answer" })
		expect(written()).toEqual(twice)
		expect(keys().size).toBe(4)
	})

	it("writes the same Vercel generate call twice", async () => {
		const wrapped = withMemongo(textModel(), options)
		await wrapped.doGenerate(userPrompt("yes"))
		await wrapped.doGenerate(userPrompt("yes"))
		expect(written()).toEqual(twice)
		expect(keys().size).toBe(4)
	})

	it("writes the same Vercel stream call twice", async () => {
		const wrapped = withMemongo(textModel(), options)
		await drain((await wrapped.doStream(userPrompt("yes"))).stream)
		await drain((await wrapped.doStream(userPrompt("yes"))).stream)
		expect(written()).toEqual(twice)
		expect(keys().size).toBe(4)
	})

	it("writes the same OpenAI call twice", async () => {
		const client = openAI()
		const messages = [{ role: "user", content: "yes" }]
		await client.chat.completions.create({ messages })
		await client.chat.completions.create({ messages })
		expect(written()).toEqual(twice)
		expect(keys().size).toBe(4)
	})

	it("keys two long messages with the same ending apart", async () => {
		const ending = "x".repeat(200)
		const core = createMemongoMiddlewareCore(options)
		await core.captureTurn({}, { user: `first ${ending}` })
		await core.captureTurn({}, { user: `second ${ending}` })
		expect(writes).toHaveLength(2)
		expect(keys().size).toBe(2)
	})
})

/** Calls a tool on the first two steps, then answers. */
function toolLoopModel(): LanguageModelV2 {
	let step = 0
	const next = () => {
		step++
		return step < 3
			? {
					finishReason: "tool-calls" as const,
					part: {
						type: "tool-call" as const,
						toolCallId: `call-${step}`,
						toolName: "lookup",
						input: "{}",
					},
				}
			: {
					finishReason: "stop" as const,
					part: { type: "text" as const, text: "answer" },
				}
	}
	return {
		...textModel(),
		doGenerate: async () => {
			const { part, finishReason } = next()
			return { content: [part], finishReason, usage, warnings: [] }
		},
		doStream: async () => {
			const { part, finishReason } = next()
			const parts: LanguageModelV2StreamPart[] =
				part.type === "text"
					? [
							{ type: "text-start", id: "text" },
							{ type: "text-delta", id: "text", delta: part.text },
							{ type: "text-end", id: "text" },
						]
					: [part]
			return {
				stream: new ReadableStream<LanguageModelV2StreamPart>({
					start(controller) {
						for (const item of parts) controller.enqueue(item)
						controller.enqueue({ type: "finish", finishReason, usage })
						controller.close()
					},
				}),
			}
		},
	}
}

const tools = {
	lookup: tool({
		inputSchema: jsonSchema({ type: "object", properties: {} }),
		execute: async () => "found",
	}),
}

describe("a tool loop is one turn", () => {
	const once = [
		["user", "yes"],
		["assistant", "answer"],
	]
	const requestIds = [{}, { requestId: "turn" }]

	it.each(requestIds)(
		"writes the user message once in a three-step Vercel generate %j",
		async (memongo) => {
			const result = await generateText({
				model: withMemongo(toolLoopModel(), options),
				prompt: "yes",
				tools,
				stopWhen: isStepCount(3),
				providerOptions: { memongo },
			})
			expect(result.steps).toHaveLength(3)
			expect(written()).toEqual(once)
			expect(queries).toEqual(["yes", "yes", "yes"])
		},
	)

	it.each(requestIds)(
		"writes the user message once in a three-step Vercel stream %j",
		async (memongo) => {
			const result = streamText({
				model: withMemongo(toolLoopModel(), options),
				prompt: "yes",
				tools,
				stopWhen: isStepCount(3),
				providerOptions: { memongo },
			})
			expect(await result.steps).toHaveLength(3)
			expect(written()).toEqual(once)
			expect(queries).toEqual(["yes", "yes", "yes"])
		},
	)

	type Message = { role: string; content: string | null }
	const call: Message = { role: "assistant", content: null }
	const found: Message = { role: "tool", content: "found" }
	const user: Message = { role: "user", content: "yes" }
	const steps = [[user], [user, call, found], [user, call, found, call, found]]

	function toolLoopClient() {
		let step = 0
		return createOpenAIMiddleware(
			{
				chat: {
					completions: {
						create: async (_params: {
							messages: Message[]
							stream?: boolean
						}) => ({
							choices: [
								{
									message: {
										role: "assistant",
										content: ++step < 3 ? null : "answer",
									},
								},
							],
						}),
					},
				},
			},
			options,
		)
	}

	it("writes the user message once in a three-step OpenAI loop", async () => {
		const client = toolLoopClient()
		for (const messages of steps) {
			await client.chat.completions.create({ messages })
		}
		expect(written()).toEqual(once)
		expect(queries).toEqual(["yes", "yes", "yes"])
	})

	it("writes the user message once in a three-step OpenAI stream loop", async () => {
		const client = toolLoopClient()
		for (const messages of steps) {
			await client.chat.completions.create({ messages, stream: true })
		}
		expect(written()).toEqual([["user", "yes"]])
		expect(queries).toEqual(["yes", "yes", "yes"])
	})

	it("does not rewrite an answered message when the latest has no text", async () => {
		const wrapped = withMemongo(textModel(), options)
		await wrapped.doGenerate({
			prompt: [
				{ role: "user", content: [{ type: "text", text: "older" }] },
				{ role: "assistant", content: [{ type: "text", text: "prior" }] },
				{
					role: "user",
					content: [{ type: "file", data: "aGk=", mediaType: "image/png" }],
				},
			],
		})
		expect(written()).toEqual([["assistant", "answer"]])
		expect(queries).toEqual(["older"])
	})
})

describe("Vercel multipart user text", () => {
	const text = "first\nsecond"

	it("reads and writes every non-empty text part on generate", async () => {
		const wrapped = withMemongo(textModel(), options)
		await wrapped.doGenerate(userPrompt("first", "", "second"))
		expect(queries).toEqual([text])
		expect(written()).toEqual([
			["user", text],
			["assistant", "answer"],
		])
	})

	it("reads and writes every non-empty text part on stream", async () => {
		const wrapped = withMemongo(textModel(), options)
		await drain(
			(await wrapped.doStream(userPrompt("first", "", "second"))).stream,
		)
		expect(queries).toEqual([text])
		expect(written()).toEqual([
			["user", text],
			["assistant", "answer"],
		])
	})
})

describe("a trailing assistant prefill is not a tool loop", () => {
	const turn = [
		["user", "yes"],
		["assistant", "answer"],
	]
	const prefilled: LanguageModelV2CallOptions = {
		prompt: [
			{ role: "user", content: [{ type: "text", text: "yes" }] },
			{ role: "assistant", content: [{ type: "text", text: "{" }] },
		],
	}

	it("stores the user message on Vercel generate", async () => {
		await withMemongo(textModel(), options).doGenerate(prefilled)
		expect(written()).toEqual(turn)
	})

	it("stores the user message on Vercel stream", async () => {
		const wrapped = withMemongo(textModel(), options)
		await drain((await wrapped.doStream(prefilled)).stream)
		expect(written()).toEqual(turn)
	})

	it("stores the user message on OpenAI", async () => {
		await openAI().chat.completions.create({
			messages: [
				{ role: "user", content: "yes" },
				{ role: "assistant", content: "{" },
			],
		})
		expect(written()).toEqual(turn)
	})
})

describe("OpenAI latest user message", () => {
	it("writes the user message once in a loop with function results", async () => {
		const client = openAI()
		const user = { role: "user", content: "yes" }
		const call = { role: "assistant", content: null }
		const found = { role: "function", content: "found" }
		await client.chat.completions.create({ messages: [user] })
		await client.chat.completions.create({ messages: [user, call, found] })
		expect(written().filter(([role]) => role === "user")).toEqual([
			["user", "yes"],
		])
	})

	it("does not store an earlier message when the latest is empty", async () => {
		await openAI().chat.completions.create({
			messages: [
				{ role: "user", content: "older" },
				{ role: "user", content: "" },
			],
		})
		expect(queries).toEqual(["older"])
		expect(written()).toEqual([["assistant", "answer"]])
	})
})
