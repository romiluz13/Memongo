import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createApp } from "./app.js"

const bridge = vi.hoisted(() => ({
	memongoBridgeWriteConversationEvent: vi.fn(async (_params: unknown) => ({
		eventId: "event1",
		chunkCreated: false,
	})),
	memongoBridgeWriteConversationEventsBatch: vi.fn(
		async (_params: unknown) => [],
	),
	memongoBridgeSearchWithDegradation: vi.fn(async (_params: unknown) => ({
		results: [],
	})),
	memongoBridgeGetState: vi.fn(async (_params: unknown) => ({})),
	memongoBridgeWriteStructuredMemory: vi.fn(async (_params: unknown) => ({})),
	memongoBridgeStatus: vi.fn(async (_params: unknown) => ({})),
	memongoBridgeEraseAgent: vi.fn(async (_params: unknown) => ({})),
	memongoBridgeGetLifecycleItem: vi.fn(async (_params: unknown) => ({})),
	memongoBridgeResolveAgentId: (explicit?: string) =>
		explicit ?? process.env.MEMONGO_AGENT_ID ?? "main",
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

beforeEach(() => {
	vi.clearAllMocks()
	vi.stubEnv("MEMONGO_API_KEY", "admin-secret")
	vi.stubEnv(
		"MEMONGO_API_SCOPED_KEYS",
		JSON.stringify([{ token: "dana-key", scopeRefs: ["user:dana"] }]),
	)
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
	// The developer's own setting must not decide the server's default agent.
	vi.stubEnv("MEMONGO_AGENT_ID", undefined)
})
afterEach(() => vi.unstubAllEnvs())

const event = { role: "user", body: "my salary" }
const dana = { scope: "user", scopeRef: "user:dana" }
const bob = { scope: "user", scopeRef: "user:bob" }

function post(path: string, body: unknown, token = "admin-secret") {
	return createApp().request(path, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	})
}
function get(path: string) {
	return createApp().request(path, {
		headers: { Authorization: "Bearer admin-secret" },
	})
}
const writes = () => bridge.memongoBridgeWriteConversationEvent.mock.calls

describe("userId over raw HTTP", () => {
	it("never gives two users of one session name the same address", async () => {
		await post("/v1/write-event", { ...event, userId: "dana", sessionId: "s" })
		await post("/v1/write-event", { ...event, userId: "bob", sessionId: "s" })
		expect(writes().map(([params]) => params)).toEqual([
			expect.objectContaining({ ...dana, sessionId: "s" }),
			expect.objectContaining({ ...bob, sessionId: "s" }),
		])
	})

	it("reads in the user's scope", async () => {
		await post("/v1/search", { query: "salary", userId: "dana" })
		expect(bridge.memongoBridgeSearchWithDegradation).toHaveBeenCalledWith(
			expect.objectContaining(dana),
		)
		await get("/v1/state?userId=dana")
		expect(bridge.memongoBridgeGetState).toHaveBeenCalledWith(
			expect.objectContaining(dana),
		)
	})

	it("authorizes the address the userId means", async () => {
		const own = await post(
			"/v1/write-event",
			{ ...event, userId: "dana" },
			"dana-key",
		)
		const other = await post(
			"/v1/write-event",
			{ ...event, userId: "bob" },
			"dana-key",
		)
		expect([own.status, other.status]).toEqual([200, 403])
		expect(writes()).toHaveLength(1)
	})

	it("forces the address over a structured entry", async () => {
		await post("/v1/write-structured", {
			entry: { type: "fact", key: "k", value: "v", userId: "dana" },
		})
		expect(bridge.memongoBridgeWriteStructuredMemory).toHaveBeenCalledWith(
			expect.objectContaining(dana),
		)
	})

	it.each<[string, string, Record<string, unknown>]>([
		[
			"a ref naming someone else",
			"/v1/write-event",
			{ userId: "bob", ...dana },
		],
		[
			"a containerTag naming something else",
			"/v1/write-event",
			{ userId: "bob", containerTag: "chat-1" },
		],
		[
			"a scope that does not exist",
			"/v1/write-event",
			{ userId: "bob", scope: "usr" },
		],
		["a blank id", "/v1/write-event", { userId: " " }],
		["a null id", "/v1/write-event", { userId: null }],
		["an inexact id", "/v1/write-event", { userId: 2 ** 53 }],
		[
			"two different ids",
			"/v1/write-structured",
			{ userId: "bob", entry: { type: "fact", userId: "dana" } },
		],
		[
			"a handle of another user",
			"/v1/lifecycle/get",
			{ userId: "bob", handle: { ...dana, agentId: "main" } },
		],
		["erasure", "/v1/admin/erase", { userId: "bob", confirm: "erase" }],
		["a self edit", "/v1/self-edit", { userId: "bob", block: "user" }],
	])("answers 400 to %s", async (_name, path, body) => {
		const response = await post(path, { ...event, ...body })
		expect(response.status).toBe(400)
		expect(await response.json()).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		})
		for (const call of Object.values(bridge)) {
			if (vi.isMockFunction(call)) expect(call).not.toHaveBeenCalled()
		}
	})

	it("answers 400 to a userId on a GET route without a scope", async () => {
		expect((await get("/v1/status?userId=bob")).status).toBe(400)
		expect(bridge.memongoBridgeStatus).not.toHaveBeenCalled()
	})
})

