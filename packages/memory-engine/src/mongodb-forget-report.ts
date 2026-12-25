// What a preview reports beyond what it would delete. It reads text, so it runs
// outside the delete's transaction and nothing here is ever deleted.
import type { Collection, Db, Document } from "mongodb"
import type { Unverified } from "./mongodb-forget-copies.js"
import {
	derivedKinds,
	type ForgetItem,
	type ForgetPlan,
	inPartition,
	relatedEntry,
	textOf,
} from "./mongodb-forget-plan.js"
import {
	factId,
	messageId,
	type Partition,
	procedureId,
	quarantineEntryId,
} from "./mongodb-memory-ids.js"
import {
	chunksCollection,
	entitiesCollection,
	entityLinksCollection,
	eventsCollection,
	kbChunksCollection,
	memoryEvidenceCollection,
	memoryQuarantineCollection,
	mutationsCollection,
	recallTracesCollection,
	relationsCollection,
	relevanceRunsCollection,
	sessionChunksCollection,
} from "./mongodb-schema.js"

export const RELATED_LIMIT = 100

// A shorter text such as "yes" occurs inside unrelated rows.
const MIN_CONTAINED_TEXT = 12
const MAX_COMPARED_TEXT = 1000

// ASCII only, as MongoDB's $toLower is.
const fold = (text: string) =>
	text.replace(/[A-Z]+/g, (run) => run.toLowerCase())

/** A literal, case-blind scan of `field`: contained, or if short, equal. */
function repeats(field: string, original: string): Document {
	const value = {
		$toLower: {
			$cond: [{ $eq: [{ $type: `$${field}` }, "string"] }, `$${field}`, ""],
		},
	}
	// $literal: a text that starts with "$" is not a field path.
	const needle = { $literal: fold(original.slice(0, MAX_COMPARED_TEXT)) }
	return {
		$expr:
			original.length >= MIN_CONTAINED_TEXT
				? { $gte: [{ $indexOfCP: [value, needle] }, 0] }
				: { $eq: [value, needle] },
	}
}

