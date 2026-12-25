import { describe, expect, it } from "vitest"
import { forgetMemories } from "./mongodb-forget.js"
import type { ForgetPreview, ForgetReceipt } from "./mongodb-forget.js"
import {
	invalidateStructuredMemoryByHandle,
	writeStructuredMemory,
	type StructuredMemoryEntry,
} from "./mongodb-structured-memory.js"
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
import type { StatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

type Where = { scope: "agent" | "user"; scopeRef: string }

async function run(
	fake: StatefulMongoFake,
	ids: string[],
	token?: string,
	where: Where = PARTITION,
) {
	return forgetMemories({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		...where,
		ids,
		token,
		admission: await admit(fake),
	})
}
const preview = async (fake: StatefulMongoFake, ids: string[], where?: Where) =>
	(await run(fake, ids, undefined, where)) as ForgetPreview
const confirm = async (fake: StatefulMongoFake, ids: string[], token: string) =>
	(await run(fake, ids, token)) as ForgetReceipt
/** Confirms every previewed item, as "pass every item" does. */
async function forgetAll(fake: StatefulMongoFake, ids: string[]) {
	const shown = await preview(fake, ids)
	const receipt = await confirm(
		fake,
		shown.items.map((item) => item.id),
		shown.token,
	)
	return { shown, receipt }
}

const add = (fake: StatefulMongoFake, name: string, row: object) =>
	fake.collection(name).insertOne(row)
const holding = (fake: StatefulMongoFake, text: string) =>
	[
		"structured_mem",
		"structured_mem_revisions",
		"memory_mutations",
		"memory_quarantine",
		"events",
		"chunks",
	].filter((name) => JSON.stringify(fake.all(name)).includes(text))

async function write(
	fake: StatefulMongoFake,
	value: string,
	source: string | null,
	day: number,
	extra: Partial<StructuredMemoryEntry> = {},
) {
	await writeStructuredMemory({
		db: fake.db,
		prefix: PREFIX,
		embeddingMode: "automated",
		entry: {
			type: "fact",
			key: "pin",
			value,
			agentId: AGENT,
			...PARTITION,
			...(source ? { sourceEventIds: [source] } : {}),
			validFrom: new Date(Date.UTC(2026, 0, day)),
			...extra,
		},
	})
}

const pins = async () => {
	const fake = forgetFake()
	await seedMessages(
		fake,
		message("m1", "My pin is 1111, note it."),
		message("m2", "My pin is 2222 now, note it.", { sessionId: "s2" }),
		message("m3", "My pin is 3333 now, note it.", { sessionId: "s3" }),
	)
	return fake
}
const threePins = async () => {
	const fake = await pins()
	await write(fake, "Pin is 1111", "m1", 1)
	await write(fake, "Pin is 2222", "m2", 2)
	await write(fake, "Pin is 3333", "m3", 3)
	return fake
}

describe("a fact a forgotten message touched", () => {
	it("loses the middle value of two corrections", async () => {
		const fake = await threePins()
		await forgetAll(fake, ["events/m2"])
		expect(holding(fake, "2222")).toEqual([])
		expect(holding(fake, "1111")).toEqual(["events", "chunks"])
		expect(fake.all("structured_mem")[0].value).toBe("Pin is 3333")
	})

	it("loses an older value saved twice", async () => {
		const fake = await pins()
		await write(fake, "Pin is 1111", "m1", 1)
		await write(fake, "Pin is 1111", "m1", 1, { confidence: 0.9 })
		await write(fake, "Pin is 2222", "m2", 2)
		await forgetAll(fake, ["events/m1"])
		expect(holding(fake, "1111")).toEqual([])
	})

	it("loses a retracted value that was later replaced", async () => {
		const fake = await pins()
		await write(fake, "Pin is 1111", "m1", 1)
		await invalidateStructuredMemoryByHandle({
			db: fake.db,
			prefix: PREFIX,
			handle: {
				family: "structured",
				id: "x",
				agentId: AGENT,
				...PARTITION,
				revision: 1,
				state: "active",
				structured: { type: "fact", key: "pin" },
			},
		})
		await write(fake, "Pin is 2222", "m2", 2)
		await forgetAll(fake, ["events/m1"])
		expect(holding(fake, "1111")).toEqual([])
	})

	it("keeps no older id to vouch for the value on the next forget", async () => {
		const fake = await threePins()
		const first = await forgetAll(fake, ["events/m1"])
		expect(
			first.shown.related.map((row) => [row.id, row.reason]),
		).toContainEqual([
			"structured:fact:pin",
			"its history is deleted with the message",
		])
		expect(fake.all("structured_mem")[0].sourceEventIds).toEqual(["m3"])
		await forgetAll(fake, ["events/m3"])
		expect(holding(fake, "3333")).toEqual([])
	})

	it("finds a context's writer later without letting it vouch", async () => {
		const fake = await pins()
		await write(fake, "Pin is 1111", "m1", 1, { context: "for the shed" })
		await write(fake, "Pin is 2222", "m2", 2, { context: "for the shed" })
		await write(fake, "Pin is 3333", "m3", 3, { context: "for the shed" })
		await forgetAll(fake, ["events/m2"])
		const row = fake.all("structured_mem")[0]
		expect(row.context).toBe("for the shed")
		expect(row.sourceEventIds).toEqual(["m3"])
		expect(row.provenance?.supportingEventIds).toEqual(["m1"])

		const forContext = await copyOf(fake)
		await forgetAll(forContext, ["events/m1"])
		expect(holding(forContext, "for the shed")).toEqual([])
		expect(forContext.all("structured_mem")[0].value).toBe("Pin is 3333")

		await forgetAll(fake, ["events/m3"])
		expect(holding(fake, "3333")).toEqual([])
	})

	it("deletes the audit rows of a fact that expired", async () => {
		const fake = await pins()
		await write(fake, "Pin is 1111", "m1", 1)
		await fake.collection("structured_mem").deleteMany({ key: "pin" })
		await forgetAll(fake, ["events/m1"])
		expect(holding(fake, "1111")).toEqual([])
	})

	it("lists a value no message wrote as an item, and says so", async () => {
		const fake = await pins()
		await write(fake, "Pin is 1111", "m1", 1)
		await write(fake, "Pin is 9999", null, 2)
		const shown = await preview(fake, ["events/m1"])
		expect(
			shown.items.find((item) => item.id === "structured:fact:pin")?.reason,
		).toBe(
			"no remaining message wrote its current value; earlier values go too",
		)
	})
})

/** The same database, copied, so that two later forgets can be tried. */
async function copyOf(source: StatefulMongoFake) {
	const copy = forgetFake()
	for (const name of [
		"events",
		"chunks",
		"structured_mem",
		"structured_mem_revisions",
		"memory_mutations",
		"memory_meta",
	])
		for (const { _id, ...row } of source.all(name)) await add(copy, name, row)
	return copy
}

describe("other scopes", () => {
	const mine = { scope: "user" as const, scopeRef: "user:me" }

	it("does not confirm a guess about another scope's file", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("g1", "The vault code is 4711", mine),
			message("g2", "The vault code is 4712", mine),
		)
		await add(fake, "chunks", {
			agentId: AGENT,
			scope: "user",
			scopeRef: "user:b",
			source: "memory",
			path: "MEMORY.md",
			text: "Private: the vault code is 4711.",
		})
		const right = await preview(fake, ["events/g1"], mine)
		const wrong = await preview(fake, ["events/g2"], mine)
		expect(right.related).toEqual(wrong.related)
		expect(right.unverified).toEqual(wrong.unverified)
	})

	it("counts their rows and names none", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", "My pin is 1111, note it."))
		await add(fake, "structured_mem", {
			...fact("bob salary 90000", "secret", ["m1"]),
			scope: "user",
			scopeRef: "user:b",
		})
		const shown = await preview(fake, ["events/m1"])
		expect(JSON.stringify(shown)).not.toMatch(/90000|secret|user:b/)
		const line = {
			collection: "structured_mem",
			reason:
				"1 row(s) in other scopes cite a forgotten message; forget them there",
		}
		expect(shown.unverified).toEqual([line])
		const receipt = await confirm(fake, ["events/m1"], shown.token)
		expect(receipt.unverified).toEqual([line])
		expect(JSON.stringify(receipt)).not.toMatch(/90000|secret|user:b/)
		expect(fake.all("structured_mem")).toHaveLength(1)
	})
})

