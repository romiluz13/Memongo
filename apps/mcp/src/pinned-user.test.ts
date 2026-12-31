import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let sent: Array<Record<string, unknown>>

beforeEach(() => {
	sent = []
	vi.resetModules()
	vi.stubEnv("MEMONGO_MCP_ADMIN", "1")
	vi.stubEnv("MEMONGO_MCP_ALIASES", "1")
	vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
		sent.push(init?.body ? JSON.parse(String(init.body)) : {})
		return Response.json({ ok: true, results: [] })
	})
})
afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

async function connect(userId?: string) {
	if (userId !== undefined) vi.stubEnv("MEMONGO_USER_ID", userId)
	const { createMemongoServer } = await import("./server.js")
	const server = createMemongoServer()
	const client = new Client({ name: "pinned", version: "0" })
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(serverSide), client.connect(clientSide)])
	return client
}

async function call(name: string, args: Record<string, unknown>, id?: string) {
	const client = await connect(id)
	return client.callTool({ name, arguments: args })
}

const event = { role: "user", body: "my salary" }
const dana = { scope: "user", scopeRef: "user:dana" }
type Schema = {
	properties?: Record<string, Schema>
	required?: string[]
}

describe("a server pinned with MEMONGO_USER_ID", () => {
	it("offers the model no agent, user, scope or ref field", async () => {
		const { tools } = await (await connect("dana")).listTools()
		expect(tools.length).toBeGreaterThan(20)
		for (const tool of tools) {
			const schema = tool.inputSchema as Schema
			for (const part of [schema, schema.properties?.entry ?? {}]) {
				const named = [
					...Object.keys(part.properties ?? {}),
					...(part.required ?? []),
				]
				expect(
					named.filter((field) =>
						["agentId", "userId", "scope", "scopeRef"].includes(field),
					),
					tool.name,
				).toEqual([])
			}
		}
	})

	it.each<[string, Record<string, unknown>]>([
		["memongo_write_event", event],
		["memongo_recall_conversation", { query: "q" }],
		["memongo_chain_trace", { factId: "f", collection: "entities" }],
	])("%s reaches the user's memory", async (name, args) => {
		const result = await call(name, args, "dana")
		expect(result.isError).not.toBe(true)
		expect(sent).toEqual([expect.objectContaining(dana)])
	})

	it.each<[string, Record<string, unknown>]>([
		["memongo_write_event", { ...event, agentId: "bob" }],
		["memongo_write_event", { ...event, userId: "bob" }],
		["memongo_write_event", { ...event, scope: "agent" }],
		["memongo_search", { query: "q", scopeRef: "user:bob" }],
		["memongo_search_kb", { query: "q", agentId: "bob" }],
		["memongo_write_structured", { entry: { userId: "bob" } }],
		["memongo_write_structured", { entry: { scopeRef: "user:bob" } }],
		["memongo_self_edit", { block: "user", content: "x" }],
		["memongo_erase_agent", { confirm: "erase", agentId: "main" }],
		// A pinned user cannot erase a user, its own included.
		[
			"memongo_erase_user",
			{ confirm: "erase-user", agentId: "main", userId: "dana" },
		],
		["memongo_erase_user", { confirm: "erase-user" }],
		["memongo_import_conversations", { datasetPath: "bob.json" }],
		["memongo_write_event", { ...event, userId: null }],
	])("%s refuses %j", async (name, args) => {
		const result = await call(name, args, "dana")
		expect(result.isError).toBe(true)
		expect(sent).toEqual([])
	})

	it.each(["", "  "])("does not start with %j", async (userId) => {
		await expect(connect(userId)).rejects.toThrow("userId")
	})
})

describe("an unpinned server", () => {
	it("keeps the owner fields", async () => {
		const { tools } = await (await connect()).listTools()
		const write = tools.find((tool) => tool.name === "memongo_write_event")
		expect((write?.inputSchema as Schema).properties).toHaveProperty("agentId")
	})

	it("takes the userId of the user to erase and sends it unchanged", async () => {
		const args = { confirm: "erase-user", agentId: "main", userId: "dana" }
		const result = await call("memongo_erase_user", args)
		expect(result.isError).not.toBe(true)
		expect(sent).toEqual([args])
	})

	it("refuses a userId it would otherwise drop", async () => {
		const result = await call("memongo_write_event", {
			...event,
			userId: "bob",
		})
		expect(result.isError).toBe(true)
		expect(sent).toEqual([])
	})
})
