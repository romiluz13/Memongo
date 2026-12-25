import { MemongoClient } from "@memongo/client"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Hono } from "hono"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createV1Router } from "../apps/api/src/routes/v1.js"
import { resolveScopeIdentity } from "../packages/memory-engine/src/mongodb-scope.js"
import { createMemongoTools } from "../packages/tools/src/index.js"
import { createMemongoMiddlewareCore } from "../packages/tools/src/middleware-core.js"

type Write = {
	agentId?: string
	scope?: "session" | "user" | "agent" | "workspace" | "tenant" | "global"
	scopeRef?: string
	sessionId?: string
}

const bridge = vi.hoisted(() => ({
	memongoBridgeWriteConversationEvent: vi.fn(async (_params: unknown) => ({
		eventId: "event1",
		chunkCreated: false,
	})),
	memongoBridgeGetLifecycleItem: vi.fn(async (_params: unknown) => ({})),
	memongoBridgeResolveAgentId: (explicit?: string) => explicit ?? "main",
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

const app = new Hono().route("/v1", createV1Router())

beforeEach(() => {
	vi.clearAllMocks()
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
		app.request(new Request(input, init)),
	)
	vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

/** The partition the engine would use for every write that reached the bridge. */
function addresses() {
	return bridge.memongoBridgeWriteConversationEvent.mock.calls.map(
		([params]) => {
			const write = params as Write
			const agentId = write.agentId ?? "main"
			const { scope, scopeRef } = resolveScopeIdentity({ ...write, agentId })
			return `${agentId} ${scope} ${scopeRef}`
		},
	)
}

type Input = { userId: unknown; sessionId?: string }
const event = { role: "user" as const, body: "my salary" }

async function mcpCall(userId: string, args: Record<string, unknown>) {
	vi.stubEnv("MEMONGO_USER_ID", userId)
	vi.resetModules()
	const { createMemongoServer } = await import("../apps/mcp/src/server.js")
	const server = createMemongoServer()
	const client = new Client({ name: "identity", version: "0" })
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(serverSide), client.connect(clientSide)])
	try {
		await client.callTool({ name: "memongo_write_event", arguments: args })
	} finally {
		await client.close()
		await server.close()
	}
}

const doors: Record<string, (input: Input) => Promise<unknown>> = {
	"raw HTTP": async ({ userId, sessionId }) =>
		app.request("/v1/write-event", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...event, userId, sessionId }),
		}),
	client: async ({ userId, sessionId }) =>
		new MemongoClient().writeEvent({
			...event,
			userId: userId as string,
			sessionId,
		}),
	MCP: async ({ userId, sessionId }) =>
		mcpCall(userId as string, { ...event, sessionId }),
	tools: async ({ userId, sessionId }) =>
		createMemongoTools(new MemongoClient(), {
			userId: userId as string,
		}).memongo_write_event.execute?.(
			{ ...event, sessionId },
			{ toolCallId: "call1", messages: [], context: undefined },
		),
	middleware: async ({ userId, sessionId }) =>
		createMemongoMiddlewareCore({
			apiUrl: "http://127.0.0.1:3847",
			apiKey: "fixture-key",
			agentId: "main",
			userId: userId as string,
			onError: () => {},
		}).captureTurn({ sessionId }, { user: event.body }),
}

describe.each(Object.keys(doors))("one address per user: %s", (door) => {
	it.each<[Input, string]>([
		[{ userId: "dana" }, "main user user:dana"],
		[{ userId: "dana", sessionId: "main" }, "main user user:dana"],
		[{ userId: "bob", sessionId: "main" }, "main user user:bob"],
		[{ userId: " dana ", sessionId: "main" }, "main user user:dana"],
	])("%j is %s", async (input, address) => {
		await doors[door](input)
		expect(addresses()).toEqual([address])
	})

	it.each(["", "  "])("refuses the blank id %j", async (userId) => {
		await doors[door]({ userId, sessionId: "main" }).catch(() => {})
		expect(addresses()).toEqual([])
	})
})

describe.each(["raw HTTP", "client", "tools", "middleware"])(
	"ids an environment variable cannot carry: %s",
	(door) => {
		it("accepts an exact numeric id", async () => {
			await doors[door]({ userId: 42, sessionId: "main" })
			expect(addresses()).toEqual(["main user user:42"])
		})

		it.each([2 ** 53, 1.5, "x\ud800", null])(
			"refuses %j and writes nothing",
			async (userId) => {
				await doors[door]({ userId, sessionId: "main" }).catch(() => {})
				expect(addresses()).toEqual([])
			},
		)
	},
)

it("a pinned tool cannot follow a handle into another agent", async () => {
	const tools = createMemongoTools(new MemongoClient(), { userId: "dana" })
	await expect(
		(async () =>
			tools.memongo_lifecycle_get.execute?.(
				{
					handle: {
						family: "structured",
						id: "guess",
						agentId: "other-app",
						scope: "user",
						scopeRef: "user:dana",
						revision: 1,
						state: "active",
						structured: { type: "fact", key: "salary" },
					},
				},
				{ toolCallId: "call1", messages: [], context: undefined },
			))(),
	).rejects.toThrow("agent")
	expect(bridge.memongoBridgeGetLifecycleItem).not.toHaveBeenCalled()
})
