import { describe, expect, it } from "vitest"
import {
	forgetMemories,
	type ForgetPreview,
	type ForgetReceipt,
} from "./mongodb-forget.js"
import {
	admit,
	AGENT,
	fact,
	forgetFake,
	message,
	PARTITION,
	PREFIX,
	seedMessages,
	snapshot,
} from "./test-helpers/forget-fixtures.js"
import type { StatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

const SECRET = "NARU617QP"
const BODY = `My pickup label is ${SECRET}.`
const OWN = { agentId: AGENT, ...PARTITION }

/** Previews `ids`, then confirms every item the preview listed. */
async function forget(fake: StatefulMongoFake, ids: string[]) {
	const call = async (chosen: string[], token?: string) =>
		forgetMemories({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			...PARTITION,
			ids: chosen,
			token,
			admission: await admit(fake),
		})
	const preview = (await call(ids)) as ForgetPreview
	const receipt = (await call(
		preview.items.map((item) => item.id),
		preview.token,
	)) as ForgetReceipt
	return { ...receipt, preview }
}

async function add(
	fake: StatefulMongoFake,
	collection: string,
	...rows: Array<Record<string, unknown>>
) {
	for (const row of rows) await fake.collection(collection).insertOne(row)
}

async function seed(fake: StatefulMongoFake) {
	const later = new Date("2026-01-03T00:00:00Z")
	await seedMessages(
		fake,
		message("m1", BODY),
		message("m3", "The gym opens at nine.", { timestamp: later }),
	)
	await add(fake, "structured_mem", {
		...fact("label", `Pickup label ${SECRET}`, ["m1"]),
		revision: 2,
	})
	await add(fake, "structured_mem_revisions", {
		...fact("label", `Old label ${SECRET}`, ["m1"]),
	})
	// A fact whose older value came from the forgotten message and whose
	// current one does not.
	await add(fake, "structured_mem", {
		...fact("pet", "The user has a cat", ["m1", "m3"]),
		revision: 2,
	})
	await add(fake, "structured_mem_revisions", {
		...fact("pet", `The cat is called ${SECRET}`, ["m1"]),
	})
	await add(fake, "structured_mem", {
		...fact("older", "The label was blue"),
		state: "invalidated",
		invalidatedBy: {
			reason: "contradiction",
			byKey: "label",
			byValue: `Pickup label ${SECRET}`,
			rationale: `${SECRET} replaces blue`,
		},
	})
	await add(fake, "structured_mem", {
		...fact("inferred", "The user collects parcels"),
		provenance: {
			origin: "llm-inference",
			derivedFrom: [`Pickup label ${SECRET}`, "The user has a cat"],
			rationale: `has label ${SECRET}`,
		},
	})

	const identity = { ...OWN, type: "fact", key: "label" }
	const audit = (
		documentId: string,
		newValue: Record<string, unknown>,
		extra: Record<string, unknown> = {},
	) => ({
		mutationId: `audit-${Math.random()}`,
		collectionName: "structured_mem",
		documentId,
		operation: "update",
		agentId: AGENT,
		oldValue: null,
		newValue,
		...extra,
	})
	await add(
		fake,
		"memory_mutations",
		audit("label", { ...identity, value: `Pickup label ${SECRET}` }),
		audit("structured:a1:agent:agent%3Aa1:fact:label", {
			...identity,
			value: SECRET,
		}),
		audit("older", {
			...identity,
			key: "older",
			value: "The label was blue",
			invalidatedBy: { byKey: "label", byValue: `Pickup label ${SECRET}` },
		}),
		audit("pet", {
			...identity,
			key: "pet",
			value: `The cat is called ${SECRET}`,
			sourceEventIds: ["m1"],
		}),
		audit(
			"q1",
			{ status: "rejected" },
			{
				collectionName: "memory_quarantine",
				meta: { reviewNotes: `mentions ${SECRET}` },
			},
		),
		audit(
			"en1",
			{ ...OWN, entityId: "en1", name: SECRET },
			{ collectionName: "entities" },
		),
	)
	await add(fake, "memory_quarantine", {
		quarantineId: "q1",
		...OWN,
		content: BODY,
		status: "rejected",
		sourceEventIds: ["m1"],
	})

	const entity = (
		entityId: string,
		name: string,
		sourceEventIds: string[],
	) => ({
		...OWN,
		entityId,
		name,
		sourceEventIds,
	})
	await add(
		fake,
		"entities",
		entity("en1", SECRET, ["m1"]),
		entity("en2", "Gym", ["m1", "m3"]),
		entity("en3", "Desk", ["m3"]),
	)
	const relation = (from: string, to: string, sourceEventIds: string[]) => ({
		...OWN,
		fromEntityId: from,
		toEntityId: to,
		type: "mentioned_with",
		sourceEventIds,
		provenance: {
			runId: sourceEventIds[0],
			rationale: sourceEventIds[0] === "m1" ? SECRET : "nine",
		},
	})
	await add(
		fake,
		"relations",
		relation("en1", "en3", ["m3"]),
		relation("en2", "en3", ["m1", "m3"]),
	)
	await add(fake, "entity_links", relation("en1", "en2", ["m1"]))
	await add(fake, "memory_jobs", {
		jobId: "extraction-m1",
		agentId: AGENT,
		error: BODY,
		payload: { eventId: "m1" },
	})
	await add(fake, "session_chunks", {
		...OWN,
		path: "session_chunks/s1",
		text: BODY,
		metadata: { sourceEventIds: ["m1", "m3"] },
	})
	await add(fake, "memory_evidence", {
		...OWN,
		path: "structured:fact:label",
		text: SECRET,
	})
	await add(fake, "memory_evidence", {
		...OWN,
		path: "events/m1",
		text: BODY,
		sourceEventIds: ["m1"],
	})
	await add(fake, "query_cache", { ...OWN, results: [{ snippet: BODY }] })
	await add(fake, "recall_traces", {
		...OWN,
		traceId: "t1",
		query: BODY,
		topHitIds: ["structured:fact:label"],
	})
	await add(fake, "access_events", {
		meta: { agentId: AGENT, collection: "structured_mem" },
		memoryId: "label",
		type: "fact",
		...PARTITION,
	})
}

describe("forget removes copies", () => {
	it("leaves the secret in no collection", async () => {
		const fake = forgetFake()
		await seed(fake)

		const receipt = await forget(fake, ["structured:fact:label"])

		const rows = { ...snapshot(fake), recall_traces: fake.all("recall_traces") }
		expect(
			Object.entries(rows)
				.filter(([, docs]) => JSON.stringify(docs).includes(SECRET))
				.map(([name]) => name),
		).toEqual([])
		expect(receipt.unverified).toEqual([])
	})

	it("keeps what only shared a source message", async () => {
		const fake = forgetFake()
		await seed(fake)

		await forget(fake, ["structured:fact:label"])

		expect(fake.findDoc("structured_mem", { key: "pet" })?.value).toBe(
			"The user has a cat",
		)
		expect(
			fake.findDoc("structured_mem", { key: "older" })?.invalidatedBy,
		).toEqual({ reason: "contradiction" })
		expect(
			fake.findDoc("structured_mem", { key: "inferred" })?.provenance,
		).toEqual({
			origin: "llm-inference",
			derivedFrom: ["The user has a cat"],
		})
		expect(
			fake.all("entities").map((row) => [row.entityId, row.sourceEventIds]),
		).toEqual([
			["en2", ["m3"]],
			["en3", ["m3"]],
		])
		expect(fake.all("relations")).toEqual([
			expect.objectContaining({
				fromEntityId: "en2",
				sourceEventIds: ["m3"],
				provenance: { runId: "m1" },
			}),
		])
		expect(fake.all("entity_links")).toEqual([])
	})

	it("matches audit rows on type and scope, and reports the unsure ones", async () => {
		const fake = forgetFake()
		await seed(fake)
		const sameKey = {
			mutationId: "other-type",
			collectionName: "structured_mem",
			documentId: "label",
			agentId: AGENT,
			oldValue: null,
			newValue: { ...OWN, type: "decision", key: "label", value: "Print them" },
		}
		const unsure = {
			mutationId: "no-identity",
			collectionName: "structured_mem",
			documentId: "label",
			agentId: AGENT,
			oldValue: null,
			newValue: { value: "something" },
		}
		await add(fake, "memory_mutations", sameKey, unsure)

		const receipt = await forget(fake, ["structured:fact:label"])

		const kept = fake.all("memory_mutations").map((row) => row.mutationId)
		expect(kept).toContain("other-type")
		expect(kept).toContain("no-identity")
		expect(receipt.unverified).toEqual([
			{
				collection: "memory_mutations",
				id: "no-identity",
				reason: expect.stringContaining("scope or type"),
			},
		])
	})

	it("keeps only a hash of a forgotten message's idempotency key", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", BODY, { idempotencyKey: "client-key-1" }),
		)

		await forget(fake, ["events/m1"])

		expect(JSON.stringify(fake.all("memory_mutations"))).not.toContain(
			"client-key-1",
		)
		expect(fake.all("memory_mutations")).toEqual([
			expect.objectContaining({
				collectionName: "forget",
				newValue: expect.objectContaining({
					counts: { events: 1 },
					idempotencyKeyHashes: [expect.stringMatching(/^[0-9a-f]{64}$/)],
				}),
			}),
		])
	})
})

