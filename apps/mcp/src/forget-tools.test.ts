import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let sent: Array<{ path: string; body: Record<string, unknown> }>

beforeEach(() => {
	sent = []
	vi.resetModules()
	vi.stubEnv("MEMONGO_MCP_ADMIN", "")
	vi.stubEnv("MEMONGO_MCP_ALIASES", "")
	vi.stubEnv("MEMONGO_MCP_ALLOW_FORGET", "")
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		sent.push({
			path: new URL(url).pathname,
			body: JSON.parse(String(init?.body)),
		})
		return Response.json({ kind: "preview", token: "digest" })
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
	const client = new Client({ name: "forget", version: "0" })
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(serverSide), client.connect(clientSide)])
	return client
}

async function listed(userId?: string) {
	const { tools } = await (await connect(userId)).listTools()
	return new Map(tools.map((tool) => [tool.name, tool]))
}

const ids = ["events/1"]

describe("forget and retract as MCP tools", () => {
	it("offers retract and not forget by default", async () => {
		const tools = await listed()

		expect(tools.has("memongo_retract")).toBe(true)
		expect(tools.has("memongo_forget")).toBe(false)
	})

	it("refuses a forget call without the switch and sends nothing", async () => {
		const result = await (await connect()).callTool({
			name: "memongo_forget",
			arguments: { ids },
		})

		expect(result.isError).toBe(true)
		expect(sent).toEqual([])
	})

	it("offers forget with the switch, marked destructive", async () => {
		vi.stubEnv("MEMONGO_MCP_ALLOW_FORGET", "1")

		const tools = await listed()

		expect(tools.get("memongo_forget")?.annotations).toMatchObject({
			destructiveHint: true,
			readOnlyHint: false,
		})
		expect(tools.get("memongo_retract")?.annotations).toMatchObject({
			destructiveHint: false,
			readOnlyHint: false,
		})
	})

	it("says truthfully which core tools only read", async () => {
		const tools = await listed()

		for (const tool of tools.values()) {
			expect(tool.annotations, tool.name).toBeDefined()
		}
		const readOnly = [...tools.values()]
			.filter((tool) => tool.annotations?.readOnlyHint)
			.map((tool) => tool.name)
		expect(readOnly.sort()).toEqual([
			"memongo_build_context_bundle",
			"memongo_profile",
			"memongo_recall_conversation",
			"memongo_search",
			"memongo_search_detailed",
			"memongo_state_unified",
		])
	})

	it("previews and then deletes with the token", async () => {
		vi.stubEnv("MEMONGO_MCP_ALLOW_FORGET", "1")
		const client = await connect()
		const owner = { scope: "user", scopeRef: "user:dana" }

		const preview = await client.callTool({
			name: "memongo_forget",
			arguments: { ids, ...owner },
		})
		await client.callTool({
			name: "memongo_forget",
			arguments: { ids, token: "digest", ...owner },
		})

		expect(preview.structuredContent).toMatchObject({ token: "digest" })
		expect(sent).toEqual([
			{ path: "/v1/forget", body: { ids, ...owner } },
			{ path: "/v1/forget", body: { ids, token: "digest", ...owner } },
		])
	})

	it("acts only on a pinned server's own user", async () => {
		vi.stubEnv("MEMONGO_MCP_ALLOW_FORGET", "1")
		const client = await connect("dana")

		await client.callTool({ name: "memongo_retract", arguments: { ids } })
		const refused = await client.callTool({
			name: "memongo_forget",
			arguments: { ids, scopeRef: "user:bob" },
		})

		expect(refused.isError).toBe(true)
		expect(sent).toEqual([
			{
				path: "/v1/retract",
				body: { ids, scope: "user", scopeRef: "user:dana" },
			},
		])
	})

	it.each([
		["no ids", {}],
		["a number", { ids: [1] }],
	])("refuses %s before sending", async (_name, args) => {
		const result = await (await connect()).callTool({
			name: "memongo_retract",
			arguments: args,
		})

		expect(result.isError).toBe(true)
		expect(sent).toEqual([])
	})
})
