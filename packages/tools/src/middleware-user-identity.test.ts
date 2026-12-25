import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemongoMiddlewareCore } from "./middleware-core.js"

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
