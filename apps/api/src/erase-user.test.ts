import { Hono } from "hono"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createV1Router } from "./routes/v1.js"
import { createApp } from "./app.js"

const receipt = {
	agentId: "agent-42",
	userId: "dana",
	status: "complete",
	receipts: [],
	notReached: [],
}

const bridge = vi.hoisted(() => ({
	memongoBridgeEraseUser: vi.fn(),
	memongoBridgeDeleteAllForAgent: vi.fn(),
}))
vi.mock(
	"@memongo/memory-bridge",
	() =>
		new Proxy(bridge, {
			get(target, key) {
				if (key === "then") return undefined
				if (key in target) return target[key as keyof typeof target]
				return vi.fn(() => {
					throw new Error("Unexpected bridge operation")
				})
			},
		}),
)

const valid = { confirm: "erase-user", agentId: "agent-42", userId: "dana" }

beforeEach(() => {
	vi.clearAllMocks()
	bridge.memongoBridgeEraseUser.mockResolvedValue(receipt)
	vi.stubEnv("MEMONGO_AGENT_ID", "ambient-default-must-not-erase")
})
afterEach(() => vi.unstubAllEnvs())

function post(body: Record<string, unknown>) {
	return new Hono()
		.route("/v1", createV1Router())
		.request("/v1/admin/erase-user", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		})
}

function postAs(token: string | undefined, body: Record<string, unknown>) {
	return createApp().request("/v1/admin/erase-user", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	})
}

describe("POST /v1/admin/erase-user", () => {
	it.each([
		{ confirm: undefined },
		{ confirm: "erase" },
		{ agentId: undefined },
		{ agentId: " " },
		{ userId: undefined },
		{ userId: " " },
		{ userId: null },
	])("refuses a missing agentId, userId or confirm: %j", async (change) => {
		const res = await post({ ...valid, ...change })

		expect(res.status).toBe(400)
		expect(await res.json()).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		})
		expect(bridge.memongoBridgeEraseUser).not.toHaveBeenCalled()
		expect(bridge.memongoBridgeDeleteAllForAgent).not.toHaveBeenCalled()
	})

	it("erases the one user for the global admin token", async () => {
		vi.stubEnv("MEMONGO_API_KEY", "admin-secret")

		const res = await postAs("admin-secret", { ...valid, userId: 7 })

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual(receipt)
		expect(bridge.memongoBridgeEraseUser).toHaveBeenCalledExactlyOnceWith({
			agentId: "agent-42",
			userId: "7",
		})
		expect(bridge.memongoBridgeDeleteAllForAgent).not.toHaveBeenCalled()
	})

	it.each([
		// Not scope-restricted: only the admin-only list stops this one.
		{ agentIds: ["agent-42"] },
		{ agentIds: ["agent-42"], scopes: ["user"], scopeRefs: ["user:dana"] },
	])("refuses a scoped key: %j", async (policy) => {
		vi.stubEnv("MEMONGO_API_KEY", "")
		vi.stubEnv(
			"MEMONGO_API_SCOPED_KEYS",
			JSON.stringify([{ token: "scoped", ...policy }]),
		)

		const res = await postAs("scoped", valid)

		expect(res.status).toBe(403)
		expect(bridge.memongoBridgeEraseUser).not.toHaveBeenCalled()
	})

	it("answers the typed 409", async () => {
		const conflict = new Error("private upstream message")
		conflict.name = "ErasureGateConflictError"
		bridge.memongoBridgeEraseUser.mockRejectedValueOnce(conflict)

		const res = await post(valid)

		expect(res.status).toBe(409)
		expect(await res.json()).toEqual({
			error: {
				code: "ERASURE_GATE_CONFLICT",
				message: "erase conflicts with the erasure gate state",
			},
			agentId: "agent-42",
		})
	})

	it("answers 500 without the engine's message when the erase fails", async () => {
		bridge.memongoBridgeEraseUser.mockRejectedValueOnce(
			new Error("private upstream message"),
		)

		const res = await post(valid)

		expect(res.status).toBe(500)
		const text = await res.text()
		expect(text).toContain("ERASE_USER_FAILED")
		expect(text).not.toContain("private upstream message")
	})
})
