import { generateText } from "ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemongoMiddlewareCore } from "./middleware-core.js"
import { withMemongo } from "./vercel/index.js"

let sent: Array<Record<string, unknown>>

beforeEach(() => {
	sent = []
	vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
		sent.push(JSON.parse(String(init?.body)))
		return Response.json({ ok: true, rendered: "memory" })
	})
	vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

const options = { apiUrl: "http://memory.test", apiKey: "key" }
const turn = { user: "question" }

describe("a userId without an agentId", () => {
	it("keeps the user id as the agent id and warns once", async () => {
		const core = createMemongoMiddlewareCore({ ...options, userId: "dana" })
		await core.getContextBundle({ sessionId: "s" }, "question")
		await core.captureTurn({ sessionId: "s" }, turn)
		await core.captureTurn({ userId: "bob" }, turn)
		expect(sent.map((body) => [body.agentId, body.scopeRef])).toEqual([
			["dana", undefined],
			["dana", undefined],
			["bob", undefined],
		])
		expect(console.warn).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("agentId"),
		)
	})

	it("does not warn when the agent is named", async () => {
		await createMemongoMiddlewareCore({
			...options,
			agentId: "bot",
			userId: "dana",
		}).captureTurn({}, turn)
		expect(console.warn).not.toHaveBeenCalled()
	})

	it.each(["main", " main "])("refuses the user id %j", async (userId) => {
		const onError = vi.fn()
		const core = createMemongoMiddlewareCore({ ...options, onError })
		expect(await core.getContextBundle({ userId }, "question")).toBe("")
		await core.captureTurn({ userId }, turn)
		expect(sent).toEqual([])
		expect(onError.mock.calls.map((call) => call[1])).toEqual([
			"inject",
			"capture",
		])
	})
})

describe("an unusable userId", () => {
	it.each([
		{ agentId: "bot", scope: "agent" as const },
		{ agentId: "bot", scope: "tenant" as const, scopeRef: "tenant-a" },
		{ agentId: "bot", scopeRef: "org-a" },
		{ scope: "agent" as const },
	])("sends nothing even beside %j", async (owner) => {
		const onError = vi.fn()
		const core = createMemongoMiddlewareCore({ ...options, ...owner, onError })
		await core.getContextBundle({ userId: " " }, "question")
		await core.captureTurn({ userId: " " }, turn)
		expect(sent).toEqual([])
		expect(onError).toHaveBeenCalledTimes(2)
	})

	it("is reported rather than thrown when it is not a string", async () => {
		const onError = vi.fn()
		const core = createMemongoMiddlewareCore({
			...options,
			userId: (2 ** 53) as unknown as string,
			scope: "agent",
			onError,
		})
		await core.captureTurn({}, turn)
		expect(sent).toEqual([])
		expect(onError).toHaveBeenCalledTimes(1)
	})
})

type Model = Parameters<typeof withMemongo>[0]
const model = {
	specificationVersion: "v2",
	provider: "fixture",
	modelId: "fixture",
	supportedUrls: {},
	doGenerate: async () => ({
		content: [{ type: "text", text: "ok" }],
		finishReason: "stop",
		usage: {},
		warnings: [],
	}),
} as unknown as Model

async function generate(
	wrapped: Model,
	memongo: Record<string, string | number | null>,
) {
	await (
		wrapped as unknown as { doGenerate: (p: unknown) => unknown }
	).doGenerate({
		prompt: [{ role: "user", content: [{ type: "text", text: "salary" }] }],
		providerOptions: { memongo },
	})
}

describe("a null userId", () => {
	it.each([
		["beside an agent", { agentId: "bot" }],
		["over a constructor user", { agentId: "bot", userId: "dana" }],
	])("is refused from a request %s", async (_name, owner) => {
		const onError = vi.fn()
		await generate(withMemongo(model, { ...options, ...owner, onError }), {
			userId: null,
		})
		expect(sent).toEqual([])
		expect(onError).toHaveBeenCalled()
	})

	it("is refused from the constructor", async () => {
		const onError = vi.fn()
		await createMemongoMiddlewareCore({
			...options,
			agentId: "bot",
			userId: null as unknown as string,
			onError,
		}).captureTurn({}, turn)
		expect(sent).toEqual([])
		expect(onError).toHaveBeenCalledTimes(1)
	})
})

