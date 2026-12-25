import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const bridge = vi.hoisted(() => ({
	memongoBridgeResolveAgentId: (explicit?: string) => explicit ?? "main",
	memongoBridgeForget: vi.fn(
		async (_params: Record<string, unknown>): Promise<unknown> => ({}),
	),
	memongoBridgeRetract: vi.fn(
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

const PREVIEW = {
	kind: "preview",
	items: [{ id: "events/1", kind: "message", text: "my address", reason: "" }],
	related: [],
	moreRelated: false,
	unverified: [],
	missing: [],
	token: "digest",
}
const DANA = { scope: "user", scopeRef: "user:dana" }
const ids = ["events/1"]

beforeEach(() => {
	vi.stubEnv("MEMONGO_API_KEY", "fixture-admin")
	vi.stubEnv("MEMONGO_API_SCOPED_KEYS", "")
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
	bridge.memongoBridgeForget.mockReset().mockResolvedValue(PREVIEW)
	bridge.memongoBridgeRetract
		.mockReset()
		.mockResolvedValue({ retracted: ids, missing: [] })
})
afterEach(() => vi.unstubAllEnvs())

function scopedKey(policy: Record<string, string[]>) {
	vi.stubEnv(
		"MEMONGO_API_SCOPED_KEYS",
		JSON.stringify([{ token: "fixture-scoped", ...policy }]),
	)
}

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

describe("POST /v1/forget", () => {
	it("answers a call without a token with the preview", async () => {
		const response = await post("/v1/forget", { ids, ...DANA })

		expect(response).toEqual({ status: 200, body: PREVIEW })
		expect(bridge.memongoBridgeForget).toHaveBeenCalledWith({
			agentId: undefined,
			...DANA,
			ids,
			token: undefined,
		})
	})

	it("deletes with the preview's token", async () => {
		const receipt = { kind: "forgotten", forgotten: ids, missing: [] }
		bridge.memongoBridgeForget.mockResolvedValue(receipt)

		const response = await post("/v1/forget", {
			ids,
			token: "digest",
			agentId: "bot",
			...DANA,
		})

		expect(response).toEqual({ status: 200, body: receipt })
		expect(bridge.memongoBridgeForget.mock.calls[0]?.[0]).toMatchObject({
			agentId: "bot",
			token: "digest",
		})
	})

	it("answers 409 with the ids to look at again on a stale token", async () => {
		bridge.memongoBridgeForget.mockRejectedValue(
			Object.assign(
				new Error("the preview is out of date for events/1; preview again"),
				{ name: "ForgetStaleError", ids },
			),
		)

		const response = await post("/v1/forget", { ids, token: "old", ...DANA })

		expect(response.status).toBe(409)
		expect(response.body).toMatchObject({
			error: {
				code: "FORGET_PREVIEW_STALE",
				message: expect.stringContaining("events/1"),
				ids,
			},
		})
	})

	it("answers 400 for an id that cannot be forgotten", async () => {
		bridge.memongoBridgeForget.mockRejectedValue(
			Object.assign(new Error('cannot act on "kb:a.md"'), {
				name: "UnsupportedMemoryIdError",
			}),
		)

		const response = await post("/v1/forget", { ids: ["kb:a.md"], ...DANA })

		expect(response.status).toBe(400)
		expect(response.body).toMatchObject({
			error: { message: expect.stringContaining("kb:a.md") },
		})
	})

	it.each([
		["no ids", DANA],
		["an empty list", { ids: [], ...DANA }],
		["a blank id", { ids: [" "], ...DANA }],
		["a number", { ids: [1], ...DANA }],
		["101 ids", { ids: Array(101).fill("events/1"), ...DANA }],
		["a blank token", { ids, token: "", ...DANA }],
		["a session scope with no ref", { ids, scope: "session", sessionId: "s" }],
		["a workspace scope with no ref", { ids, scope: "workspace" }],
	])("refuses %s", async (_name, body) => {
		expect((await post("/v1/forget", body)).status).toBe(400)
		expect(bridge.memongoBridgeForget).not.toHaveBeenCalled()
	})
})

describe("POST /v1/retract", () => {
	it("returns what was retracted and what is missing", async () => {
		const receipt = { retracted: ids, missing: ["events/other"] }
		bridge.memongoBridgeRetract.mockResolvedValue(receipt)

		const response = await post("/v1/retract", {
			ids: ["events/1", "events/other"],
			...DANA,
		})

		expect(response).toEqual({ status: 200, body: receipt })
	})
})

describe.each([
	["/v1/forget", bridge.memongoBridgeForget],
	["/v1/retract", bridge.memongoBridgeRetract],
] as const)("who may call %s", (...[path, mock]) => {
	it("addresses a userId's own memory", async () => {
		await post(path, { ids, userId: "dana" })

		expect(mock.mock.calls[0]?.[0]).toMatchObject(DANA)
	})

	it("lets a key limited to user:dana act on her memory", async () => {
		scopedKey({ scopeRefs: ["user:dana"] })

		expect((await post(path, { ids, ...DANA }, "fixture-scoped")).status).toBe(
			200,
		)
	})

	it.each<[string, Record<string, unknown>]>([
		["another user", { userId: "bob" }],
		["another ref", { scope: "user", scopeRef: "user:bob" }],
		["no ref", {}],
	])("refuses a key limited to user:dana %s", async (_name, address) => {
		scopedKey({ scopeRefs: ["user:dana"] })

		const response = await post(path, { ids, ...address }, "fixture-scoped")

		expect(response.status).toBe(403)
		expect(mock).not.toHaveBeenCalled()
	})

	it("refuses a userId that contradicts the ref", async () => {
		const response = await post(path, {
			ids,
			userId: "dana",
			scopeRef: "user:bob",
		})

		expect(response.status).toBe(400)
		expect(mock).not.toHaveBeenCalled()
	})

	it("refuses a call without a key", async () => {
		expect((await post(path, { ids, ...DANA }, "wrong")).status).toBe(401)
		expect(mock).not.toHaveBeenCalled()
	})
})

describe("a scope with no ref to derive", () => {
	it.each(["forget", "retract"])("is a 400 from %s", async (route) => {
		const message = "scopeRef is required for scope user"
		const refusal = Object.assign(new Error(message), {
			name: "ScopeRefMissingError",
		})
		bridge.memongoBridgeForget.mockRejectedValue(refusal)
		bridge.memongoBridgeRetract.mockRejectedValue(refusal)

		expect(await post(`/v1/${route}`, { ids })).toEqual({
			status: 400,
			body: { error: { code: "VALIDATION_ERROR", message } },
		})
	})
})
