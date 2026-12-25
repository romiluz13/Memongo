import { MemongoClient, UserIdentityError } from "@memongo/client"
import { asSchema } from "ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemongoTools } from "./index.js"

let sent: Array<Record<string, unknown>>

beforeEach(() => {
	sent = []
	vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
		sent.push(init?.body ? JSON.parse(String(init.body)) : {})
		return Response.json({ ok: true, results: [] })
	})
})
afterEach(() => vi.unstubAllGlobals())

const options = { toolCallId: "call1", messages: [] }
const event = { role: "user" as const, body: "my salary" }
type Schema = {
	shape?: Record<string, unknown>
	safeParse: (input: unknown) => { success: boolean; error?: unknown }
}

describe("createMemongoTools pinned to a user", () => {
	const tools = () =>
		createMemongoTools(new MemongoClient(), { userId: "dana" })

	it("offers the model no agent, scope or ref field", () => {
		for (const [name, tool] of Object.entries(tools())) {
			const fields = Object.keys((tool.inputSchema as Schema).shape ?? {})
			expect(
				fields.filter((field) =>
					["agentId", "userId", "scope", "scopeRef"].includes(field),
				),
				name,
			).toEqual([])
		}
	})

	it("writes to the user's memory", async () => {
		await tools().memongo_write_event.execute?.(event, options)
		expect(sent[0]).toMatchObject({ scope: "user", scopeRef: "user:dana" })
	})

	it.each([
		["memongo_write_event", { ...event, agentId: "bob" }],
		["memongo_write_event", { ...event, userId: "bob" }],
		["memongo_search_kb", { query: "q", userId: "bob" }],
		["memongo_search", { query: "q", scopeRef: "user:bob" }],
		["memongo_status", { agentId: "bob" }],
	])("%s refuses %j", async (name, input) => {
		const tool = tools()[name]
		expect((tool?.inputSchema as Schema).safeParse(input).success).toBe(false)
		await expect(
			(async () => tool?.execute?.(input, options))(),
		).rejects.toThrow()
		expect(sent).toEqual([])
	})

	it("imports no shared workspace file", async () => {
		await expect(
			(async () =>
				tools().memongo_import_conversations.execute?.(
					{ datasetPath: "bob.json" },
					options,
				))(),
		).rejects.toThrow(UserIdentityError)
		expect(sent).toEqual([])
	})

	it("refuses another user's handle", async () => {
		const handle = {
			family: "structured",
			id: "m1",
			agentId: "main",
			scope: "user",
			scopeRef: "user:bob",
			revision: 1,
			state: "active",
			structured: { type: "fact", key: "salary" },
		}
		await expect(
			(async () =>
				tools().memongo_lifecycle_get.execute?.({ handle }, options))(),
		).rejects.toThrow(UserIdentityError)
		expect(sent).toEqual([])
	})

	it("takes the pin of an already pinned client", () => {
		const pinned = createMemongoTools(new MemongoClient({ userId: "dana" }))
		expect(
			(pinned.memongo_search?.inputSchema as Schema).shape,
		).not.toHaveProperty("agentId")
	})

	it.each([undefined, "", null])("is never built with %j", (userId) => {
		expect(() =>
			createMemongoTools(new MemongoClient(), { userId: userId as string }),
		).toThrow(UserIdentityError)
	})

	const handle = {
		family: "structured",
		id: "m1",
		agentId: "main",
		scope: "user",
		scopeRef: "user:dana",
		revision: 1,
		state: "active",
		structured: { type: "fact", key: "salary" },
	}

	it.each([
		["memongo_add", { content: "my salary", userId: "dana" }],
		["memongo_add", { content: "my salary", userId: null }],
		["memongo_search", { query: "q", userId: "dana" }],
		[
			"memongo_lifecycle_update",
			{ handle, patch: { value: "x" }, userId: "d" },
		],
		["memongo_memory_feedback", { handle, signal: "confirm", userId: "dana" }],
	])("refuses a userId on unpinned %s", async (name, input) => {
		const tool = createMemongoTools(new MemongoClient())[name]
		const checked = (tool?.inputSchema as Schema).safeParse(input)
		expect(checked.success).toBe(false)
		expect(String(checked.error)).toContain("userId is not a tool argument")
		await expect(
			(async () => tool?.execute?.(input, options))(),
		).rejects.toThrow("userId is not a tool argument")
		expect(sent).toEqual([])
	})

	it("still drops other invented arguments when unpinned", async () => {
		const tool = createMemongoTools(new MemongoClient()).memongo_add
		await tool?.execute?.({ content: "x", containerTag: "user:bob" }, options)
		expect(sent).toHaveLength(1)
		expect(sent[0]).not.toHaveProperty("containerTag")
	})

	it("takes a time with or without seconds, and offers the model a plain format", async () => {
		const schema = asSchema(
			createMemongoTools(new MemongoClient()).memongo_write_event?.inputSchema,
		)
		const accepts = async (timestamp: string) =>
			(await schema.validate?.({ role: "user", body: "x", timestamp }))?.success
		expect(await accepts("2026-01-10T10:00Z")).toBe(true)
		expect(await accepts("2026-01-10T10:00:00.5Z")).toBe(true)
		expect(await accepts("2026-02-30T10:00Z")).toBe(false)
		expect(await accepts("yesterday")).toBe(false)
		const json = (await schema.jsonSchema) as {
			properties?: Record<string, unknown>
		}
		expect(json.properties?.timestamp).toEqual({
			type: "string",
			format: "date-time",
		})
	})

	it("keeps every field when nothing is pinned", () => {
		const open = createMemongoTools(new MemongoClient())
		const json = asSchema(open.memongo_search?.inputSchema).jsonSchema
		expect(json.properties).toHaveProperty("agentId")
	})

	// A provider with strict tool schemas rejects anything but false.
	it.each([
		["pinned", { userId: "dana" }],
		["unpinned", undefined],
	])("sends no %s schema that admits unknown keys", (_name, pin) => {
		const open = createMemongoTools(new MemongoClient(), pin)
		for (const [name, tool] of Object.entries(open)) {
			const json = asSchema(tool.inputSchema).jsonSchema as {
				additionalProperties?: unknown
				anyOf?: Array<{ additionalProperties?: unknown }>
			}
			const objects = json.anyOf ?? [json]
			expect(
				objects.map((object) => object.additionalProperties),
				name,
			).toEqual(objects.map(() => false))
		}
	})
})
