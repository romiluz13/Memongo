import type { Collection, Document } from "mongodb"
import type { ForgetContext } from "./mongodb-forget-delete.js"
import {
	citedEventIds,
	derivedKinds,
	IDENTITY,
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
	/** Current and earlier values of the deleted facts. */
	values: Set<string>
	facts: Array<{ type: string; key: string }>
}

/** A fact or procedure by its identity, as its audit rows name it. */
export type Identified = {
	collectionName: "structured_mem" | "procedures"
	key: string
	identity: Document
}

export function identified(doc: Document): Identified {
	const { scope, scopeRef, type, key, procedureId } = doc
	return procedureId === undefined
		? {
				collectionName: "structured_mem",
				key: String(key),
				identity: { scope, scopeRef, type, key },
			}
		: {
				collectionName: "procedures",
				key: String(procedureId),
				identity: { scope, scopeRef, procedureId },
			}
}

/** A snapshot whose own sources, new since the one before it, are all gone. */
function cameFromForgotten(
	before: Set<string>,
	row: Document | null | undefined,
	gone: Set<string>,
): boolean {
	const introduced = row
		? citedEventIds(row).filter((id) => !before.has(id))
		: []
	return introduced.length > 0 && introduced.every((id) => gone.has(id))
}

/** Exact matches only: a value a forgotten fact held, or its type and key. */
function quotedFields(
	row: Document | null | undefined,
	forgotten: Forgotten,
): { set: Document; unset: string[] } {
	const set: Document = {}
	const unset: string[] = []
	const by = row?.invalidatedBy
	// A contradiction always names a fact of type "fact".
	const type =
		by?.byType ?? (by?.reason === "contradiction" ? "fact" : undefined)
	if (
		by &&
		(forgotten.values.has(by.byValue) ||
			forgotten.facts.some(
				(fact) => fact.key === by.byKey && (!type || fact.type === type),
			))
	)
		unset.push(
			"invalidatedBy.byKey",
			"invalidatedBy.byValue",
			"invalidatedBy.rationale",
		)
	const derived = strings(row?.provenance?.derivedFrom)
	const kept = derived.filter((value) => !forgotten.values.has(value))
	if (kept.length < derived.length) {
		set["provenance.derivedFrom"] = kept
		unset.push("provenance.rationale")
	}
	return { set, unset }
}

function updateOf(set: Document, unset: string[]): Document | null {
	const update: Document = {}
	if (Object.keys(set).length > 0) update.$set = set
	if (unset.length > 0)
		update.$unset = Object.fromEntries(unset.map((field) => [field, ""]))
	return Object.keys(update).length > 0 ? update : null
}

const SIDES = ["oldValue", "newValue"] as const

/** What the scrubs below read; nothing else of a row is loaded. */
const SCRUB_FIELDS = {
	revision: 1,
	sourceEventIds: 1,
	"provenance.supportingEventIds": 1,
	"provenance.derivedFrom": 1,
	invalidatedBy: 1,
}
const AUDIT_FIELDS = {
	mutationId: 1,
	collectionName: 1,
	documentId: 1,
	...Object.fromEntries(
		SIDES.flatMap((side) =>
			[
				"scope",
				"scopeRef",
				"type",
				"key",
				"procedureId",
				...Object.keys(SCRUB_FIELDS),
			].map((field) => [`${side}.${field}`, 1]),
		),
	),
}
const GRAPH_FIELDS = {
	entityId: 1,
	fromEntityId: 1,
	toEntityId: 1,
	type: 1,
	sourceEventIds: 1,
	"provenance.runId": 1,
}
const RELATION_AUDIT_FIELDS = {
	documentId: 1,
	...Object.fromEntries(
		SIDES.flatMap((side) =>
			["scope", "scopeRef", "type", "provenance.runId"].map((field) => [
				`${side}.${field}`,
				1,
			]),
		),
	),
}

/**
 * What stays in this partition and cites a forgotten message, or quotes a
 * forgotten fact exactly, stops doing both: history the message wrote goes,
 * with the source ids and the audit snapshots. The deleted items lose their
 * audit rows.
 */
