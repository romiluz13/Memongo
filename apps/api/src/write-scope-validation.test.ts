import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createV1Router } from "./routes/v1.js"

const bridge = vi.hoisted(() => ({
	memongoBridgeExtractEvent: vi.fn(async () => ({ scheduled: true })),
	memongoBridgeWriteStructuredMemory: vi.fn(async () => ({ upserted: true })),
	memongoBridgeWriteProcedure: vi.fn(async () => ({ upserted: true })),
	memongoBridgeScanNovelty: vi.fn(async () => ({ events: [] })),
	memongoBridgeConsolidate: vi.fn(async () => ({ processed: 0 })),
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
beforeEach(() => vi.clearAllMocks())

const ROUTES = [
	["/extract", { eventId: "event-1" }, bridge.memongoBridgeExtractEvent],
	[
		"/write-structured",
		{ entry: { type: "fact", key: "diet", value: "no nuts" } },
		bridge.memongoBridgeWriteStructuredMemory,
	],
	[
		"/write-procedure",
		{ entry: { procedureId: "deploy", name: "Deploy", steps: ["ship"] } },
		bridge.memongoBridgeWriteProcedure,
	],
	["/novelty-scan", {}, bridge.memongoBridgeScanNovelty],
	["/consolidate", {}, bridge.memongoBridgeConsolidate],
] as const

async function request(path: string, body: Record<string, unknown>) {
	return new Hono().route("/v1", createV1Router()).request(`/v1${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ agentId: "agent1", ...body }),
	})
}

describe.each(ROUTES)(
	"%s checks the scope it is given",
	(...[path, body, op]) => {
		it.each([
			[
				{ scope: "users", scopeRef: "user:dana" },
				"scope must be session|user|agent|workspace|tenant|global",
			],
			[{ scope: "user" }, "user scope requires scopeRef"],
		])("refuses %j before anything runs", async (scope, message) => {
			const response = await request(path, { ...body, ...scope })

			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({
				error: { code: "VALIDATION_ERROR", message },
			})
			expect(op).not.toHaveBeenCalled()
		})

		it("passes a complete scope on", async () => {
			const scope = { scope: "user", scopeRef: "user:dana" }
			const response = await request(path, { ...body, ...scope })

			expect(response.ok).toBe(true)
			expect(op).toHaveBeenCalledWith(expect.objectContaining(scope))
		})

		it.each([{ sessionId: "monday" }, { sessionKey: "monday" }])(
			"hands on the one session named by %j",
			async (session) => {
				const response = await request(path, {
					...body,
					scope: "session",
					...session,
				})

				expect(response.ok).toBe(true)
				expect(op).toHaveBeenCalledWith(
					expect.objectContaining({
						scope: "session",
						scopeRef: "session:monday",
					}),
				)
			},
		)
	},
)

it.each([
	["/write-structured", { type: "fact", key: "diet", value: "no nuts" }],
	["/write-procedure", { procedureId: "deploy", name: "Deploy", steps: ["x"] }],
])("%s still takes a tenant from the entry", async (path, entry) => {
	const response = await request(path, {
		entry: { ...entry, scope: "tenant", tenantId: "acme" },
	})

	expect(response.ok).toBe(true)
})

it("refuses a misspelled scope inside the entry", async () => {
	const response = await request("/write-structured", {
		entry: { type: "fact", key: "diet", value: "no nuts", scope: "users" },
	})

	expect(response.status).toBe(400)
	expect(bridge.memongoBridgeWriteStructuredMemory).not.toHaveBeenCalled()
})
