import type { ClientSession, Collection, Db, Document } from "mongodb"
import type { ForgetContext } from "./mongodb-forget-delete.js"
import { makeEntityId } from "./mongodb-graph.js"
import type { Partition } from "./mongodb-memory-ids.js"
import {
	AUDIT_SIDES,
	auditCiting,
	auditHandle,
	derivedKinds,
	type ForgetEntry,
	identified,
	type Identified,
	inPartition,
	ownsAudit,
	strings,
} from "./mongodb-forget-plan.js"
import {
	entitiesCollection,
	entityLinksCollection,
	memoryEvidenceCollection,
	mutationsCollection,
	recallTracesCollection,
	relationsCollection,
	sessionChunksCollection,
} from "./mongodb-schema.js"

export type Unverified = { collection: string; id?: string; reason: string }

export type Forgotten = {
	eventIds: string[]
	/** Every value the deleted facts ever held. */
	values: Set<string>
	facts: Identified[]
}

export function forgottenOf(entries: ForgetEntry[]): Forgotten {
	return {
		eventIds: entries.flatMap(({ target }) =>
			target.kind === "message" ? [target.eventId] : [],
		),
		values: new Set(entries.flatMap((entry) => entry.values)),
		facts: entries.flatMap(({ kind, doc }) =>
			kind === "fact" ? [identified(doc)] : [],
		),
	}
}

/** Exact matches only: a value a forgotten fact held, or its type and key. */
function quotes(row: Document | null | undefined, forgotten: Forgotten) {
	const by = row?.invalidatedBy
	if (!by) return false
	// A contradiction always names a fact of type "fact".
	const type = by.byType ?? (by.reason === "contradiction" ? "fact" : undefined)
	return (
		forgotten.values.has(by.byValue) ||
		forgotten.facts.some(
			({ identity }) =>
				identity.key === by.byKey && (!type || identity.type === type),
		)
	)
}

const QUOTE_FIELDS = ["byKey", "byValue", "rationale"]

/** The rows that stay but quote what goes, and the fields each of them loses. */
export async function planQuotes(params: {
	db: Db
	prefix: string
	partition: Partition
	forgotten: Forgotten
	session?: ClientSession
}) {
	const { db, prefix, partition, forgotten, session } = params
	const { agentId } = partition
	const { values, facts } = forgotten
	const found: Array<{
		collection: Collection
		id: unknown
		audit: boolean
		unset: string[]
	}> = []
	if (values.size === 0 && facts.length === 0) return found
	const quoting = (on: string): Document[] => [
		{ [`${on}invalidatedBy.byValue`]: { $in: [...values] } },
		{
			[`${on}invalidatedBy.byKey`]: {
				$in: facts.map((fact) => fact.identity.key),
			},
		},
	]
	const goes = (row: Document) =>
		facts.some(({ identity }) =>
			Object.entries(identity).every(([field, value]) => row[field] === value),
		)
	const [{ current, revisions }] = derivedKinds(db, prefix)
	for (const collection of [current, revisions])
		for (const row of await collection
			.find({ ...partition, $or: quoting("") }, { session })
			.toArray())
			if (!goes(row) && quotes(row, forgotten))
				found.push({
					collection,
					id: row._id,
					audit: false,
					unset: QUOTE_FIELDS.map((field) => `invalidatedBy.${field}`),
				})
	const audit = mutationsCollection(db, prefix)
	for (const row of await audit
		.find(
			{
				agentId,
				collectionName: "structured_mem",
				$or: AUDIT_SIDES.flatMap((side) =>
					quoting(`${side}.`).map((quote) => ({
						[`${side}.scope`]: partition.scope,
						[`${side}.scopeRef`]: partition.scopeRef,
						...quote,
					})),
				),
			},
			{ session },
		)
		.toArray()) {
		if (facts.some((fact) => ownsAudit(partition, fact, row))) continue
		const unset = AUDIT_SIDES.filter(
			(side) =>
				row[side] &&
				inPartition(partition, row[side]) &&
				quotes(row[side], forgotten),
		).flatMap((side) =>
			QUOTE_FIELDS.map((field) => `${side}.invalidatedBy.${field}`),
		)
		if (unset.length > 0)
			found.push({ collection: audit, id: row._id, audit: true, unset })
	}
	return found
}

