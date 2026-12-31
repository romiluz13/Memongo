import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MemongoClient, UserIdentityError } from "./index.js"

let sent: Array<{ url: URL; body: Record<string, unknown> }>

beforeEach(() => {
	sent = []
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		sent.push({
			url: new URL(url),
			body: init?.body ? JSON.parse(String(init.body)) : {},
		})
		return Response.json({ ok: true, results: [] })
	})
})
afterEach(() => vi.unstubAllGlobals())

const event = { role: "user" as const, body: "my salary" }
const dana = { scope: "user", scopeRef: "user:dana" }
const handle = {
	family: "structured" as const,
	id: "m1",
	agentId: "main",
	scope: "user" as const,
	scopeRef: "user:dana",
	revision: 1,
	state: "active" as const,
	structured: { type: "fact", key: "salary" },
}

describe("userId on one call", () => {
	it("sends the address, not the userId", async () => {
		await new MemongoClient().add({
			content: "hi",
			userId: "dana",
			sessionId: "main",
		})
		expect(sent[0]?.body).toMatchObject({ ...dana, sessionId: "main" })
		expect(sent[0]?.body).not.toHaveProperty("userId")
	})

	it("puts the address inside a structured entry", async () => {
		await new MemongoClient().writeStructured({
			userId: "dana",
			entry: { type: "fact", key: "k", value: "v" },
		})
		expect(sent[0]?.body.entry).toMatchObject(dana)
	})

	it("reads an entry's own userId the same way", async () => {
		await new MemongoClient().writeProcedure({
			entry: { procedureId: "p", userId: "dana" },
		})
		expect(sent[0]?.body.entry).toMatchObject(dana)
	})

	it("addresses every batch item, and the batch for a scoped key", async () => {
		await new MemongoClient().writeEvents({
			userId: "dana",
			events: [event, { ...event, userId: "dana" }],
		})
		expect(sent[0]?.body).toMatchObject(dana)
		expect(sent[0]?.body.events).toMatchObject([dana, dana])
	})

	it("keeps batch items of different users apart", async () => {
		await new MemongoClient().writeEvents({
			events: [
				{ ...event, userId: "dana" },
				{ ...event, userId: "bob" },
			],
		})
		expect(sent[0]?.body).not.toHaveProperty("scopeRef")
		expect(sent[0]?.body.events).toMatchObject([
			dana,
			{ scope: "user", scopeRef: "user:bob" },
		])
	})

	it("sends the userId of the user to erase as it is, not as an address", async () => {
		await new MemongoClient().eraseUser({
			confirm: "erase-user",
			agentId: "main",
			userId: 7,
		})
		expect(sent[0]?.url.pathname).toBe("/v1/admin/erase-user")
		expect(sent[0]?.body).toEqual({
			confirm: "erase-user",
			agentId: "main",
			userId: "7",
		})
	})

	it("puts the address in a GET query", async () => {
		await new MemongoClient().state({ userId: "dana" })
		expect(Object.fromEntries(sent[0]?.url.searchParams ?? [])).toEqual(dana)
	})

	it.each<[string, (client: MemongoClient) => Promise<unknown>]>([
		["a blank id", (c) => c.add({ content: "hi", userId: " " })],
		[
			"a contradicting ref",
			(c) => c.writeEvent({ ...event, userId: "bob", scopeRef: "user:dana" }),
		],
		[
			"a contradicting batch item",
			(c) =>
				c.writeEvents({
					userId: "dana",
					events: [{ ...event, userId: "bob" }],
				}),
		],
		[
			"a handle of another user",
			(c) => c.getLifecycleItem({ handle, userId: "bob" }),
		],
		[
			"erasure, which has no scope",
			(c) =>
				c.eraseAgent({
					confirm: "erase",
					agentId: "a",
					userId: "bob",
				} as never),
		],
		[
			"erasing a user with a blank id",
			(c) => c.eraseUser({ confirm: "erase-user", agentId: "a", userId: " " }),
		],
		[
			"a self edit, which has no scope",
			(c) =>
				c.selfEdit({
					block: "user",
					action: "append",
					content: "x",
					userId: "bob",
				} as never),
		],
	])("refuses %s before anything is sent", async (_name, call) => {
		await expect(call(new MemongoClient())).rejects.toThrow(UserIdentityError)
		expect(sent).toEqual([])
	})
})

describe("a lifecycle call with a userId", () => {
	it.each<[string, () => Promise<unknown>]>([
		[
			"pinned",
			() => new MemongoClient({ userId: "dana" }).getLifecycleItem({ handle }),
		],
		[
			"per call",
			() => new MemongoClient().getLifecycleItem({ handle, userId: "dana" }),
		],
	])(
		"sends it so the server can check the handle's agent (%s)",
		async (_name, call) => {
			await call()
			expect(sent[0]?.body).toMatchObject({ userId: "dana", handle })
		},
	)

	it("sends none without a userId", async () => {
		await new MemongoClient().getLifecycleItem({ handle })
		expect(sent[0]?.body).not.toHaveProperty("userId")
	})
})

describe("a batch item under the request's userId", () => {
	it.each<[string, Record<string, unknown>]>([
		["a shared scope", { scope: "agent" }],
		["another user's ref", { scopeRef: "user:bob" }],
	])("refuses the whole batch for %s", async (_name, item) => {
		await expect(
			new MemongoClient().writeEvents({
				userId: "dana",
				events: [event, { ...event, ...item }],
			}),
		).rejects.toThrow(UserIdentityError)
		expect(sent).toEqual([])
	})
})

