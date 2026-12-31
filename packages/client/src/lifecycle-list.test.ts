import { afterEach, describe, expect, it, vi } from "vitest"
import { MemongoClient } from "./client.js"

const LISTED = {
	agentId: "main",
	scope: "user",
	scopeRef: "user:dana",
	type: "fact",
	key: "fact-0123456789ab",
	value: "The user moved to Berlin last month",
	validFrom: "2026-01-01T09:00:00.000Z",
	sourceEventIds: ["e1"],
}

/** Answers every call with `items`, after the failures named first. */
function serve(items: unknown[], ...failures: number[]) {
	const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
		const status = failures.shift() ?? 200
		return new Response(JSON.stringify({ items }), {
			status,
			headers: { "Content-Type": "application/json", "Retry-After": "0" },
		})
	})
	vi.stubGlobal("fetch", fetchMock)
	const sent = () =>
		fetchMock.mock.calls.map(([url, init]) => [
			new URL(url).pathname,
			JSON.parse(String(init?.body)),
		])
	return { sent }
}

const client = (userId?: string) =>
	new MemongoClient({
		baseUrl: "http://127.0.0.1:3100",
		maxRetries: 1,
		...(userId ? { userId } : {}),
	})

describe("listing facts", () => {
	afterEach(() => vi.unstubAllGlobals())

	it.each([
		["listFacts", "active"],
		["listUnconfirmedFacts", "unconfirmed"],
	] as const)("%s asks for the %s ones and retries", async (method, state) => {
		const { sent } = serve([LISTED], 503)

		const result = await client()[method]({
			agentId: "bot",
			scope: "user",
			scopeRef: "user:dana",
			limit: 10,
			offset: 20,
		})

		expect(result).toEqual({ items: [LISTED] })
		const call = [
			"/v1/lifecycle/list",
			{
				agentId: "bot",
				scope: "user",
				scopeRef: "user:dana",
				state,
				limit: 10,
				offset: 20,
			},
		]
		expect(sent()).toEqual([call, call])
	})

	it("a pinned client lists its user, and writes back without agentId", async () => {
		const { sent } = serve([LISTED])
		const pinned = client("dana")

		const { items } = await pinned.listUnconfirmedFacts()

		await expect(pinned.writeStructured({ entry: items[0] })).rejects.toThrow(
			"does not take an agentId",
		)
		const { agentId: _agentId, ...entry } = items[0]
		await pinned.writeStructured({ entry })
		expect(sent()).toEqual([
			[
				"/v1/lifecycle/list",
				{ state: "unconfirmed", scope: "user", scopeRef: "user:dana" },
			],
			["/v1/write-structured", { entry }],
		])
	})
})
