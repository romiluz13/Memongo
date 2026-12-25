// A citation deletes; matching text only reports.
import { describe, expect, it } from "vitest"
import { forgetMemories } from "./mongodb-forget.js"
import type { ForgetItem } from "./mongodb-forget.js"
import {
	admit,
	AGENT,
	fact,
	forgetFake,
	message,
	PARTITION,
	PREFIX,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"

type Fake = ReturnType<typeof forgetFake>

const call = async (fake: Fake, ids: string[], token?: string) =>
	forgetMemories({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		...PARTITION,
		ids,
		token,
		admission: await admit(fake),
	})

const preview = async (fake: Fake, ids: string[]) => {
	const result = await call(fake, ids)
	if (result.kind !== "preview") throw new Error("expected a preview")
	return result
}

/** Previews `ids`, then confirms everything the preview would delete. */
const forgetAll = async (fake: Fake, ids: string[]) => {
	const shown = await preview(fake, ids)
	const receipt = await call(
		fake,
		shown.items.map((item) => item.id),
		shown.token,
	)
	if (receipt.kind !== "forgotten") throw new Error("expected a receipt")
	return { shown, receipt }
}

const add = async (fake: Fake, name: string, row: Record<string, unknown>) =>
	fake.collection(name).insertOne(row)

const idsOf = (rows: ForgetItem[]) => rows.map((row) => row.id)

const OWN = { agentId: AGENT, ...PARTITION }
const BODY = "My locker code is 4411."

const audit = (mutationId: string, newValue: ReturnType<typeof fact>) => ({
	mutationId,
	collectionName: "structured_mem",
	documentId: newValue.key,
	operation: "create",
	agentId: AGENT,
	oldValue: null,
	newValue,
})

describe("history of an unrelated fact", () => {
	it.each([
		["a contained sentence", "I love hiking", "I love hiking in Norway"],
		["a short exact answer", "yes", "Yes"],
		["a city name", "New York City", "Office is in New York City, floor 9"],
	])("survives and is announced: %s", async (_label, body, value) => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", body),
			message("m7", "other words", { sessionId: "s7" }),
		)
		await add(fake, "structured_mem", {
			...fact("other", "Now something else", ["m7"]),
			revision: 2,
		})
		await add(fake, "structured_mem_revisions", fact("other", value, ["m7"]))
		await add(
			fake,
			"memory_mutations",
			audit("a7", fact("other", value, ["m7"])),
		)

		const { shown } = await forgetAll(fake, ["events/m1"])

		expect(idsOf(shown.related)).toContain("structured:fact:other")
		expect(fake.all("structured_mem_revisions")).toHaveLength(1)
		expect(fake.findDoc("memory_mutations", { mutationId: "a7" })).toBeTruthy()
	})
})

describe("a copy that stays is in the preview", () => {
	it.each([
		[
			"a fact's context",
			"structured_mem",
			{ ...fact("gym", "Goes to the gym"), context: BODY },
			"structured:fact:gym",
		],
		[
			"a pending quarantine entry",
			"memory_quarantine",
			{ ...OWN, quarantineId: "q9", content: BODY, status: "pending-review" },
			"quarantine:q9",
		],
	])("as related: %s", async (_label, collection, row, id) => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, collection, row)

		const { shown } = await forgetAll(fake, ["events/m1"])

		expect(idsOf(shown.related)).toContain(id)
		expect(idsOf(shown.items)).toEqual(["events/m1"])
		expect(fake.all(collection).length).toBeGreaterThan(0)
	})

	it.each([
		["a memory file", "chunks", { source: "memory", path: "MEMORY.md" }],
		["a knowledge document", "kb_chunks", { docId: "d1", path: "kb/d1" }],
	])("but not from %s, which is not read", async (_label, collection, row) => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, collection, { ...OWN, ...row, text: `Notes. ${BODY}` })

		const { shown } = await forgetAll(fake, ["events/m1"])

		expect(idsOf(shown.related)).toEqual([])
		expect(fake.findDoc(collection, { path: row.path })).toBeTruthy()
	})

	it("as unverified, when it has no id: raw query text in recall_traces", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, "recall_traces", { ...OWN, query: BODY })
		// Relevance runs carry no scope, so their text is not read.
		await add(fake, "relevance_runs", { agentId: AGENT, queryRedacted: BODY })

		const shown = await preview(fake, ["events/m1"])

		expect(shown.unverified.map((row) => row.collection)).toEqual([
			"recall_traces",
		])
	})
})