describe("a pinned client", () => {
	const pinned = (options = {}) =>
		new MemongoClient({ userId: "dana", ...options })

	it.each<[string, (client: MemongoClient) => Promise<unknown>]>([
		["search", (c) => c.search({ query: "q" })],
		["searchDetailed", (c) => c.searchDetailed({ query: "q" })],
		["searchKB", (c) => c.searchKB({ query: "q" })],
		["recallConversation", (c) => c.recallConversation({ query: "q" })],
		["buildContextBundle", (c) => c.buildContextBundle()],
		["profile", (c) => c.profile()],
		["hydrateActiveSlate", (c) => c.hydrateActiveSlate()],
		["extract", (c) => c.extract({ eventId: "e" })],
		[
			"traceChain",
			(c) => c.traceChain({ factId: "f", collection: "entities" }),
		],
		["scanNovelty", (c) => c.scanNovelty()],
		["consolidate", (c) => c.consolidate()],
		[
			"naming itself",
			(c) => c.add({ content: "hi", userId: "dana", ...(dana as object) }),
		],
	])("sends the user's scope on %s", async (_name, call) => {
		await call(pinned())
		expect(sent[0]?.body).toMatchObject(dana)
	})

	it.each<[string, (client: MemongoClient) => Promise<unknown>]>([
		["another user", (c) => c.add({ content: "hi", userId: "bob" })],
		["an agent", (c) => c.add({ content: "hi", agentId: "bob" })],
		["a shared scope", (c) => c.search({ query: "q", scope: "agent" })],
		["another ref", (c) => c.search({ query: "q", scopeRef: "user:bob" })],
		["another containerTag", (c) => c.profile({ containerTag: "user:bob" })],
		["an agent on a GET", (c) => c.status("bob")],
		[
			"an agent inside an entry",
			(c) => c.writeStructured({ entry: { agentId: "bob" } }),
		],
		[
			"a ref inside an entry",
			(c) => c.writeStructured({ entry: { scopeRef: "user:bob" } }),
		],
		[
			"a user inside an entry",
			(c) => c.writeStructured({ entry: { userId: "bob" } }),
		],
		[
			"an agent on a batch",
			(c) => c.writeEvents({ agentId: "bob", events: [event] }),
		],
		[
			"a user on a batch item",
			(c) => c.writeEvents({ events: [{ ...event, userId: "bob" }] }),
		],
		[
			"a shared batch item",
			(c) => c.writeEvents({ events: [{ ...event, scope: "agent" }] }),
		],
		[
			"another user's handle",
			(c) =>
				c.getLifecycleItem({ handle: { ...handle, scopeRef: "user:bob" } }),
		],
		[
			"a shared handle",
			(c) =>
				c.deleteLifecycleItem({
					handle: { ...handle, scope: "agent", scopeRef: "agent:main" },
				}),
		],
		[
			"another user's locator",
			(c) =>
				c.readFile({
					relPath: "events/e?scope=user&scopeRef=user%3Abob",
				}),
		],
		["a path without a tenant", (c) => c.readFile({ relPath: "MEMORY.md" })],
		[
			"a shared workspace file dressed as a tenant locator",
			(c) =>
				c.readFile({ relPath: "MEMORY.md?scope=user&scopeRef=user%3Adana" }),
		],
		[
			"an agent-wide self edit",
			(c) => c.selfEdit({ block: "user", action: "append", content: "x" }),
		],
		["erasure", (c) => c.eraseAgent({ confirm: "erase" })],
		[
			"erasing a user, its own included (a pinned user cannot erase a user)",
			(c) =>
				c.eraseUser({
					confirm: "erase-user",
					agentId: "main",
					userId: "dana",
				}),
		],
		[
			"an import of a shared workspace file",
			(c) => c.importConversations({ datasetPath: "bob.json" }),
		],
		["agent-wide jobs", (c) => c.listJobs()],
		["agent-wide traces", (c) => c.getRecallTrace({ traceId: "t" })],
		[
			"an agent-wide quarantine promotion",
			(c) => c.promoteQuarantined({ quarantineId: "q" }),
		],
	])("refuses %s before anything is sent", async (_name, call) => {
		await expect(call(pinned())).rejects.toThrow(UserIdentityError)
		await expect(call(pinned({ silent: true }))).rejects.toThrow(
			UserIdentityError,
		)
		expect(sent).toEqual([])
	})

	it("reads its own locator and its own handle", async () => {
		await pinned().readFile({
			relPath: "events/e?scope=user&scopeRef=user%3Adana",
		})
		await pinned().getLifecycleItem({ handle })
		expect(sent).toHaveLength(2)
	})

	it("still answers health calls", async () => {
		await pinned().status()
		await pinned().probeVector()
		expect(sent).toHaveLength(2)
	})

	it.each(["", " ", null, undefined, 2 ** 53])(
		"is never built with %j",
		(userId) => {
			expect(() => new MemongoClient({ userId: userId as string })).toThrow(
				UserIdentityError,
			)
		},
	)

	it("cannot be re-pinned to another user", () => {
		expect(() => pinned().withUser("bob")).toThrow(UserIdentityError)
		expect(pinned().withUser("dana").userId).toBe("dana")
		expect(new MemongoClient().withUser(7).userId).toBe("7")
		expect(() => new MemongoClient().withUser(undefined as never)).toThrow(
			UserIdentityError,
		)
	})
})