describe("a lifecycle handle beside a userId", () => {
	const handle = {
		...dana,
		family: "structured",
		id: "m1",
		agentId: "main",
		revision: 1,
		state: "active",
		structured: { type: "fact", key: "salary" },
	}
	const get_ = (agentId: string, extra: Record<string, unknown> = {}) =>
		post("/v1/lifecycle/get", {
			userId: "dana",
			handle: { ...handle, agentId },
			...extra,
		})

	it("must belong to the server's default agent", async () => {
		expect((await get_("other-app")).status).toBe(400)
		expect(bridge.memongoBridgeGetLifecycleItem).not.toHaveBeenCalled()
		const own = await get_("main")
		expect(await own.text()).toBe("{}")
	})

	it("follows MEMONGO_AGENT_ID", async () => {
		vi.stubEnv("MEMONGO_AGENT_ID", "ops")
		expect((await get_("main")).status).toBe(400)
		expect((await get_("ops")).status).toBe(200)
	})

	it("must belong to the agent the request names", async () => {
		expect((await get_("main", { agentId: "bot" })).status).toBe(400)
		expect((await get_("bot", { agentId: "bot" })).status).toBe(200)
	})

	it.each([
		"/v1/lifecycle/delete",
		"/v1/lifecycle/history",
		"/v1/memory/feedback",
	])("is checked on %s", async (path) => {
		const response = await post(path, {
			userId: "dana",
			handle: { ...handle, agentId: "other-app" },
			signal: "confirm",
		})
		expect(await response.json()).toMatchObject({
			error: { message: expect.stringContaining("agent") },
		})
		expect(response.status).toBe(400)
	})
})

describe("userId on batch items", () => {
	const batch = () =>
		bridge.memongoBridgeWriteConversationEventsBatch.mock.calls[0]?.[0]

	it("addresses every item", async () => {
		await post("/v1/write-events", {
			events: [
				{ ...event, userId: "dana" },
				{ ...event, userId: "bob" },
			],
		})
		expect(batch()).toMatchObject({ events: [dana, bob] })
	})

	it.each([
		["another user than the batch", { userId: "dana" }, { userId: "bob" }],
		["a ref of its own", {}, { userId: "bob", ...dana }],
		["a ref of the batch", dana, { userId: "bob" }],
		["a blank id", {}, { userId: "" }],
		["another user's ref", { userId: "dana" }, { scopeRef: "user:bob" }],
		["a shared scope", { userId: "dana" }, { scope: "agent" }],
		["another containerTag", { userId: "dana" }, { containerTag: "user:bob" }],
		[
			"a containerTag against its own userId",
			{},
			{ userId: "bob", containerTag: "user:dana" },
		],
		[
			"a narrower scope than the batch's",
			{ userId: "dana", scope: "agent" },
			{ scope: "user", scopeRef: "user:dana" },
		],
	])("writes nothing when an item names %s", async (_name, envelope, item) => {
		const response = await post("/v1/write-events", {
			...envelope,
			events: [event, { ...event, ...item }],
		})
		expect(response.status).toBe(400)
		expect(await response.json()).toMatchObject({
			error: { message: expect.stringContaining("events[1]") },
		})
		expect(
			bridge.memongoBridgeWriteConversationEventsBatch,
		).not.toHaveBeenCalled()
	})

	it("takes items that agree with the request's userId", async () => {
		const response = await post("/v1/write-events", {
			userId: "dana",
			events: [
				event,
				{ ...event, userId: "dana" },
				{ ...event, ...dana },
				{ ...event, containerTag: "user:dana" },
			],
		})
		expect(response.status).toBe(200)
		expect(batch()).toMatchObject({ events: [dana, dana, dana, dana] })
	})

	it("keeps a shared item's scope and takes the userId as a label", async () => {
		await post("/v1/write-events", {
			events: [{ ...event, userId: "dana", scope: "agent" }],
		})
		expect(batch()).toMatchObject({ events: [{ scope: "agent" }] })
	})
})