describe("items and copies", () => {
	it("says that earlier values of a merged fact go too", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", "I like tea a lot, really."),
			message("m2", "I like coffee a lot, really.", { sessionId: "s2" }),
		)
		await add(fake, "structured_mem", {
			...fact("drinks", "Likes tea and coffee", ["m1", "m2"]),
			revision: 2,
		})
		await add(
			fake,
			"structured_mem_revisions",
			fact("drinks", "Likes tea", ["m1"]),
		)
		const shown = await preview(fake, ["events/m2"])
		expect(
			shown.items.find((item) => item.id === "structured:fact:drinks")?.reason,
		).toContain("earlier values go too")
	})

	it("deletes a quarantine row that cites the message and matches a fact", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", "My pin is 1111, note it."))
		await add(fake, "structured_mem", fact("pin", "Pin is 1111", ["m1"]))
		await add(fake, "memory_quarantine", {
			quarantineId: "q1",
			agentId: AGENT,
			...PARTITION,
			content: "My pin is 1111, note it.",
			status: "pending-review",
			sourceEventIds: ["m1"],
			structuredCandidate: { type: "fact", key: "pin", value: "x" },
		})
		const shown = await preview(fake, ["events/m1"])
		await confirm(fake, ["events/m1", "structured:fact:pin"], shown.token)
		expect(fake.all("memory_quarantine")).toEqual([])
	})

	it("relates a fact promoted from a forgotten quarantine entry", async () => {
		const fake = forgetFake()
		const value = "locker code is 4411 for the gym"
		await add(fake, "memory_quarantine", {
			quarantineId: "q1",
			agentId: AGENT,
			...PARTITION,
			content: value,
			status: "promoted",
			structuredCandidate: { type: "fact", key: "k", value },
		})
		await add(fake, "structured_mem", {
			...fact("k", value),
			provenance: { quarantineId: "q1" },
		})
		const { shown, receipt } = await forgetAll(fake, ["quarantine:q1"])
		expect(shown.related.map((row) => [row.id, row.reason])).toContainEqual([
			"structured:fact:k",
			"promoted from a forgotten pending entry",
		])
		expect(receipt.related.map((row) => row.id)).toContain("structured:fact:k")
	})
})
