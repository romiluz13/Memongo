// What a preview reports beyond what it would delete. It reads text, so it runs
// outside the delete's transaction and nothing here is ever deleted.
import type { Collection, Db, Document } from "mongodb"
import {
	forgottenOf,
	planGraph,
	planQuotes,
	type Unverified,
} from "./mongodb-forget-copies.js"
import { findEchoes } from "./mongodb-forget-echoes.js"
import {
	derivedKinds,
	elsewhereRows,
	type ForgetItem,
	type ForgetPlan,
	inPartition,
	type Kind,
	noteElsewhere,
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
	entitiesCollection,
	entityLinksCollection,
	eventsCollection,
	memoryEvidenceCollection,
	memoryQuarantineCollection,
	mutationsCollection,
	recallTracesCollection,
	relationsCollection,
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

/**
 * Text is matched in the caller's scope and ref only. Documents and memory
 * files are not read: a key may be barred from them. Files on disk, and rows
 * that carry no scope (relevance runs among them), are not checked either.
 */
export async function reportForget(params: {
	db: Db
	prefix: string
	partition: Partition
	plan: ForgetPlan
}): Promise<{
	related: ForgetItem[]
	/** Listed after `related`, and not under its cap. */
	echoes: ForgetItem[]
	moreRelated: boolean
	unverified: Unverified[]
}> {
	const { db, prefix, partition, plan } = params
	const { agentId, scope, scopeRef } = partition
	const events = eventsCollection(db, prefix)
	const entries = [...plan.items.values()]
	const related = new Map(plan.related)
	const elsewhere = new Map(
		[...plan.elsewhere].map(([name, rows]) => [name, new Set(rows)]),
	)
	let moreRelated = false

	const relate = (
		row: Pick<ForgetItem, "id" | "kind" | "text">,
		reason: string,
	) => {
		if (!plan.items.has(row.id) && !related.has(row.id))
			related.set(row.id, { ...row, reason })
	}

	for (const { kind, doc } of entries) {
		if (kind !== "message" || doc.role !== "user" || !doc.sessionId) continue
		const session = { ...partition, sessionId: doc.sessionId }
		// The plan's documents carry no _id, which orders the turns of one time.
		const own = await events.findOne(
			{ ...session, eventId: doc.eventId },
			{ projection: { _id: 1 } },
		)
		const first = async (filter: Document) =>
			(
				await events
					.find({ ...session, ...filter })
					.sort({ timestamp: 1, _id: 1 })
					.limit(1)
					.toArray()
			)[0]
		const reply =
			(own &&
				(await first({ timestamp: doc.timestamp, _id: { $gt: own._id } }))) ??
			(await first({ timestamp: { $gt: doc.timestamp } }))
		if (reply?.role === "assistant")
			relate(
				{
					id: messageId(String(reply.eventId)),
					kind: "message",
					text: textOf("message", reply),
				},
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
				.map((entry) => textOf(entry.kind, entry.doc))
				.filter(Boolean),
		),
	]

	for (const { name, removed, kept } of await planGraph({
		db,
		prefix,
		partition,
		eventIds,
	}))
		if (removed.length + kept.length > 0)
			relate(
				{ id: name, kind: "derived", text: "" },
				`${removed.length} row(s) deleted, edges from other messages included; ${kept.length} row(s) lose their extra fields`,
			)

	const quoting = await planQuotes({
		db,
		prefix,
		partition,
		forgotten: forgottenOf(entries),
	})
	if (quoting.length > 0) {
		const audited = quoting.filter((row) => row.audit).length
		relate(
			{ id: "quotes", kind: "derived", text: "" },
			`${quoting.length - audited} fact row(s) and ${audited} audit row(s) that stay lose a quote of what is forgotten`,
		)
	}

	// Other scopes keep their graph and evidence rows too; only count them.
	if (eventIds.length > 0) {
		const holders = [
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
		for (const [name, collection, fields] of holders) {
			const rows = await collection(db, prefix)
				.find(
					{
						agentId,
						$or: fields.map((field) => ({ [field]: { $in: eventIds } })),
					},
					{ projection: { scope: 1, scopeRef: 1 } },
				)
				.toArray()
			for (const row of rows.filter((r) => !inPartition(partition, r)))
				noteElsewhere(elsewhere, name, String(row._id))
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
				reason,
			)

		const [facts, procedures] = derivedKinds(db, prefix)
		// Only a row that still stands has a history this scope's key can read.
		const textIfStanding = async (kind: Kind, doc: Document) =>
			(await kind.current.findOne(kind.identity(doc), {
				projection: { _id: 1 },
			}))
				? textOf(kind.kind, doc)
				: ""
		for (const [collection, why] of [
			[facts.current, reason],
			[facts.revisions, "an earlier value repeats a forgotten text"],
		] as const)
			for (const doc of await scan(collection, partition, ["value", "context"]))
				relate(
					{
						id: factId(String(doc.type), String(doc.key)),
						kind: "fact",
						text: await textIfStanding(facts, doc),
					},
					why,
				)
		for (const collection of [procedures.current, procedures.revisions])
			for (const doc of await scan(collection, partition, ["searchText"]))
				relate(
					{
						id: procedureId(String(doc.procedureId)),
						kind: "procedure",
						text: await textIfStanding(procedures, doc),
					},
					reason,
				)

		for (const doc of await scan(
			memoryQuarantineCollection(db, prefix),
			partition,
			["content", "structuredCandidate.value", "searchText"],
		))
			relate(
				{
					id: quarantineEntryId(String(doc.quarantineId)),
					kind: "quarantine",
					text: textOf("quarantine", doc),
				},
				"a pending entry that repeats a forgotten text",
			)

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
				filter: { ...partition, topHitIds: { $nin: hits } },
				fields: ["query"],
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

	const { echoes, more } = await findEchoes({
		db,
		prefix,
		partition,
		entries,
		listed: new Set([...plan.items.keys(), ...related.keys()]),
	})

	return {
		related: [...related.values()],
		echoes,
		moreRelated: moreRelated || more,
		unverified: [...unverified, ...elsewhereRows(elsewhere)],
	}
}
