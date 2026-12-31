import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const bridge = vi.hoisted(() => ({
	memongoBridgeResolveAgentId: (explicit?: string) => explicit ?? "main",
	memongoBridgeListLifecycleItems: vi.fn(
		async (_params: Record<string, unknown>): Promise<unknown> => ({}),
	),
	memongoBridgeWriteStructuredMemory: vi.fn(
		async (_params: Record<string, unknown>): Promise<unknown> => ({}),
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

const DANA = { scope: "user", scopeRef: "user:dana" }
const LISTED = {
	agentId: "main",
	...DANA,
	type: "fact",
	key: "fact-0123456789ab",
	value: "The user moved to Berlin last month",
	validFrom: "2026-01-01T09:00:00.000Z",
	sourceEventIds: ["e2", "e1"],
}

beforeEach(() => {
	vi.stubEnv("MEMONGO_API_KEY", "fixture-admin")
	vi.stubEnv("MEMONGO_API_SCOPED_KEYS", "")
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
	bridge.memongoBridgeListLifecycleItems
		.mockReset()
		.mockResolvedValue({ items: [LISTED] })
	bridge.memongoBridgeWriteStructuredMemory
		.mockReset()
		.mockResolvedValue({ upserted: true, id: "m1" })
})
afterEach(() => vi.unstubAllEnvs())

async function post(path: string, body: unknown, token = "fixture-admin") {
	const response = await createApp().request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify(body),
	})
	return { status: response.status, body: await response.json() }
}

const list = (body: Record<string, unknown>, token?: string) =>
	post("/v1/lifecycle/list", body, token)

describe("POST /v1/lifecycle/list", () => {
	it("lists stored facts, 50 from the start, unless asked otherwise", async () => {
		expect(await list(DANA)).toEqual({
			status: 200,
			body: { items: [LISTED] },
		})
		expect(bridge.memongoBridgeListLifecycleItems).toHaveBeenLastCalledWith({
			agentId: undefined,
			...DANA,
			state: "active",
			limit: 50,
			offset: 0,
		})

		await list({
			userId: "dana",
			agentId: "bot",
			state: "unconfirmed",
			limit: 100,
			offset: 200,
		})
		expect(bridge.memongoBridgeListLifecycleItems).toHaveBeenLastCalledWith({
			agentId: "bot",
			...DANA,
			state: "unconfirmed",
			limit: 100,
			offset: 200,
		})
	})

	it.each([
		{ state: "invalidated" },
		{ state: null },
		{ limit: 0 },
		{ limit: 101 },
		{ limit: 1.5 },
		{ limit: "10" },
		{ offset: -1 },
		{ offset: 0.5 },
		{ offset: "0" },
		{ scope: "session" },
		{ scope: "workspace" },
		{ scope: "user", scopeRef: undefined },
		{ scope: "tenant", scopeRef: undefined },
		{ scope: "usr" },
	])("refuses a bad state, limit or offset: %o", async (bad) => {
		const response = await list({ ...DANA, scopeRef: undefined, ...bad })

		expect(response.status).toBe(400)
		expect(response.body).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		})
		expect(bridge.memongoBridgeListLifecycleItems).not.toHaveBeenCalled()
	})

	it("answers 400 when the default scope needs a ref, 500 when the read fails", async () => {
		const missing = new Error("scopeRef is required: the default scope is user")
		missing.name = "ScopeRefMissingError"
		bridge.memongoBridgeListLifecycleItems.mockRejectedValueOnce(missing)
		expect((await list({})).status).toBe(400)

		bridge.memongoBridgeListLifecycleItems.mockRejectedValueOnce(
			new Error("socket closed"),
		)
		expect(await list(DANA)).toMatchObject({
			status: 500,
			body: { error: { code: "LIFECYCLE_LIST_FAILED" } },
		})
	})

	it("a scoped key cannot list another ref", async () => {
		vi.stubEnv(
			"MEMONGO_API_SCOPED_KEYS",
			JSON.stringify([
				{ token: "fixture-scoped", scopes: ["user"], scopeRefs: ["user:dana"] },
			]),
		)

		for (const body of [
			{ scope: "user", scopeRef: "user:omer" },
			{ userId: "omer" },
			{ scope: "agent" },
			{},
		]) {
			expect((await list(body, "fixture-scoped")).status).toBe(403)
		}
		expect(bridge.memongoBridgeListLifecycleItems).not.toHaveBeenCalled()
		expect((await list(DANA, "fixture-scoped")).status).toBe(200)
	})

	it("a listed entry is accepted by write-structured, with its state", async () => {
		const { body } = await list({ ...DANA, state: "unconfirmed" })
		const [item] = (body as { items: Array<typeof LISTED> }).items

		const confirmed = await post("/v1/write-structured", { entry: item })
		const rejected = await post("/v1/write-structured", {
			entry: { ...item, state: "invalidated" },
		})

		expect([confirmed.status, rejected.status]).toEqual([200, 200])
		const written = {
			agentId: "main",
			...DANA,
			entry: { ...LISTED, validFrom: new Date(LISTED.validFrom) },
		}
		expect(
			bridge.memongoBridgeWriteStructuredMemory.mock.calls.map(
				([params]) => params,
			),
		).toEqual([
			written,
			{ ...written, entry: { ...written.entry, state: "invalidated" } },
		])
	})
})
