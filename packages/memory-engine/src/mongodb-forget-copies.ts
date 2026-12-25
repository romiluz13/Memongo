import type { Collection, Document, Filter } from "mongodb"
import type { ForgetContext } from "./mongodb-forget-delete.js"
import {
	citedEventIds,
	derivedKinds,
	repeats,
	repeatsFilter,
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
	/** Message bodies. */
	bodies: string[]
	/** Current and earlier values of the deleted facts. */
	values: Set<string>
	factKeys: Set<string>
}

// A text below this length is only a copy when it matches a body exactly.
const MIN_QUOTE = 12

function copyTests(forgotten: Forgotten) {
	const bodies = forgotten.bodies.filter(Boolean)
	const repeatsBody = (text: unknown) =>
		bodies.some((body) => repeats(text, body))
	const quotes = (text: unknown) =>
		typeof text === "string" &&
		(forgotten.values.has(text) ||
			repeatsBody(text) ||
			(text.length >= MIN_QUOTE &&
				forgotten.bodies.some((body) => body.includes(text))))
	return { bodies, repeatsBody, quotes }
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

const textOfRow = (row: Document | null | undefined) =>
	row?.value ?? row?.searchText

/**
 * Older values of what stays: a revision a forgotten message wrote, or one
 * that repeats it, goes. Run while the rows still cite their messages.
 */
export async function scrubHistory(ctx: ForgetContext, forgotten: Forgotten) {
	const { db, prefix, partition, session } = ctx
	const { eventIds } = forgotten
	if (eventIds.length === 0) return
	const gone = new Set(eventIds)
	const { bodies, repeatsBody } = copyTests(forgotten)
	for (const kind of derivedKinds(db, prefix)) {
		const citing = {
			agentId: partition.agentId,
			$or: [
				{ sourceEventIds: { $in: eventIds } },
				{ "provenance.supportingEventIds": { $in: eventIds } },
			],
		}
		const identities = new Map<string, Document>()
		for (const collection of [kind.current, kind.revisions]) {
			for (const row of await collection.find(citing, { session }).toArray()) {
				const identity = kind.identity(row)
				identities.set(JSON.stringify(identity), identity)
			}
		}
		for (const identity of identities.values()) {
			const revisions = await kind.revisions
				.find(identity, { session })
				.sort({ revision: 1 })
				.toArray()
			const seen = new Set<string>()
			for (const row of revisions) {
				if (cameFromForgotten(seen, row, gone) || repeatsBody(textOfRow(row)))
					await kind.revisions.deleteOne({ _id: row._id }, { session })
				for (const id of citedEventIds(row)) seen.add(id)
			}
		}
		const field = kind.kind === "fact" ? "value" : "searchText"
		if (bodies.length > 0)
			await kind.revisions.deleteMany(
				{ ...partition, $or: bodies.map((body) => repeatsFilter(field, body)) },
				{ session },
			)
	}
}

/** Fields of another fact that quote a forgotten one. */
function quotedFields(
	row: Document | null | undefined,
	forgotten: Forgotten,
): { set: Document; unset: string[] } {
	const { quotes } = copyTests(forgotten)
	const set: Document = {}
	const unset: string[] = []
	const by = row?.invalidatedBy
	if (by && (forgotten.factKeys.has(by.byKey) || quotes(by.byValue)))
		unset.push(
			"invalidatedBy.byKey",
			"invalidatedBy.byValue",
			"invalidatedBy.rationale",
		)
	const derived = strings(row?.provenance?.derivedFrom)
	const kept = derived.filter((value) => !quotes(value))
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

export async function scrubReferences(
	ctx: ForgetContext,
	forgotten: Forgotten,
) {
	const { db, prefix, partition, session } = ctx
	const [facts] = derivedKinds(db, prefix)
	for (const collection of [facts.current, facts.revisions]) {
		const rows = await collection
			.find(
				{
					...partition,
					$or: [
						{ "invalidatedBy.byValue": { $exists: true } },
						{ "invalidatedBy.byKey": { $exists: true } },
						{ "provenance.derivedFrom": { $exists: true } },
					],
				},
				{ session },
			)
			.toArray()
		for (const row of rows) {
			const { set, unset } = quotedFields(row, forgotten)
			const update = updateOf(set, unset)
			if (update)
				await collection.updateOne({ _id: row._id }, update, { session })
		}
	}
}

const SIDES = ["oldValue", "newValue"] as const

/**
 * Audit rows of the deleted items, matched on type, scope and key together;
 * snapshots of what stays that hold a copy; and rows no identity can settle.
 */
export async function scrubAudit(
	ctx: ForgetContext,
	forgotten: Forgotten,
	deleted: Array<{ collectionName: string; key: string; identity: Document }>,
	quarantineIds: string[],
): Promise<Unverified[]> {
	const { db, prefix, partition, session } = ctx
	const { agentId, scope, scopeRef } = partition
	const audit = mutationsCollection(db, prefix)
	const gone = new Set(forgotten.eventIds)
	const { bodies, repeatsBody } = copyTests(forgotten)
	const onSide = (side: string, fields: Document) =>
		Object.fromEntries(
			Object.entries(fields).map(([k, v]) => [`${side}.${k}`, v]),
		)

	for (const item of deleted) {
		const handle = [
			item.collectionName === "procedures" ? "procedure" : "structured",
			agentId,
			scope,
			scopeRef,
			...(item.identity.type ? [item.identity.type] : []),
			item.key,
		]
			.map((part) => encodeURIComponent(String(part)))
			.join(":")
		await audit.deleteMany(
			{
				agentId,
				collectionName: item.collectionName,
				$or: [
					{ documentId: handle },
					...SIDES.map((side) => onSide(side, item.identity)),
				],
			},
			{ session },
		)
	}

	// A citation proves a copy in any scope; matching text only in this one.
	const snapshots: Filter<Document>[] = SIDES.flatMap((side) => [
		...(gone.size > 0
			? [{ [`${side}.sourceEventIds`]: { $in: forgotten.eventIds } }]
			: []),
		...bodies.flatMap((body) =>
			["value", "searchText"].map((field) => ({
				...onSide(side, { scope, scopeRef }),
				...repeatsFilter(`${side}.${field}`, body),
			})),
		),
	])
	if (snapshots.length > 0) {
		const rows = await audit
			.find(
				{
					agentId,
					collectionName: { $in: ["structured_mem", "procedures"] },
					$or: snapshots,
				},
				{ session },
			)
			.toArray()
		for (const row of rows) {
			const before = new Set(row.oldValue ? citedEventIds(row.oldValue) : [])
			if (
				cameFromForgotten(new Set(), row.oldValue, gone) ||
				cameFromForgotten(before, row.newValue, gone) ||
				repeatsBody(textOfRow(row.oldValue)) ||
				repeatsBody(textOfRow(row.newValue))
			)
				await audit.deleteOne({ _id: row._id }, { session })
		}
	}

	const quoting = await audit
		.find(
			{
				agentId,
				collectionName: "structured_mem",
				$or: SIDES.flatMap((side) => [
					{ [`${side}.invalidatedBy.byValue`]: { $exists: true } },
					{ [`${side}.invalidatedBy.byKey`]: { $exists: true } },
					{ [`${side}.provenance.derivedFrom`]: { $exists: true } },
				]),
			},
			{ session },
		)
		.toArray()
	for (const row of quoting) {
		const set: Document = {}
		const unset: string[] = []
		for (const side of SIDES) {
			const value = row[side]
			if (value?.scope !== scope || value?.scopeRef !== scopeRef) continue
			const quoted = quotedFields(value, forgotten)
			Object.assign(set, onSide(side, quoted.set))
			unset.push(...quoted.unset.map((field) => `${side}.${field}`))
		}
		const update = updateOf(set, unset)
		if (update) await audit.updateOne({ _id: row._id }, update, { session })
	}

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
	for (const item of deleted) {
		const rows = await audit
			.find(
				{ agentId, collectionName: item.collectionName, documentId: item.key },
				{ session },
			)
			.toArray()
		for (const row of rows) {
			// A row that names a scope and type is another item's.
			const named = SIDES.some(
				(side) =>
					row[side]?.scope &&
					row[side]?.scopeRef &&
					(!item.identity.type || row[side]?.type),
			)
			if (!named)
				unverified.push({
					collection: "memory_mutations",
					id: String(row.mutationId),
					reason: "an audit row with this key names no scope or type",
				})
		}
	}
	return unverified
}

/** Entities, relations and links lose the source id, and go when none is left. */
export async function scrubGraph(ctx: ForgetContext, forgotten: Forgotten) {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	const { eventIds } = forgotten
	if (eventIds.length === 0) return
	const gone = new Set(eventIds)
	const audit = mutationsCollection(db, prefix)
	const entities = entitiesCollection(db, prefix)
	const edges = [
		relationsCollection(db, prefix),
		entityLinksCollection(db, prefix),
	]
	const dropSource = async (collection: Collection) => {
		const removed: Document[] = []
		const rows = await collection
			.find({ agentId, sourceEventIds: { $in: eventIds } }, { session })
			.toArray()
		for (const row of rows) {
			const kept = strings(row.sourceEventIds).filter((id) => !gone.has(id))
			if (kept.length === 0) {
				await collection.deleteOne({ _id: row._id }, { session })
				removed.push(row)
				continue
			}
			await collection.updateOne(
				{ _id: row._id },
				{
					$set: { sourceEventIds: kept },
					...(gone.has(String(row.provenance?.runId))
						? { $unset: { "provenance.rationale": "" } }
						: {}),
				},
				{ session },
			)
		}
		return removed
	}

	const removedEntities = await dropSource(entities)
	const removedEdges: Document[] = []
	for (const collection of edges) {
		removedEdges.push(...(await dropSource(collection)))
		for (const entity of removedEntities) {
			const touching = {
				agentId,
				scope: entity.scope,
				scopeRef: entity.scopeRef,
				$or: [
					{ fromEntityId: entity.entityId },
					{ toEntityId: entity.entityId },
				],
			}
			removedEdges.push(
				...(await collection.find(touching, { session }).toArray()),
			)
			await collection.deleteMany(touching, { session })
		}
	}

	if (removedEntities.length > 0)
		await audit.deleteMany(
			{
				agentId,
				collectionName: "entities",
				documentId: { $in: removedEntities.map((row) => row.entityId) },
			},
			{ session },
		)
	for (const edge of removedEdges) {
		await audit.deleteMany(
			{
				agentId,
				collectionName: "relations",
				documentId: `${edge.fromEntityId}:${edge.toEntityId}`,
				$or: SIDES.map((side) => ({ [`${side}.type`]: edge.type })),
			},
			{ session },
		)
	}
	await audit.deleteMany(
		{
			agentId,
			collectionName: "relations",
			$or: SIDES.map((side) => ({
				[`${side}.provenance.runId`]: { $in: eventIds },
			})),
		},
		{ session },
	)
}

/** Text kept by evidence rows, session chunks and recall traces. */
export async function deleteDerivedText(
	ctx: ForgetContext,
	forgotten: Forgotten,
	forgottenIds: string[],
) {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	const { eventIds } = forgotten
	const evidence = memoryEvidenceCollection(db, prefix)
	if (forgottenIds.length > 0)
		await evidence.deleteMany(
			{ ...partition, path: { $in: forgottenIds } },
			{ session },
		)
	if (eventIds.length > 0) {
		await evidence.deleteMany(
			{
				agentId,
				$or: [
					{ sourceEventIds: { $in: eventIds } },
					{ "provenance.sourceEventIds": { $in: eventIds } },
				],
			},
			{ session },
		)
		await sessionChunksCollection(db, prefix).deleteMany(
			{ agentId, "metadata.sourceEventIds": { $in: eventIds } },
			{ session },
		)
	}
	const texts = [...forgotten.bodies, ...forgotten.values].filter(Boolean)
	if (texts.length > 0)
		await recallTracesCollection(db, prefix).deleteMany(
			{
				agentId,
				scope: { $in: [partition.scope, null] },
				scopeRef: { $in: [partition.scopeRef, null] },
				$or: texts.map((text) => repeatsFilter("query", text)),
			},
			{ session },
		)
}
