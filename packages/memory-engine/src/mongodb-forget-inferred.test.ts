import { describe, expect, it, vi } from "vitest"
import {
	buildInferredMemoryEntry,
	deduceFactsFromMemories,
} from "./mongodb-consolidation-reasoning.js"
import { forgetMemories } from "./mongodb-forget.js"
import type { ForgetPreview, ForgetReceipt } from "./mongodb-forget.js"
import {
	invalidateStructuredMemoryByHandle,
	writeStructuredMemory,
} from "./mongodb-structured-memory.js"
import {
	admit,
	AGENT,
	forgetFake,
	message,
	PARTITION,
	PREFIX,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"
import type { StatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

const owner = { agentId: AGENT, ...PARTITION }
// Audit rows are ordered by their time, which two fake writes can share.
const pause = () => new Promise((resolve) => setTimeout(resolve, 2))

async function write(
	fake: StatefulMongoFake,
	key: string,
	value: string,
	source: string | null,
	day = 1,
) {
	await writeStructuredMemory({
		db: fake.db,
		prefix: PREFIX,
		embeddingMode: "automated",
		entry: {
			type: "fact",
			key,
			value,
			...owner,
			...(source ? { sourceEventIds: [source] } : {}),
			validFrom: new Date(Date.UTC(2026, 0, day)),
		},
	})
	await pause()
}

/** As the consolidator stores one. Returns its id. */
async function infer(
	fake: StatefulMongoFake,
	value: string,
	sourceValues: string[],
) {
	const entry = buildInferredMemoryEntry({
		reasoned: {
			value,
			rationale: `because of ${sourceValues.join(" and ")}`,
			sourceValues,
			kind: "deduction",
		},
		...owner,
		runId: "run",
	})
	await writeStructuredMemory({
		db: fake.db,
		prefix: PREFIX,
		embeddingMode: "automated",
		entry,
	})
	await pause()
	return `structured:fact:${entry.key}`
}

async function call(fake: StatefulMongoFake, ids: string[], token?: string) {
	return forgetMemories({
		db: fake.db,
		prefix: PREFIX,
		...owner,
		ids,
		token,
		admission: await admit(fake),
	})
}

/** Forgets `ids` and passes nothing else. */
async function forget(fake: StatefulMongoFake, ids: string[]) {
	const shown = (await call(fake, ids)) as ForgetPreview
	const receipt = (await call(fake, ids, shown.token)) as ForgetReceipt
	return { shown, receipt, listed: shown.items.map((item) => item.id) }
}

const holding = (fake: StatefulMongoFake, text: string) =>
	["structured_mem", "structured_mem_revisions", "memory_mutations"].filter(
		(name) => JSON.stringify(fake.all(name)).includes(text),
	)

const two = async () => {
	const fake = forgetFake()
	await seedMessages(
		fake,
		message("m1", "body of m1 only", { sessionId: "s1" }),
		message("m2", "body of m2 only", { sessionId: "s2" }),
	)
	return fake
}

describe("a fact inferred from forgotten text", () => {
	it("goes when the value it used has since been replaced", async () => {
		const fake = await two()
		await write(fake, "monday", "Starts chemo on Monday", "m1")
		await write(fake, "city", "Lives in Haifa", "m2")
		const id = await infer(fake, "The user has cancer", [
			"Starts chemo on Monday",
		])
		await write(fake, "monday", "Free on Monday", "m2", 2)

		const { listed, receipt } = await forget(fake, ["events/m1"])

		expect(listed).toContain(id)
		expect(receipt.forgotten).toContain(id)
		expect(holding(fake, "cancer")).toEqual([])
		expect(holding(fake, "chemo")).toEqual([])
		expect(fake.all("structured_mem").map((row) => row.key)).toEqual(["city"])
	})

	it("goes when only an audit row still holds the value it used", async () => {
		const fake = await two()
		await write(fake, "door", "Door code 1111", "m1")
		const id = await infer(fake, "The door has a code", ["Door code 1111"])
		await fake.collection("structured_mem").deleteMany({ key: "door" })
		await write(fake, "door", "Door is blue", null, 2)

		const { listed } = await forget(fake, ["events/m1"])

		expect(listed).toContain(id)
		expect(holding(fake, "1111")).toEqual([])
	})

	it("goes with a fact forgotten by its id, and so does what follows", async () => {
		const fake = await two()
		await write(fake, "drug", "Takes methadone", "m1")
		await write(fake, "city", "Lives in Haifa", "m2")
		const first = await infer(fake, "Is treated for addiction", [
			"Takes methadone",
			"Lives in Haifa",
		])
		const second = await infer(fake, "Visits a clinic in Haifa", [
			"Is treated for addiction",
		])

		const { listed, receipt } = await forget(fake, ["structured:fact:drug"])

		expect(listed).toEqual(expect.arrayContaining([first, second]))
		expect(receipt.forgotten).toEqual(expect.arrayContaining([first, second]))
		expect(holding(fake, "addiction")).toEqual([])
		expect(holding(fake, "clinic")).toEqual([])
		expect(fake.all("structured_mem").map((row) => row.key)).toEqual(["city"])
	})

	it("stays when nothing it was made from is passed", async () => {
		const fake = await two()
		await write(fake, "drug", "Takes methadone", "m1")
		await infer(fake, "Is treated for addiction", ["Takes methadone"])
		const shown = (await call(fake, ["events/m2"])) as ForgetPreview

		const receipt = (await call(
			fake,
			["events/m2"],
			shown.token,
		)) as ForgetReceipt

		expect(receipt.forgotten).toEqual(["events/m2"])
		expect(fake.all("structured_mem")).toHaveLength(2)
	})

	it("makes a preview stale when it was written afterwards", async () => {
		const fake = await two()
		await write(fake, "drug", "Takes methadone", "m1")
		const shown = (await call(fake, ["events/m1"])) as ForgetPreview
		const id = await infer(fake, "Is treated for addiction", [
			"Takes methadone",
		])

		await expect(call(fake, ["events/m1"], shown.token)).rejects.toMatchObject({
			ids: [id],
		})
	})
})

describe("a row that stays and quotes forgotten text", () => {
	it("loses the quote, and the preview counts it", async () => {
		const fake = await two()
		await write(fake, "old", "Lives in Haifa", "m2")
		await write(fake, "new", "Lives in Eilat", "m1", 2)
		await invalidateStructuredMemoryByHandle({
			db: fake.db,
			prefix: PREFIX,
			handle: {
				family: "structured",
				id: "x",
				...owner,
				revision: 0,
				state: "active",
				structured: { type: "fact", key: "old" },
			},
			invalidatedBy: {
				reason: "contradiction",
				byKey: "new",
				byValue: "Lives in Eilat",
				rationale: "moved to Eilat",
			},
		})

		const { shown } = await forget(fake, ["events/m1"])

		expect(shown.related.find((row) => row.id === "quotes")).toEqual({
			id: "quotes",
			kind: "derived",
			text: "",
			reason:
				"1 fact row(s) and 1 audit row(s) that stay lose a quote of what is forgotten",
		})
		expect(
			fake.findDoc("structured_mem", { key: "old" })?.invalidatedBy,
		).toEqual({ reason: "contradiction" })
		expect(holding(fake, "Eilat")).toEqual([])
	})
})

describe("another scope's inference", () => {
	const theirs = {
		agentId: AGENT,
		scope: "user" as const,
		scopeRef: "user:b",
	}

	it("does not tell whether a guessed text is one of its premises", async () => {
		const fake = await two()
		await writeStructuredMemory({
			db: fake.db,
			prefix: PREFIX,
			embeddingMode: "automated",
			entry: { type: "fact", key: "x", value: "Bob earns 90000", ...theirs },
		})
		await writeStructuredMemory({
			db: fake.db,
			prefix: PREFIX,
			embeddingMode: "automated",
			entry: buildInferredMemoryEntry({
				reasoned: {
					value: "Bob is well paid",
					rationale: "a high salary",
					sourceValues: ["Bob earns 90000"],
					kind: "deduction",
				},
				...theirs,
			}),
		})
		await write(fake, "right", "Bob earns 90000", "m1")
		await write(fake, "wrong", "Bob earns 80000", "m2")

		const right = (await call(fake, ["structured:fact:right"])) as ForgetPreview
		const wrong = (await call(fake, ["structured:fact:wrong"])) as ForgetPreview

		expect(right.unverified).toEqual(wrong.unverified)
	})
})

describe("what an inference rests on is what was stored", () => {
	const INPUTS = ["Takes methadone every morning ", "Lives in Haifa"]
	const reason = async (from: string[]) => {
		const [fact] = await deduceFactsFromMemories({
			provider: {
				name: "mock",
				chatCompletion: vi.fn(async () => ({
					content: JSON.stringify({
						facts: [{ value: "Is treated for addiction", from }],
					}),
				})),
			},
			model: "m",
			facts: INPUTS,
		})
		return fact.sourceValues
	}

	it("keeps a citation that names inputs, compared after trimming", async () => {
		expect(await reason(["Takes methadone every morning"])).toEqual([INPUTS[0]])
	})

	it.each([
		["a shortened citation", ["Takes methadone"]],
		["no citation", []],
		["one right and one wrong", ["Lives in Haifa", "Takes a drug"]],
	])("takes every input for %s", async (_, from) => {
		expect(await reason(from)).toEqual(INPUTS)
	})

	it.each([
		["a shortened citation", ["Takes methadone"]],
		["no citation", []],
		["one right and one wrong", ["Lives in Haifa", "Takes a drug"]],
	])("goes with any input after %s", async (_, from) => {
		for (const source of ["m1", "m2"]) {
			const fake = await two()
			await write(fake, "drug", INPUTS[0], "m1")
			await write(fake, "city", INPUTS[1], "m2")
			const id = await infer(
				fake,
				"Is treated for addiction",
				await reason(from),
			)

			const { listed } = await forget(fake, [`events/${source}`])

			expect(listed).toContain(id)
			expect(holding(fake, "addiction")).toEqual([])
		}
	})
})
