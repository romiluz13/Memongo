import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// #108: a search route that answers with no results must fail a test. The
// engine's hit reaches the caller unchanged, role and derivation included.

const bridge = vi.hoisted(() => ({
	memongoBridgeSearchWithDegradation: vi.fn(),
	memongoBridgeSearchKBWithDegradation: vi.fn(),
}))
vi.mock(
	"@memongo/memory-bridge",
	() =>
		new Proxy(bridge, {
			get(target, key) {
				if (key === "then") return undefined
				if (key in target) return target[key as keyof typeof target]
				return vi.fn(() => {
					throw new Error("unexpected bridge call")
				})
			},
		}),
)

import { createApp } from "./app.js"

const HIT = {
	path: "conversation/session-1",
	startLine: 1,
	endLine: 1,
	score: 0.9,
	snippet: "User: the spare key is under the blue pot",
	source: "conversation",
	role: "user",
	derivation: "user",
}

beforeEach(() => {
	vi.resetAllMocks()
	vi.stubEnv("MEMONGO_API_KEY", "fixture-admin")
	vi.stubEnv("MEMONGO_API_SCOPED_KEYS", "")
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
})
afterEach(() => {
	vi.unstubAllEnvs()
})

describe("a search that finds something returns it", () => {
	it.each([
		["/v1/search", bridge.memongoBridgeSearchWithDegradation],
		["/v1/search-kb", bridge.memongoBridgeSearchKBWithDegradation],
	])("%s", async (path, search) => {
		search.mockResolvedValue({ results: [HIT] })

		const res = await createApp().request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer fixture-admin",
			},
			body: JSON.stringify({ agentId: "owner", query: "spare key" }),
		})

		expect(res.status).toBe(200)
		await expect(res.json()).resolves.toEqual({ results: [HIT] })
		expect(search).toHaveBeenCalledWith(
			expect.objectContaining({ query: "spare key", agentId: "owner" }),
		)
	})
})
