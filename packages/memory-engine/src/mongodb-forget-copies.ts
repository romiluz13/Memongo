import type { Collection, Document } from "mongodb"
import type { ForgetContext } from "./mongodb-forget-delete.js"
import {
	AUDIT_SIDES,
	auditCiting,
	derivedKinds,
	inPartition,
	strings,
	type Touched,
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

/** A row that stays, without what the forgotten messages put in it. */
function withoutForgotten(
	current: Document,
	item: Touched,
	forgotten: Forgotten,
): Document | null {
	const gone = new Set(forgotten.eventIds)
	const { set, unset } = quotedFields(current, forgotten)
	const writers = [...new Set(item.writers)].filter((id) => !gone.has(id))
	set.sourceEventIds = writers
	// Kept so that forgetting them later still finds their text here. They are
	// not sources: they must not vouch for the value then.
	const origins = [...item.context, ...item.rationale].filter(
		(id) => !gone.has(id) && !writers.includes(id),
	)
	const supporting = strings(current.provenance?.supportingEventIds)
	if (supporting.length > 0 || origins.length > 0)
		set["provenance.supportingEventIds"] = [
			...new Set([
				...supporting.filter((id) => writers.includes(id)),
				...origins,
			]),
		]
	if (gone.has(String(current.sourceAgent?.runId)))
		unset.push("sourceAgent.runId")
	if (item.context.some((id) => gone.has(id))) unset.push("context")
	if (item.rationale.some((id) => gone.has(id)))
		unset.push("provenance.rationale")
	return updateOf(set, unset)
}

/**
 * A touched fact or procedure loses every revision and audit row, and a
 * deleted one its audit rows. What quotes a forgotten fact exactly stops.
 */
export async function scrubSurvivors(
	ctx: ForgetContext,
	forgotten: Forgotten,
	deleted: Identified[],
	touched: Touched[],
	quarantineIds: string[],
): Promise<Unverified[]> {
	const { db, prefix, partition, session } = ctx
	const { agentId, scope, scopeRef } = partition
	const { eventIds, values } = forgotten
	const gone = new Set(eventIds)
	const [facts, procedures] = derivedKinds(db, prefix)
	const purged = touched.filter((item) => item.cites.some((id) => gone.has(id)))

	const staying: Array<{
		item: Touched
		collection: Collection
		current: Document
	}> = []
	for (const item of purged) {
		const kind = item.kind === "fact" ? facts : procedures
		const current = await kind.current.findOne(item.identity, { session })
		const history = await kind.revisions
			.find(item.identity, { session })
			.toArray()
		for (const row of history)
			if (typeof row.value === "string" && row.value !== current?.value)
				values.add(row.value)
		await kind.revisions.deleteMany(item.identity, { session })
		if (current) staying.push({ item, collection: kind.current, current })
	}
	for (const { item, collection, current } of staying) {
		const update = withoutForgotten(current, item, forgotten)
		if (update)
			await collection.updateOne({ _id: current._id }, update, { session })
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
	const named = [...deleted, ...purged.map((item) => identified(item.identity))]
	const unverified: Unverified[] = []
	if (named.length > 0) {
		const rows = await audit
			.find(
				{
					agentId,
					collectionName: { $in: ["structured_mem", "procedures"] },
					documentId: { $in: named.flatMap((i) => [i.key, handle(i)]) },
				},
				{ session },
			)
			.toArray()
		for (const row of rows) {
			const owned = named.some(
				(item) =>
					item.collectionName === row.collectionName &&
					(row.documentId === handle(item) ||
						AUDIT_SIDES.some((side) =>
							Object.entries(item.identity).every(
								([field, value]) => row[side]?.[field] === value,
							),
						)),
			)
			if (owned) {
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
			.toArray()) {
			const theirs = AUDIT_SIDES.some(
				(side) => row[side]?.scope && !inPartition(partition, row[side]),
			)
			if (!theirs) await audit.deleteOne({ _id: row._id }, { session })
		}

	if (forgotten.facts.length === 0 && values.size === 0) return unverified
	const quoting = (on: string): Document[] => [
		{ [`${on}invalidatedBy.byValue`]: { $in: [...values] } },
		{
			[`${on}invalidatedBy.byKey`]: {
				$in: forgotten.facts.map((fact) => fact.key),
			},
		},
		{ [`${on}provenance.derivedFrom`]: { $in: [...values] } },
	]
	for (const collection of [facts.current, facts.revisions]) {
		const rows = await collection
			.find({ ...partition, $or: quoting("") }, { session })
			.toArray()
		for (const row of rows) {
			const { set, unset } = quotedFields(row, forgotten)
			const update = updateOf(set, unset)
			if (update)
				await collection.updateOne({ _id: row._id }, update, { session })
		}
	}
	const audited = await audit
		.find(
			{
				agentId,
				collectionName: "structured_mem",
				$or: AUDIT_SIDES.flatMap((side) => quoting(`${side}.`)),
			},
			{ session },
		)
		.toArray()
	for (const row of audited) {
		const set: Document = {}
		const unset: string[] = []
		for (const side of AUDIT_SIDES) {
			if (row[side]?.scope !== scope || row[side]?.scopeRef !== scopeRef)
				continue
			const quoted = quotedFields(row[side], forgotten)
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
			.find({ ...partition, sourceEventIds: { $in: eventIds } }, { session })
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
			...(await collection.find(touching, { session }).toArray()),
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
			{ session },
		)
		.toArray()
	for (const row of rows) {
		const holds = AUDIT_SIDES.some((side) => {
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