describe("forget stays inside its scope", () => {
	const theirs = { agentId: AGENT, scope: "user" as const, scopeRef: "user:b" }

	it("keeps another scope's rows that happen to repeat the text", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, "memory_mutations", {
			mutationId: "theirs",
			collectionName: "structured_mem",
			documentId: "label",
			agentId: AGENT,
			oldValue: null,
			newValue: { ...theirs, type: "fact", key: "label", value: BODY },
		})
		await add(fake, "structured_mem_revisions", {
			...fact("label", BODY),
			...theirs,
		})
		await add(fake, "recall_traces", { ...theirs, traceId: "t2", query: BODY })

		await forget(fake, ["events/m1"])

		expect(
			fake.findDoc("memory_mutations", { mutationId: "theirs" }),
		).toBeTruthy()
		expect(fake.all("structured_mem_revisions")).toHaveLength(1)
		expect(fake.all("recall_traces")).toHaveLength(1)
	})

	it("counts a fact elsewhere built from the message, and leaves it", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, "structured_mem", {
			...fact("label", "Elsewhere", ["m1"]),
			...theirs,
		})

		const receipt = await forget(fake, ["events/m1"])

		expect(receipt.related).toEqual([])
		expect(receipt.unverified.map((row) => row.collection)).toEqual([
			"structured_mem",
		])
		expect(fake.all("structured_mem")).toHaveLength(1)
	})

	it("relates a procedure that repeats the text", async () => {
		const fake = forgetFake()
		await seedMessages(fake, message("m1", BODY))
		await add(fake, "procedures", {
			...OWN,
			procedureId: "collect",
			name: "Collect a parcel",
			steps: ["say the label"],
			searchText: `Collect a parcel. ${BODY}`,
		})

		const { preview } = await forget(fake, ["events/m1"])

		expect(preview.related.map((row) => row.id)).toEqual(["procedure:collect"])
	})
})

describe("literal copies", () => {
	const body = "$500 (cash) is in DRAWER *7."

	it("relates a repeat in another case, and reads no text as a pattern", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", body),
			message("m2", `Again: ${body.toLowerCase()}`),
			message("m3", "$500 cash is in drawer 77."),
		)

		const { preview } = await forget(fake, ["events/m1"])

		expect(preview.related.map((row) => row.id)).toEqual(["events/m2"])
	})
})
