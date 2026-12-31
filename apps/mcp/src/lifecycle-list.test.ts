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
