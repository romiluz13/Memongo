import type { MemongoClient } from "@memongo/client"
import { describe, expect, it, vi } from "vitest"
import { handleToolCall } from "./server.js"
import { selectEnabledTools } from "./tool-registry.js"

const client = () => {
	const listFacts = vi.fn(async () => ({ items: ["stored"] }))
	const listUnconfirmedFacts = vi.fn(async () => ({ items: ["read once"] }))
	return {
		listFacts,
		listUnconfirmedFacts,
		stub: { listFacts, listUnconfirmedFacts } as unknown as MemongoClient,
	}
}
const call = (args: Record<string, unknown>, stub: MemongoClient) =>
	handleToolCall("memongo_lifecycle_list", args, stub)

describe("memongo_lifecycle_list", () => {
	it("is a read-only tool that only the admin set offers", () => {
		const find = (env: Record<string, string>) =>
			selectEnabledTools(env).find(
				(tool) => tool.name === "memongo_lifecycle_list",
			)

		expect(find({})).toBeUndefined()
		expect(find({ MEMONGO_MCP_ADMIN: "1" })?.annotations).toEqual({
			readOnlyHint: true,
			openWorldHint: false,
		})
	})

	it.each([
		[{}, "listFacts", "stored"],
		[{ state: "active" }, "listFacts", "stored"],
		[{ state: "unconfirmed" }, "listUnconfirmedFacts", "read once"],
	] as const)("%o asks the client's %s", async (args, method, item) => {
		const fake = client()
		const owner = {
			agentId: "bot",
			scope: "user",
			scopeRef: "user:dana",
			limit: 10,
			offset: 20,
		}

		const out = await call({ ...owner, ...args }, fake.stub)

		expect(fake[method]).toHaveBeenCalledWith(owner)
		expect(JSON.parse(out.content[0].text).items).toEqual([item])
	})

	it.each([{ state: "invalidated" }, { scope: "bogus" }])(
		"refuses %o and asks nothing",
		async (args) => {
			const fake = client()

			expect((await call(args, fake.stub)).isError).toBe(true)
			expect(fake.listFacts).not.toHaveBeenCalled()
			expect(fake.listUnconfirmedFacts).not.toHaveBeenCalled()
		},
	)
})

describe("sending a listed entry back through memongo_write_structured", () => {
	const listed = {
		agentId: "bot",
		scope: "user",
		scopeRef: "user:dana",
		type: "fact",
		key: "fact-0123456789ab",
		value: "Dana is in Rome until Friday",
		validFrom: "2026-01-01T09:00:00.000Z",
		validTo: "2099-01-05T00:00:00.000Z",
		sourceEventIds: ["e2", "e1"],
	}

	it("declares every field of the entry, so no host drops one", async () => {
		const write = selectEnabledTools({}).find(
			(tool) => tool.name === "memongo_write_structured",
		)
		const { entry } = write?.inputSchema.properties as {
			entry: { properties: Record<string, { type: string; enum?: string[] }> }
		}
		const rejection = { ...listed, state: "invalidated" }

		const declared = Object.fromEntries(
			Object.keys(rejection).map((field) => [
				field,
				entry.properties[field]?.type,
			]),
		)

		expect(declared).toEqual(
			Object.fromEntries(
				Object.entries(rejection).map(([field, value]) => [
					field,
					Array.isArray(value) ? "array" : typeof value,
				]),
			),
		)
		expect(entry.properties.state?.enum).toEqual([
			"active",
			"invalidated",
			"conflicted",
		])
	})

	it("passes the whole entry on", async () => {
		const writeStructured = vi.fn(async () => ({ upserted: true, id: "m1" }))
		const rejection = { ...listed, state: "invalidated" }

		await handleToolCall("memongo_write_structured", { entry: rejection }, {
			writeStructured,
		} as unknown as MemongoClient)

		expect(writeStructured).toHaveBeenCalledWith(
			expect.objectContaining({ entry: rejection }),
		)
	})
})
