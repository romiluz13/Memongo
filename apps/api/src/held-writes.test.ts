// #79: a procedure held for review answers 202, and a reviewer can read one
// held row in full.
import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { openApiSpec } from "./openapi-spec.js"
import { createV1Router } from "./routes/v1.js"

const bridge = vi.hoisted(() => ({
	memongoBridgeWriteProcedure: vi.fn(),
	memongoBridgeListQuarantined: vi.fn(),
}))
vi.mock(
	"@memongo/memory-bridge",
	() =>
		new Proxy(bridge, {
			get(target, key) {
				if (key === "then") return undefined
				if (key in target) return target[key as keyof typeof target]
				return vi.fn(() => {
					throw new Error("unexpected bridge operation")
				})
			},
		}),
)
beforeEach(() => {
	vi.resetAllMocks()
})
const app = () => new Hono().route("/v1", createV1Router())

describe("held writes over HTTP", () => {
	it.each([
		[202, { quarantined: true, matchedPatterns: ["act-as-override"] }],
		[200, {}],
	])("write-procedure answers %s", async (status, disposition) => {
		const out = { upserted: false, id: "x", ...disposition }
		bridge.memongoBridgeWriteProcedure.mockResolvedValueOnce(out)
		const response = await app().request("/v1/write-procedure", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				agentId: "agent",
				entry: { procedureId: "p", name: "P", steps: ["s"] },
			}),
		})
		expect(response.status).toBe(status)
		expect(await response.json()).toEqual(out)
		expect(
			openApiSpec.paths["/v1/write-procedure"].post.responses,
		).toHaveProperty(String(status))
	})

	it("lists one held row by its id", async () => {
		bridge.memongoBridgeListQuarantined.mockResolvedValueOnce([])
		const response = await app().request(
			"/v1/admin/quarantine?agentId=agent&scope=agent&scopeRef=agent:agent&quarantineId=q-1",
		)
		expect(response.status).toBe(200)
		expect(bridge.memongoBridgeListQuarantined).toHaveBeenCalledWith(
			expect.objectContaining({ quarantineId: "q-1" }),
		)
		expect(
			openApiSpec.paths["/v1/admin/quarantine"].get.parameters.map(
				(parameter) => parameter.name,
			),
		).toContain("quarantineId")
	})
})