describe("a userId key with no value", () => {
	const bot = { ...options, agentId: "bot" }
	const visitor = undefined as string | undefined

	it.each([
		["the constructor", { userId: visitor }, {}],
		["a request", {}, { userId: visitor }],
		[
			"a request over a constructor user",
			{ userId: "dana" },
			{ userId: visitor },
		],
	])("is a lost id in %s", async (_name, constructed, requested) => {
		const onError = vi.fn()
		const core = createMemongoMiddlewareCore({
			...bot,
			...constructed,
			onError,
		})
		expect(await core.getContextBundle(requested, "question")).toBe("")
		await core.captureTurn(requested, turn)
		expect(sent).toEqual([])
		expect(onError.mock.calls.map((call) => call[1])).toEqual([
			"inject",
			"capture",
		])
		expect(String(onError.mock.calls[0]?.[0])).toContain("undefined")
	})

	it("is refused from providerOptions", async () => {
		const onError = vi.fn()
		await generateText({
			model: withMemongo(model, { ...bot, userId: "dana", onError }),
			prompt: "salary",
			providerOptions: { memongo: { userId: visitor as unknown as string } },
		})
		expect(sent).toEqual([])
		expect(onError).toHaveBeenCalled()
	})

	it.each([{}, { memongo: {} }, { memongo: { sessionId: "s" } }])(
		"is not added by the adapter for %j",
		async (providerOptions) => {
			await generateText({
				model: withMemongo(model, { ...bot, userId: "dana" }),
				prompt: "salary",
				providerOptions,
			})
			expect(sent.map((body) => body.scopeRef)).toContain("user:dana")
		},
	)

	it("is not the same as no key, which means no user", async () => {
		await createMemongoMiddlewareCore(bot).captureTurn({}, turn)
		expect(sent).toHaveLength(1)
	})

	it("warns once without onError", async () => {
		const core = createMemongoMiddlewareCore({ ...bot, userId: visitor })
		await core.captureTurn({}, turn)
		await core.captureTurn({}, turn)
		expect(console.warn).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("undefined"),
		)
	})
})

describe("a ref beside a userId", () => {
	const bot = { ...options, agentId: "bot" }

	it.each([
		{ scope: "user" as const, scopeRef: "user:dana" },
		{ scopeRef: "user:dana" },
		{ scope: "tenant" as const, scopeRef: "user:dana" },
		{ scope: "agent" as const, scopeRef: "user:dana" },
		{ scope: "user" as const, scopeRef: "external-bob" },
	])("refuses %j from a request and the constructor", async (owner) => {
		const onError = vi.fn()
		await createMemongoMiddlewareCore({ ...bot, onError }).captureTurn(
			{ userId: "bob", ...owner },
			turn,
		)
		await createMemongoMiddlewareCore({
			...bot,
			userId: "bob",
			...owner,
			onError,
		}).getContextBundle({}, "q")
		await createMemongoMiddlewareCore({
			...bot,
			...owner,
			onError,
		}).captureTurn({ userId: "bob", scope: owner.scope }, turn)
		expect(sent.map((body) => body.scopeRef)).not.toContain(owner.scopeRef)
		expect(onError.mock.calls.length).toBeGreaterThanOrEqual(2)
	})

	it.each([
		{ scope: "user" as const, scopeRef: "user:bob" },
		{ scope: "tenant" as const, scopeRef: "tenant-a" },
		{ scope: "workspace" as const, scopeRef: "w" },
		{ scope: "session" as const, scopeRef: "session:s" },
		{ scope: "global" as const, scopeRef: "global" },
		{ scope: "agent" as const, scopeRef: "agent:bot" },
	])("keeps %j", async (owner) => {
		await createMemongoMiddlewareCore(bot).captureTurn(
			{ userId: "bob", ...owner },
			turn,
		)
		expect(sent).toEqual([expect.objectContaining(owner)])
	})
})

describe("refusal warnings without onError", () => {
	it("are not used up by a network failure, once per reason", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("down")
		})
		const core = createMemongoMiddlewareCore(options)
		await core.captureTurn({ agentId: "bot", userId: "dana" }, turn)
		await core.captureTurn({ userId: "main" }, turn)
		await core.captureTurn({ userId: "main" }, turn)
		await core.captureTurn({ agentId: "bot", userId: " " }, turn)
		await core.captureTurn(
			{ agentId: "bot", userId: "bob", scopeRef: "user:dana" },
			turn,
		)
		expect(console.warn).toHaveBeenCalledTimes(4)
	})
})
