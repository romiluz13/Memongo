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