const namesOtherScope = (partition: Partition, row: Document) =>
	AUDIT_SIDES.some(
		(side) => row[side]?.scope && !inPartition(partition, row[side]),
	)

/**
 * A deleted fact or procedure loses its audit rows, and what quotes a forgotten
 * fact exactly stops.
 */
export async function scrubSurvivors(
	ctx: ForgetContext,
	forgotten: Forgotten,
	deleted: Identified[],
	quarantineIds: string[],
): Promise<Unverified[]> {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	const { eventIds } = forgotten

	const audit = mutationsCollection(db, prefix)
	if (quarantineIds.length > 0)
		await audit.deleteMany(
			{
				agentId,
				collectionName: "memory_quarantine",
				documentId: { $in: quarantineIds },
			},
			{ session },
		)

	const unverified: Unverified[] = []
	if (deleted.length > 0) {
		const rows = await audit
			.find(
				{
					agentId,
					collectionName: { $in: ["structured_mem", "procedures"] },
					documentId: {
						$in: deleted.flatMap((i) => [i.key, auditHandle(partition, i)]),
					},
				},
				{ session },
			)
			.toArray()
		for (const row of rows) {
			if (deleted.some((item) => ownsAudit(partition, item, row))) {
				await audit.deleteOne({ _id: row._id }, { session })
				continue
			}
			// A row that names a scope, and a fact's type, is another item's.
			const elsewhere = AUDIT_SIDES.some(
				(side) =>
					row[side]?.scope &&
					row[side]?.scopeRef &&
					(row.collectionName === "procedures" || row[side]?.type),
			)
			if (!elsewhere)
				unverified.push({
					collection: "memory_mutations",
					id: String(row.mutationId),
					reason: "an audit row with this key names no scope or type",
				})
		}
	}
	// A row that cites a forgotten message goes, whatever it names.
	if (eventIds.length > 0)
		for (const row of await audit
			.find(auditCiting(agentId, eventIds), { session })
			.toArray())
			if (!namesOtherScope(partition, row))
				await audit.deleteOne({ _id: row._id }, { session })

	for (const { collection, id, unset } of await planQuotes({
		...ctx,
		forgotten,
	}))
		await collection.updateOne(
			{ _id: id as Document["_id"] },
			{ $unset: Object.fromEntries(unset.map((field) => [field, ""])) },
			{ session },
		)
	return unverified
}

const GRAPH = [
	["entities", entitiesCollection],
	["relations", relationsCollection],
	["entity_links", entityLinksCollection],
] as const

/** What a graph row that stays loses: any of these can hold forgotten text. */
const STRIPPED = {
	entities: [
		"aliases",
		"attributes",
		"metadata",
		"wikiUrl",
		"ambiguousFlags",
		"provenance",
	],
	relations: ["metadata", "provenance", "supersedes", "invalidatedBy"],
	entity_links: ["provenance"],
}

/**
 * A graph row with no other source goes, with every edge of a deleted entity.
 * One with other sources keeps what identifies it: nothing says which message
 * gave it the rest.
 */
export async function planGraph(params: {
	db: Db
	prefix: string
	partition: Partition
	eventIds: string[]
	session?: ClientSession
}) {
	const { db, prefix, partition, eventIds, session } = params
	if (eventIds.length === 0) return []
	const gone = new Set(eventIds)
	const remaining = (row: Document) =>
		strings(row.sourceEventIds).filter((id) => !gone.has(id))
	const plan: Array<{
		name: keyof typeof STRIPPED
		collection: Collection
		removed: Document[]
		kept: Array<{ row: Document; sourceEventIds: string[] }>
	}> = []
	let removedIds: unknown[] = []
	for (const [name, of] of GRAPH) {
		const collection = of(db, prefix)
		const citing = await collection
			.find(
				{
					...partition,
					$or: [
						{ sourceEventIds: { $in: eventIds } },
						{ "provenance.runId": { $in: eventIds } },
					],
				},
				{ session },
			)
			.toArray()
		const removed = new Map(
			citing
				.filter((row) => remaining(row).length === 0)
				.map((row) => [String(row._id), row]),
		)
		if (name !== "entities" && removedIds.length > 0) {
			const edges = await collection
				.find(
					{
						...partition,
						$or: [
							{ fromEntityId: { $in: removedIds } },
							{ toEntityId: { $in: removedIds } },
						],
					},
					{ session },
				)
				.toArray()
			for (const row of edges) removed.set(String(row._id), row)
		}
		const kept = citing
			.filter((row) => !removed.has(String(row._id)))
			.map((row) => ({ row, sourceEventIds: remaining(row) }))
		if (name === "entities")
			removedIds = [...removed.values()].map((row) => row.entityId)
		plan.push({ name, collection, removed: [...removed.values()], kept })
	}
	return plan
}