export async function reportForget(params: {
	db: Db
	prefix: string
	partition: Partition
	plan: ForgetPlan
}): Promise<{
	related: ForgetItem[]
	moreRelated: boolean
	unverified: Unverified[]
}> {
	const { db, prefix, partition, plan } = params
	const { agentId, scope, scopeRef } = partition
	const events = eventsCollection(db, prefix)
	const entries = [...plan.items.values()]
	const related = new Map(plan.related)
	let moreRelated = false

	const relate = (
		row: Pick<ForgetItem, "id" | "kind" | "text">,
		doc: Document,
		reason: string,
	) => {
		const entry = relatedEntry(partition, row, doc, reason)
		if (!plan.items.has(entry.id) && !related.has(entry.id))
			related.set(entry.id, entry)
	}

	for (const { kind, doc } of entries) {
		if (kind !== "message" || doc.role !== "user" || !doc.sessionId) continue
		const [reply] = await events
			.find({
				...partition,
				sessionId: doc.sessionId,
				$or: [
					{ timestamp: { $gt: doc.timestamp } },
					{ timestamp: doc.timestamp, eventId: { $gt: doc.eventId } },
				],
			})
			.sort({ timestamp: 1, eventId: 1 })
			.limit(1)
			.toArray()
		if (reply?.role === "assistant")
			relate(
				{
					id: messageId(String(reply.eventId)),
					kind: "message",
					text: textOf("message", reply),
				},
				reply,
				"the reply to a forgotten message",
			)
	}

	const chosen = new Set(plan.items.keys())
	const eventIds = entries
		.filter((entry) => entry.kind === "message")
		.map((entry) => String(entry.doc.eventId))
	const texts = [
		...new Set(
			entries
				.filter((entry) => entry.kind === "message" || entry.kind === "fact")
				.map((entry) => entry.text)
				.filter(Boolean),
		),
	]

	// Other scopes keep their graph and evidence rows too; only say so.
	if (eventIds.length > 0) {
		const elsewhere = [
			["entities", entitiesCollection, ["sourceEventIds"]],
			["relations", relationsCollection, ["sourceEventIds"]],
			["entity_links", entityLinksCollection, ["sourceEventIds"]],
			[
				"memory_evidence",
				memoryEvidenceCollection,
				["sourceEventIds", "provenance.sourceEventIds"],
			],
			["session_chunks", sessionChunksCollection, ["metadata.sourceEventIds"]],
		] as const
		for (const [name, collection, fields] of elsewhere) {
			const rows = await collection(db, prefix)
				.find({
					agentId,
					$or: fields.map((field) => ({ [field]: { $in: eventIds } })),
				})
				.toArray()
			for (const row of rows.filter((r) => !inPartition(partition, r)))
				relate(
					{
						id: `${name}:${String(row.entityId ?? row.relationId ?? row.canonicalId ?? row._id)}`,
						kind: "derived",
						text: "",
					},
					row,
					"cites a forgotten message, in another scope",
				)
		}
	}

	const unverified: Unverified[] = []
	if (texts.length > 0) {
		const anyOf = (fields: string[]) => ({
			$or: texts.flatMap((text) => fields.map((field) => repeats(field, text))),
		})
		const limit = RELATED_LIMIT + chosen.size + 1
		const scan = async (
			collection: Collection,
			filter: Document,
			fields: string[],
		) => {
			const rows = await collection
				.find({ ...filter, $and: [anyOf(fields)] })
				.limit(limit)
				.toArray()
			moreRelated ||= rows.length === limit
			return rows
		}
		const reason = "repeats a forgotten text"

		for (const doc of await scan(events, partition, ["body"]))
			relate(
				{
					id: messageId(String(doc.eventId)),
					kind: "message",
					text: textOf("message", doc),
				},
				doc,
				reason,
			)

		const [facts, procedures] = derivedKinds(db, prefix)
		for (const [collection, why] of [
			[facts.current, reason],
			[facts.revisions, "an earlier value repeats a forgotten text"],
		] as const)
			for (const doc of await scan(collection, partition, ["value", "context"]))
				relate(
					{
						id: factId(String(doc.type), String(doc.key)),
						kind: "fact",
						text: textOf("fact", doc),
					},
					doc,
					why,
				)
		for (const collection of [procedures.current, procedures.revisions])
			for (const doc of await scan(collection, partition, ["searchText"]))
				relate(
					{
						id: procedureId(String(doc.procedureId)),
						kind: "procedure",
						text: textOf("procedure", doc),
					},
					doc,
					reason,
				)

		for (const doc of await scan(
			memoryQuarantineCollection(db, prefix),
			{ agentId },
			["content", "structuredCandidate.value"],
		))
			if (inPartition(partition, doc))
				relate(
					{
						id: quarantineEntryId(String(doc.quarantineId)),
						kind: "quarantine",
						text: textOf("quarantine", doc),
					},
					doc,
					"a pending entry that repeats a forgotten text",
				)

		// Memory files and knowledge documents are restored by their source, so
		// the source is what has to change. Message chunks go with their event.
		for (const [name, collection, filter] of [
			[
				"chunks",
				chunksCollection(db, prefix),
				{
					agentId,
					$or: [{ path: { $lt: "events/" } }, { path: { $gte: "events0" } }],
				},
			],
			[
				"kb_chunks",
				kbChunksCollection(db, prefix),
				{ $or: [{ agentId }, { scopeRef }] },
			],
		] as const)
			for (const doc of await scan(collection, filter, ["text"]))
				relate(
					{
						id: `${name}:${String(doc.path ?? doc._id)}`,
						kind: "document",
						text: String(doc.text),
					},
					doc,
					"a file or document that repeats a forgotten text",
				)

		const own = { $in: [scope, null] }
		const ownRef = { $in: [scopeRef, null] }
		const hits = [...chosen]
		const uncounted = [
			{
				collection: "memory_mutations",
				rows: mutationsCollection(db, prefix),
				filter: {
					agentId,
					"newValue.scope": scope,
					"newValue.scopeRef": scopeRef,
					documentId: {
						$nin: entries.flatMap(({ target }) =>
							target.kind === "fact"
								? [target.key]
								: target.kind === "procedure"
									? [target.procedureId]
									: [],
						),
					},
				},
				fields: ["oldValue.value", "newValue.value"],
			},
			{
				collection: "recall_traces",
				rows: recallTracesCollection(db, prefix),
				filter: {
					agentId,
					scope: own,
					scopeRef: ownRef,
					topHitIds: { $nin: hits },
				},
				fields: ["query"],
			},
			{
				collection: "relevance_runs",
				rows: relevanceRunsCollection(db, prefix),
				filter: { agentId },
				fields: ["queryRedacted"],
			},
		]
		for (const { collection, rows, filter, fields } of uncounted) {
			const count = await rows.countDocuments({
				...filter,
				$and: [anyOf(fields)],
			})
			if (count > 0)
				unverified.push({
					collection,
					reason: `${count} row(s) repeat a forgotten text and have no id to forget them by`,
				})
		}
	}

	return {
		related: [...related.values()],
		moreRelated,
		unverified,
	}
}