describe("recall traces", () => {
	it("go by the hit ids they hold, whatever the query says", async () => {
		const fake = forgetFake()
		await add(fake, "structured_mem", fact("locker 4411", "Locker code 4411"))
		await add(fake, "recall_traces", {
			...OWN,
			traceId: "t1",
			query: "xxxxxx xxxx?",
			topHitIds: ["structured:fact:locker 4411"],
		})

		await forgetAll(fake, ["structured:fact:locker 4411"])

		expect(fake.all("recall_traces")).toEqual([])
	})
})

describe("receipt", () => {
	it("holds no id a guess could confirm", async () => {
		const fake = forgetFake()
		await add(fake, "structured_mem", fact("pin", "my locker pin is 4711"))

		await forgetAll(fake, ["structured:fact:pin"])

		const [receipt] = fake.all("memory_mutations")
		expect(Object.keys(receipt.newValue).sort()).toEqual([
			"counts",
			"idempotencyKeyHashes",
			"scope",
			"scopeRef",
		])
	})
})

describe("token", () => {
	it("is stale when an episode the preview never showed would go", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", BODY),
			message("m3", "The gym opens at nine."),
		)
		const shown = await preview(fake, ["events/m1"])
		await add(fake, "episodes", {
			...OWN,
			episodeId: "new",
			title: "Week",
			summary: "s",
			sourceEventIds: ["m1", "m3"],
			updatedAt: new Date(),
		})

		await expect(call(fake, ["events/m1"], shown.token)).rejects.toMatchObject({
			name: "ForgetStaleError",
		})
	})
})

describe("another scope", () => {
	const theirs = { scope: "user", scopeRef: "user:b" }

	it("is counted, never named, and left exactly as it was", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, "structured_mem", {
			...fact("label", "current value", ["m1", "x9"]),
			...theirs,
			revision: 2,
		})
		await add(fake, "structured_mem_revisions", {
			...fact("label", "their older value", ["m1"]),
			...theirs,
		})
		await add(fake, "episodes", {
			...theirs,
			agentId: AGENT,
			episodeId: "e9",
			title: "Theirs",
			summary: "s",
			sourceEventIds: ["m1", "x9"],
		})
		await add(fake, "memory_quarantine", {
			...theirs,
			agentId: AGENT,
			quarantineId: "q9",
			content: "their pending text",
			sourceEventIds: ["m1"],
		})
		await add(fake, "entities", {
			...theirs,
			agentId: AGENT,
			entityId: "ent9",
			name: "their entity",
			sourceEventIds: ["m1"],
		})
		await add(fake, "memory_evidence", {
			...theirs,
			agentId: AGENT,
			canonicalId: "memory-evidence/9",
			sourceEventIds: ["m1"],
		})
		const names = [
			"structured_mem",
			"structured_mem_revisions",
			"episodes",
			"memory_quarantine",
			"entities",
			"memory_evidence",
		]
		const rows = () => names.map((name) => structuredClone(fake.all(name)))
		const before = rows()

		const { shown } = await forgetAll(fake, ["events/m1"])

		expect(rows()).toEqual(before)
		expect(shown.related).toEqual([])
		expect(shown.unverified.map((row) => row.collection).sort()).toEqual([
			"entities",
			"episodes",
			"memory_evidence",
			"memory_quarantine",
			"structured_mem",
		])
		for (const row of shown.unverified) {
			expect(row.id).toBeUndefined()
			expect(row.reason).toMatch(/^1 row\(s\) in other scopes/)
		}
	})
})

