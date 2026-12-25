import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createV1Router } from "../apps/api/src/routes/v1.js"
import { forgetMemories } from "../packages/memory-engine/src/mongodb-forget.js"
import {
	AGENT,
	admit,
	forgetFake,
	message,
	PREFIX,
	seedMessages,
} from "../packages/memory-engine/src/test-helpers/forget-fixtures.js"

let fake: ReturnType<typeof forgetFake>

vi.mock("@memongo/memory-bridge", () => {
	const bridge = {
		memongoBridgeResolveAgentId: (explicit?: string) => explicit ?? "a1",
		memongoBridgeForget: async (
			params: Omit<
				Parameters<typeof forgetMemories>[0],
				"db" | "prefix" | "admission"
			>,
		) =>
			forgetMemories({
				...params,
				agentId: "a1",
				db: fake.db,
				prefix: "test_",
				admission: await admit(fake),
			}),
	}
	return new Proxy(bridge, {
		get(target, key) {
			if (key === "then") return undefined
			if (key in target) return target[key as keyof typeof target]
			return vi.fn(() => {
				throw new Error("unexpected bridge call")
			})
		},
	})
})

const DANA = { scope: "user" as const, scopeRef: "user:dana" }
const BOB = { agentId: AGENT, scope: "user" as const, scopeRef: "user:bob" }
const GUESS = "the divorce is filed in march"
const BOBS = `${GUESS}, ask the lawyer`

beforeEach(async () => {
	vi.stubEnv("MEMONGO_API_KEY", "")
	vi.stubEnv(
		"MEMONGO_API_SCOPED_KEYS",
		JSON.stringify([
			{ token: "agent-key", agentIds: [AGENT] },
			{
				token: "dana-key",
				agentIds: [AGENT],
				scopes: ["user"],
				scopeRefs: [DANA.scopeRef],
			},
		]),
	)
	fake = forgetFake()
	expect(PREFIX).toBe("test_")
	await seedMessages(
		fake,
		message("d1", GUESS, DANA),
		message("d2", "no one else wrote these words", DANA),
		message("b1", BOBS, { ...BOB, sessionId: "bob-session" }),
	)
	await fake.collection("structured_mem").insertOne({
		...BOB,
		type: "fact",
		key: "bob-divorce",
		value: BOBS,
		state: "active",
		revision: 1,
	})
	await fake.collection("chunks").insertOne({
		...BOB,
		path: "memory/bob-diary.md",
		source: "memory",
		text: BOBS,
	})
	await fake
		.collection("kb_chunks")
		.insertOne({ ...BOB, path: "bob-contract.pdf", text: BOBS })
	await fake
		.collection("recall_traces")
		.insertOne({ ...BOB, query: BOBS, topHitIds: [] })
	await fake.collection("memory_mutations").insertOne({
		agentId: AGENT,
		documentId: "bob-divorce",
		newValue: { ...BOB, value: BOBS },
	})
})
afterEach(() => vi.unstubAllEnvs())

async function preview(id: string) {
	const response = await createV1Router().request("/forget", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer dana-key",
		},
		body: JSON.stringify({ ids: [id], ...DANA }),
	})
	expect(response.status).toBe(200)
	return (await response.json()) as Record<string, unknown>
}

describe("a preview over HTTP, asked with another user's words", () => {
	it("holds nothing of the other user's fact, file or document", async () => {
		const body = await preview("events/d1")

		expect(body).toMatchObject({ kind: "preview", missing: [] })
		expect(JSON.stringify(body)).not.toMatch(/bob|lawyer|b1/i)
	})

	it("counts nothing that depends on the words the caller wrote", async () => {
		const [theirs, nobodys] = [
			await preview("events/d1"),
			await preview("events/d2"),
		]

		expect(theirs.related).toEqual(nobodys.related)
		expect(theirs.unverified).toEqual(nobodys.unverified)
	})
})

async function forget(key: string, body: Record<string, unknown>) {
	const response = await createV1Router().request("/forget", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${key}`,
		},
		body: JSON.stringify(body),
	})
	expect(response.status).toBe(200)
	return (await response.json()) as {
		items: Array<{ id: string; kind: string; text: string; reason: string }>
		related: Array<{ id: string; kind: string; text: string; reason: string }>
		token?: string
	}
}

describe("a preview for a key that may not search documents", () => {
	it.each([
		["agent", "agent:a2"],
		["tenant", "tenant:acme"],
	] as const)(
		"holds no document or file text of %s scope",
		async (scope, scopeRef) => {
			const owner = { scope, scopeRef }
			await seedMessages(fake, message("g1", GUESS, owner))
			const passage = `${GUESS}: acquire Initech`
			await fake.collection("kb_chunks").insertOne({
				...owner,
				agentId: "a2",
				path: "a2-plan.pdf",
				text: passage,
			})
			await fake.collection("chunks").insertOne({
				...owner,
				agentId: AGENT,
				path: "memory/notes.md",
				source: "memory",
				text: passage,
			})

			const body = await forget("agent-key", {
				ids: ["events/g1"],
				agentId: AGENT,
				...owner,
			})

			expect(body.items.map((row) => row.id)).toEqual(["events/g1"])
			expect(JSON.stringify(body)).not.toMatch(/initech|a2-plan|notes\.md/i)
		},
	)
})

describe("a pending entry in a preview", () => {
	const PENDING = {
		kind: "quarantine",
		text: "",
		reason: "a pending entry is concerned; reviewers can read it",
	}

	beforeEach(async () => {
		for (const [quarantineId, sourceEventIds] of [
			["held", ["d1"]],
			["repeats", []],
		] as const)
			await fake.collection("memory_quarantine").insertOne({
				quarantineId,
				agentId: AGENT,
				...DANA,
				content: `${GUESS}, says the pending note`,
				status: "pending-review",
				sourceEventIds: [...sourceEventIds],
			})
	})

	it("is named without its text, before and after the delete", async () => {
		const call = { ids: ["events/d1"], ...DANA }

		const shown = await forget("dana-key", call)
		const receipt = await forget("dana-key", { ...call, token: shown.token })

		expect(shown.items).toContainEqual({ id: "quarantine:held", ...PENDING })
		expect(shown.related).toContainEqual({
			id: "quarantine:repeats",
			...PENDING,
		})
		expect(JSON.stringify([shown, receipt])).not.toContain("pending note")
	})

	it("is named without its text when its own id is passed", async () => {
		const body = await forget("dana-key", {
			ids: ["quarantine:repeats"],
			...DANA,
		})

		expect(body.items).toEqual([{ id: "quarantine:repeats", ...PENDING }])
	})
})
