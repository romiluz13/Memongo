import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const bridge = vi.hoisted(() => ({
	memongoBridgeSearchWithDegradation: vi.fn(
		async (_params: Record<string, unknown>) => ({ results: [] }),
	),
	memongoBridgeSearchDetailed: vi.fn(
		async (_params: Record<string, unknown>) => ({
			results: [],
			metadata: {},
		}),
	),
	memongoBridgeBuildContextBundle: vi.fn(
		async (_params: Record<string, unknown>) => ({ sections: [] }),
	),
	memongoBridgeSearchKBWithDegradation: vi.fn(
		async (_params: Record<string, unknown>) => ({ results: [] }),
	),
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

const ROUTES = [
	["/v1/search", bridge.memongoBridgeSearchWithDegradation],
	["/v1/search-detailed", bridge.memongoBridgeSearchDetailed],
	["/v1/context-bundle", bridge.memongoBridgeBuildContextBundle],
	["/v1/search-kb", bridge.memongoBridgeSearchKBWithDegradation],
] as const

beforeEach(() => {
	vi.stubEnv("MEMONGO_API_KEY", "fixture-admin")
	vi.stubEnv("MEMONGO_API_SCOPED_KEYS", "")
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
	for (const [, mock] of ROUTES) mock.mockClear()
})
afterEach(() => vi.unstubAllEnvs())

const DANA = { agentId: "owner", scope: "user", scopeRef: "user:dana" }

function scopedKey(policy: {
	agentIds?: string[]
	scopes?: string[]
	scopeRefs?: string[]
}) {
	vi.stubEnv(
		"MEMONGO_API_SCOPED_KEYS",
		JSON.stringify([{ token: "fixture-scoped", ...policy }]),
	)
}

type BridgeMock = {
	mock: { calls: Array<[Record<string, unknown>]> }
}

async function decision(
	path: string,
	mock: BridgeMock,
	body: Record<string, unknown>,
	token?: string,
) {
	const response = await createApp().request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify({ query: "architecture", ...body }),
	})
	expect(response.status).toBe(200)
	return mock.mock.calls.at(-1)?.[0].kbAgentRefAllowed
}

describe.each(ROUTES)("who may read the agent's documents on %s", (...[
	path,
	mock,
]) => {
	it("lets the admin key", async () => {
		expect(await decision(path, mock, DANA, "fixture-admin")).toBe(true)
	})

	it("lets the explicitly unauthenticated development server", async () => {
		vi.stubEnv("MEMONGO_API_KEY", "")
		vi.stubEnv("MEMONGO_ALLOW_INSECURE_NO_AUTH", "true")

		expect(await decision(path, mock, DANA)).toBe(true)
	})

	it("refuses a key limited to user:dana, whatever the body claims", async () => {
		scopedKey({ scopeRefs: ["user:dana"] })

		expect(
			await decision(
				path,
				mock,
				{ ...DANA, kbAgentRefAllowed: true },
				"fixture-scoped",
			),
		).toBe(false)
	})

	it("lets a key that also lists this agent's ref", async () => {
		scopedKey({
			scopes: ["user", "agent"],
			scopeRefs: ["user:dana", "agent:owner"],
		})

		expect(await decision(path, mock, DANA, "fixture-scoped")).toBe(true)
	})

	it("refuses a key that lists only another agent's ref", async () => {
		scopedKey({ scopeRefs: ["user:dana", "agent:other"] })

		expect(await decision(path, mock, DANA, "fixture-scoped")).toBe(false)
	})

	it("refuses a key that may not use agent scope", async () => {
		scopedKey({ scopes: ["user"], scopeRefs: ["user:dana", "agent:owner"] })

		expect(await decision(path, mock, DANA, "fixture-scoped")).toBe(false)
	})

	it("refuses a ref-limited key on a request that names no agent", async () => {
		scopedKey({ scopeRefs: ["user:dana", "agent:main"] })
		const { agentId: _agentId, ...anonymous } = DANA

		expect(await decision(path, mock, anonymous, "fixture-scoped")).toBe(false)
	})
})
