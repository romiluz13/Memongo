import { MEMONGO_API_ROUTES } from "@memongo/lib"
import { Hono } from "hono"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createV1Router } from "./routes/v1.js"

// Every bridge call fails as a write does when an erase holds or has moved the
// agent's gate.
const gate = vi.hoisted(() => ({ error: undefined as Error | undefined }))
vi.mock(
	"@memongo/memory-bridge",
	() =>
		new Proxy(
			{},
			{
				get(_target, key) {
					if (key === "then") return undefined
					if (key === "memongoBridgeResolveAgentId") {
						return (agentId?: string) => agentId ?? "main"
					}
					return async () => {
						throw gate.error
					}
				},
				has: () => true,
			},
		),
)

const conflict = () =>
	Object.assign(new Error("erasure gate conflict for agent agent-a"), {
		name: "ErasureGateConflictError",
	})

beforeEach(() => {
	gate.error = conflict()
	vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const handle = {
	family: "structured",
	id: "memory",
	agentId: "agent-a",
	scope: "agent",
	scopeRef: "agent:agent-a",
	revision: 2,
	state: "active",
	structured: { type: "fact", key: "key" },
}
const procedureHandle = {
	...handle,
	family: "procedure",
	structured: undefined,
	procedure: { procedureId: "procedure" },
}
const event = { role: "user", body: "hello" }

const WRITES: [string, Record<string, unknown>][] = [
	["add", { content: "hello" }],
	["write-event", event],
	["write-events", { events: [event] }],
	["write-structured", { entry: { type: "fact", key: "k", value: "v" } }],
	[
		"write-procedure",
		{ entry: { procedureId: "p", name: "Deploy", steps: ["ship"] } },
	],
	["extract", { eventId: "event-1" }],
	["lifecycle/update", { handle, patch: { value: "updated" } }],
	["lifecycle/delete", { handle }],
	["forget", { ids: ["event:1"] }],
	["retract", { ids: ["event:1"] }],
	["procedures/outcome", { handle: procedureHandle, success: true }],
	["memory/feedback", { handle, signal: "confirm" }],
	["consolidate", {}],
	["self-edit", { block: "user", action: "append", content: "x" }],
	["sync", {}],
	["import/conversations", { datasetPath: "a.json" }],
	["admin/quarantine/promote", { quarantineId: "q1" }],
	["admin/quarantine/reject", { quarantineId: "q1" }],
]

function post(path: string, body: Record<string, unknown>) {
	return new Hono().route("/v1", createV1Router()).request(`/v1/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ agentId: "agent-a", ...body }),
	})
}

describe("a write that conflicts with an erase", () => {
	it.each(WRITES)("answers the typed 409 on /v1/%s", async (path, body) => {
		const res = await post(path, body)

		expect(res.status).toBe(409)
		expect(await res.json()).toEqual({
			error: {
				code: "ERASURE_GATE_CONFLICT",
				message: "write conflicts with active erasure",
			},
		})
		expect(
			MEMONGO_API_ROUTES.find((route) => route.path === `/v1/${path}`)
				?.errorStatuses,
		).toContain(409)
	})

	it("keeps what the failed operation says it had committed", async () => {
		const commit = {
			operation: "consolidate",
			runId: "3f0c9a52-1d6e-4c1b-9a57-0f6b2d8e4c11",
		}
		gate.error = Object.assign(conflict(), {
			commitState: "committed",
			commit: {
				...commit,
				eventsProcessed: 2,
				factsPromoted: 0,
				factsInferred: 1,
				factsMerged: 0,
				factsPruned: 0,
			},
		})

		const res = await post("consolidate", {})

		expect(res.status).toBe(409)
		expect(await res.json()).toMatchObject({
			error: {
				code: "ERASURE_GATE_CONFLICT",
				commitState: "committed",
				commit,
			},
		})
	})
})