describe("the reply to a forgotten message", () => {
	it("is the next turn stored at its time, read alone", async () => {
		const fake = forgetFake()
		const at = { sessionId: "s", timestamp: new Date("2026-01-01T00:00:00Z") }
		const assistant = { role: "assistant" as const, ...at }
		await seedMessages(
			fake,
			message("m0", "earlier reply", assistant),
			message("m1", BODY, at),
			message("r1", "its reply", assistant),
			...Array.from({ length: 30 }, (_, n) =>
				message(`t${n}`, `later turn ${n}`, at),
			),
		)
		const events = fake.collection("events")
		const find = events.find.bind(events)
		const sessionReads: number[] = []
		events.find = (...args: Parameters<typeof find>) => {
			const cursor = find(...args)
			const toArray = cursor.toArray.bind(cursor)
			cursor.toArray = async () => {
				const found = await toArray()
				if (JSON.stringify(args[0]).includes("sessionId"))
					sessionReads.push(found.length)
				return found
			}
			return cursor
		}

		const shown = await preview(fake, ["events/m1"])

		expect(idsOf(shown.related)).toContain("events/r1")
		expect(idsOf(shown.related)).not.toContain("events/m0")
		expect(Math.max(...sessionReads)).toBe(1)
	})
})

describe("size of the transaction", () => {
	it("looks rows up by id and key only, and caps what it relates", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", "ok"))
		const rows = 1500
		for (let i = 0; i < rows; i++) {
			await add(
				fake,
				"events",
				message(`n${i}`, i % 2 ? "ok" : `neighbor ${i}`, {
					sessionId: `s${i}`,
				}),
			)
			await add(fake, "memory_quarantine", {
				...OWN,
				quarantineId: `q${i}`,
				content: `row ${i}`,
				status: "rejected",
			})
			await add(
				fake,
				"memory_mutations",
				audit(`a${i}`, fact(`k${i}`, `v${i}`)),
			)
		}
		const shown = await preview(fake, ["events/m1"])
		expect(shown.related).toHaveLength(100)
		expect(shown.moreRelated).toBe(true)
		const filters: string[] = []
		let read = 0
		for (const name of ["events", "memory_quarantine", "memory_mutations"]) {
			const collection = fake.collection(name)
			const find = collection.find.bind(collection)
			collection.find = (...args: Parameters<typeof find>) => {
				filters.push(JSON.stringify(args[0]))
				const cursor = find(...args)
				const toArray = cursor.toArray.bind(cursor)
				cursor.toArray = async () => {
					const found = await toArray()
					read += found.length
					return found
				}
				return cursor
			}
		}

		await call(fake, ["events/m1"], shown.token)

		expect(filters.filter((filter) => filter.includes("$expr"))).toEqual([])
		expect(read).toBeLessThan(10)
	})
})

describe("a corrected fact", () => {
	it("is an item when its current value came only from the message", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", "My pin is 1111, note it."),
			message("m2", "My pin is 2222 now, note it."),
		)
		await add(fake, "structured_mem", {
			...fact("pin", "Pin is 2222", ["m1", "m2"]),
			revision: 2,
		})
		await add(
			fake,
			"structured_mem_revisions",
			fact("pin", "Pin is 1111", ["m1"]),
		)

		const { shown } = await forgetAll(fake, ["events/m2"])

		expect(idsOf(shown.items)).toContain("structured:fact:pin")
		expect(fake.all("structured_mem")).toEqual([])
	})
})

describe("an invalidation reason", () => {
	it("survives forgetting another type under the same key", async () => {
		const fake = forgetFake()
		await add(fake, "structured_mem", {
			...fact("tea", "Prefers tea"),
			type: "preference",
		})
		const invalidatedBy = {
			reason: "contradiction",
			byKey: "tea",
			byValue: "Stopped drinking tea",
		}
		await add(fake, "structured_mem", {
			...fact("old", "Drinks tea"),
			invalidatedBy,
		})

		await forgetAll(fake, ["structured:preference:tea"])

		expect(
			fake.findDoc("structured_mem", { key: "old" })?.invalidatedBy,
		).toEqual(invalidatedBy)
	})
})