export async function scrubSurvivors(
	ctx: ForgetContext,
	forgotten: Forgotten,
	deleted: Identified[],
	quarantineIds: string[],
): Promise<Unverified[]> {
	const { db, prefix, partition, session } = ctx
	const { agentId, scope, scopeRef } = partition
	const { eventIds, values } = forgotten
	const gone = new Set(eventIds)
	const touched: Identified[] = []

	const scrubRow = async (collection: Collection, row: Document) => {
		const { set, unset } = quotedFields(row, forgotten)
		if (strings(row.sourceEventIds).some((id) => gone.has(id)))
			set.sourceEventIds = strings(row.sourceEventIds).filter(
				(id) => !gone.has(id),
			)
		const supporting = strings(row.provenance?.supportingEventIds)
		if (supporting.some((id) => gone.has(id)))
			set["provenance.supportingEventIds"] = supporting.filter(
				(id) => !gone.has(id),
			)
		const update = updateOf(set, unset)
		if (update)
			await collection.updateOne({ _id: row._id }, update, { session })
	}

	for (const kind of derivedKinds(db, prefix)) {
		const clauses: Document[] = []
		if (eventIds.length > 0)
			clauses.push(
				{ sourceEventIds: { $in: eventIds } },
				{ "provenance.supportingEventIds": { $in: eventIds } },
			)
		if (kind.kind === "fact" && forgotten.facts.length > 0)
			clauses.push(
				{ "invalidatedBy.byValue": { $in: [...values] } },
				{ "invalidatedBy.byKey": { $in: forgotten.facts.map((f) => f.key) } },
				{ "provenance.derivedFrom": { $in: [...values] } },
			)
		if (clauses.length === 0) continue
		const identities = new Map<string, Document>()
		for (const collection of [kind.current, kind.revisions]) {
			const rows = await collection
				.find({ ...partition, $or: clauses }, { session, projection: IDENTITY })
				.toArray()
			for (const row of rows) {
				const identity = kind.identity(row)
				identities.set(JSON.stringify(identity), identity)
			}
		}
		for (const identity of identities.values()) {
			touched.push(identified(identity))
			const revisions = await kind.revisions
				.find(identity, { session, projection: SCRUB_FIELDS })
				.sort({ revision: 1 })
				.toArray()
			const seen = new Set<string>()
			for (const row of revisions) {
				if (cameFromForgotten(seen, row, gone))
					await kind.revisions.deleteOne({ _id: row._id }, { session })
				else await scrubRow(kind.revisions, row)
				for (const id of citedEventIds(row)) seen.add(id)
			}
			const current = await kind.current.findOne(identity, {
				session,
				projection: SCRUB_FIELDS,
			})
			if (current) await scrubRow(kind.current, current)
		}
	}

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

	// A write names its audit row by bare key, an invalidation by handle.
	const handle = ({ collectionName, key, identity }: Identified) =>
		[
			collectionName === "procedures" ? "procedure" : "structured",
			agentId,
			scope,
			scopeRef,
			...(identity.type ? [identity.type] : []),
			key,
		]
			.map((part) => encodeURIComponent(String(part)))
			.join(":")
	const named = [...deleted, ...touched]
	if (named.length === 0) return []
	const removed = new Set(deleted.map(handle))
	const unverified: Unverified[] = []
	const rows = await audit
		.find(
			{
				agentId,
				collectionName: { $in: ["structured_mem", "procedures"] },
				documentId: { $in: named.flatMap((i) => [i.key, handle(i)]) },
			},
			{ session, projection: AUDIT_FIELDS },
		)
		.toArray()
	for (const row of rows) {
		const owner = named.find(
			(item) =>
				item.collectionName === row.collectionName &&
				(row.documentId === handle(item) ||
					SIDES.some((side) =>
						Object.entries(item.identity).every(
							([field, value]) => row[side]?.[field] === value,
						),
					)),
		)
		if (!owner) {
			// A row that names a scope, and a fact's type, is another item's.
			const elsewhere = SIDES.some(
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
			continue
		}
		const before = new Set(row.oldValue ? citedEventIds(row.oldValue) : [])
		if (
			removed.has(handle(owner)) ||
			cameFromForgotten(new Set(), row.oldValue, gone) ||
			cameFromForgotten(before, row.newValue, gone)
		) {
			await audit.deleteOne({ _id: row._id }, { session })
			continue
		}
		const set: Document = {}
		const unset: string[] = []
		for (const side of SIDES) {
			const value = row[side]
			if (value?.scope !== scope || value?.scopeRef !== scopeRef) continue
			const quoted = quotedFields(value, forgotten)
			for (const [field, kept] of Object.entries(quoted.set))
				set[`${side}.${field}`] = kept
			unset.push(...quoted.unset.map((field) => `${side}.${field}`))
		}
		const update = updateOf(set, unset)
		if (update) await audit.updateOne({ _id: row._id }, update, { session })
	}
	return unverified
}

/** Entities, relations and links lose the source id, and go when none is left. */
export async function scrubGraph(ctx: ForgetContext, eventIds: string[]) {
	const { db, prefix, partition, session } = ctx
	const { agentId, scope, scopeRef } = partition
	if (eventIds.length === 0) return
	const gone = new Set(eventIds)
	const audit = mutationsCollection(db, prefix)
	const dropSource = async (collection: Collection) => {
		const removed: Document[] = []
		const kept: Document[] = []
		const rows = await collection
			.find(
				{ ...partition, sourceEventIds: { $in: eventIds } },
				{ session, projection: GRAPH_FIELDS },
			)
			.toArray()
		for (const row of rows) {
			const sources = strings(row.sourceEventIds).filter((id) => !gone.has(id))
			if (sources.length === 0) {
				await collection.deleteOne({ _id: row._id }, { session })
				removed.push(row)
				continue
			}
			await collection.updateOne(
				{ _id: row._id },
				{
					$set: { sourceEventIds: sources },
					...(gone.has(String(row.provenance?.runId))
						? { $unset: { "provenance.rationale": "" } }
						: {}),
				},
				{ session },
			)
			kept.push(row)
		}
		return { removed, kept }
	}

	const entities = await dropSource(entitiesCollection(db, prefix))
	const entityIds = entities.removed.map((row) => row.entityId)
	const removedEdges: Document[] = []
	const keptEdges: Document[] = []
	for (const collection of [
		relationsCollection(db, prefix),
		entityLinksCollection(db, prefix),
	]) {
		const edges = await dropSource(collection)
		removedEdges.push(...edges.removed)
		keptEdges.push(...edges.kept)
		if (entityIds.length === 0) continue
		const touching = {
			...partition,
			$or: [
				{ fromEntityId: { $in: entityIds } },
				{ toEntityId: { $in: entityIds } },
			],
		}
		removedEdges.push(
			...(await collection
				.find(touching, { session, projection: GRAPH_FIELDS })
				.toArray()),
		)
		await collection.deleteMany(touching, { session })
	}

	if (entityIds.length > 0)
		await audit.deleteMany(
			{ agentId, collectionName: "entities", documentId: { $in: entityIds } },
			{ session },
		)
	const pair = (edge: Document) => `${edge.fromEntityId}:${edge.toEntityId}`
	const removedTypes = new Set(
		removedEdges.map((edge) => `${pair(edge)}:${edge.type}`),
	)
	const pairs = [...removedEdges, ...keptEdges].map(pair)
	if (pairs.length === 0) return
	const rows = await audit
		.find(
			{ agentId, collectionName: "relations", documentId: { $in: pairs } },
			{ session, projection: RELATION_AUDIT_FIELDS },
		)
		.toArray()
	for (const row of rows) {
		const holds = SIDES.some((side) => {
			const value = row[side]
			if (!value) return false
			if (value.scope && (value.scope !== scope || value.scopeRef !== scopeRef))
				return false
			return (
				removedTypes.has(`${row.documentId}:${value.type}`) ||
				gone.has(value.provenance?.runId)
			)
		})
		if (holds) await audit.deleteOne({ _id: row._id }, { session })
	}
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