export async function scrubGraph(ctx: ForgetContext, eventIds: string[]) {
	const { db, prefix, partition, session } = ctx
	const { agentId, scope, scopeRef } = partition
	const touched: Record<keyof typeof STRIPPED, Document[]> = {
		entities: [],
		relations: [],
		entity_links: [],
	}
	for (const { name, collection, removed, kept } of await planGraph({
		...ctx,
		eventIds,
	})) {
		for (const row of removed)
			await collection.deleteOne({ _id: row._id }, { session })
		for (const { row, sourceEventIds } of kept) {
			// An extracted id is a hash of the name, so such a name says nothing
			// new. Any other name may come from the forgotten message alone.
			const unnamed =
				name === "entities" &&
				makeEntityId(
					String(row.name),
					String(row.type),
					agentId,
					scope,
					scopeRef,
				) !== row.entityId
			await collection.updateOne(
				{ _id: row._id },
				{
					$set: {
						sourceEventIds,
						...(unnamed ? { name: row.entityId } : {}),
					},
					$unset: Object.fromEntries(STRIPPED[name].map((f) => [f, ""])),
				},
				{ session },
			)
		}
		touched[name] = [...removed, ...kept.map(({ row }) => row)]
	}

	const pair = (edge: Document) => `${edge.fromEntityId}:${edge.toEntityId}`
	const entityIds = touched.entities.map((row) => row.entityId)
	const pairs = touched.relations.map(pair)
	if (entityIds.length === 0 && pairs.length === 0) return
	const edges = new Set(
		touched.relations.map((edge) => `${pair(edge)}:${edge.type}`),
	)
	const audit = mutationsCollection(db, prefix)
	const rows = await audit
		.find(
			{
				agentId,
				$or: [
					{ collectionName: "entities", documentId: { $in: entityIds } },
					{ collectionName: "relations", documentId: { $in: pairs } },
				],
			},
			{ session },
		)
		.toArray()
	for (const row of rows)
		if (
			!namesOtherScope(partition, row) &&
			(row.collectionName === "entities" ||
				AUDIT_SIDES.some((side) =>
					edges.has(`${row.documentId}:${row[side]?.type}`),
				))
		)
			await audit.deleteOne({ _id: row._id }, { session })
}

/** Evidence rows, session chunks and recall traces, by the ids they hold. */
export async function deleteDerivedText(
	ctx: ForgetContext,
	eventIds: string[],
	forgottenIds: string[],
) {
	const { db, prefix, partition, session } = ctx
	const { agentId, scope, scopeRef } = partition
	if (forgottenIds.length === 0) return
	await memoryEvidenceCollection(db, prefix).deleteMany(
		{
			...partition,
			$or: [
				{ path: { $in: forgottenIds } },
				{ sourceEventIds: { $in: eventIds } },
				{ "provenance.sourceEventIds": { $in: eventIds } },
			],
		},
		{ session },
	)
	if (eventIds.length > 0)
		await sessionChunksCollection(db, prefix).deleteMany(
			{ ...partition, "metadata.sourceEventIds": { $in: eventIds } },
			{ session },
		)
	const hits = forgottenIds.flatMap((id) =>
		id.startsWith("events/") ? [id, `event:${id.slice(7)}`] : [id],
	)
	await recallTracesCollection(db, prefix).deleteMany(
		{
			agentId,
			scope: { $in: [scope, null] },
			scopeRef: { $in: [scopeRef, null] },
			topHitIds: { $in: hits },
		},
		{ session },
	)
}
