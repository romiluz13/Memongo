import { createHash, randomUUID } from "node:crypto"
import type { ClientSession, Db, Document } from "mongodb"
import {
	deleteDerivedText,
	type Forgotten,
	scrubAudit,
	scrubGraph,
	scrubHistory,
	scrubReferences,
	type Unverified,
} from "./mongodb-forget-copies.js"
import {
	citedEventIds,
	derivedKinds,
	type ForgetEntry,
	strings,
} from "./mongodb-forget-plan.js"
import { hashIdempotencyKey } from "./mongodb-forgotten-keys.js"
import { invalidateQueryCache } from "./mongodb-query-cache-invalidation.js"
import { recordMutation } from "./mongodb-mutations.js"
import {
	episodeEntryId,
	type Partition,
	quarantineEntryId,
} from "./mongodb-memory-ids.js"
import {
	accessEventsCollection,
	chunksCollection,
	episodesCollection,
	eventsCollection,
	memoryJobsCollection,
	memoryQuarantineCollection,
} from "./mongodb-schema.js"

export type ForgetContext = {
	db: Db
	prefix: string
	partition: Partition
	session: ClientSession
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex")

async function deleteMessages(ctx: ForgetContext, eventIds: string[]) {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	if (eventIds.length === 0) return
	await eventsCollection(db, prefix).deleteMany(
		{ ...partition, eventId: { $in: eventIds } },
		{ session },
	)
	await chunksCollection(db, prefix).deleteMany(
		{
			agentId,
			$or: [
				{ path: { $in: eventIds.map((id) => `events/${id}`) } },
				{ "metadata.sourceEventIds": { $in: eventIds } },
			],
		},
		{ session },
	)
	await memoryJobsCollection(db, prefix).deleteMany(
		{
			agentId,
			$or: [
				{ jobId: { $in: eventIds.map((id) => `extraction-${id}`) } },
				{ "payload.eventId": { $in: eventIds } },
			],
		},
		{ session },
	)
}

/** Quarantine rows and episodes are copies of the messages they cite. */
async function deleteCopiesOf(
	ctx: ForgetContext,
	eventIds: string[],
	selected: ForgetEntry[],
): Promise<string[]> {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	const chosen = (kind: "quarantine" | "episode") =>
		selected.flatMap((entry) =>
			entry.kind === kind
				? [
						String(
							kind === "quarantine"
								? entry.doc.quarantineId
								: entry.doc.episodeId,
						),
					]
				: [],
		)
	const remove = async (
		collection: ReturnType<typeof episodesCollection>,
		idField: "quarantineId" | "episodeId",
		ids: string[],
	) => {
		const filter = {
			agentId,
			$or: [{ sourceEventIds: { $in: eventIds } }, { [idField]: { $in: ids } }],
		}
		const rows = await collection.find(filter, { session }).toArray()
		if (rows.length > 0) await collection.deleteMany(filter, { session })
		return rows.map((row) => String(row[idField]))
	}
	const quarantined = await remove(
		memoryQuarantineCollection(db, prefix),
		"quarantineId",
		chosen("quarantine"),
	)
	const summaries = await remove(
		episodesCollection(db, prefix),
		"episodeId",
		chosen("episode"),
	)
	return [
		...quarantined.map(quarantineEntryId),
		...summaries.map(episodeEntryId),
	]
}

/** Deletes the chosen facts and procedures, with their history. */
async function deleteDerived(ctx: ForgetContext, selected: ForgetEntry[]) {
	const { db, prefix, session } = ctx
	for (const kind of derivedKinds(db, prefix)) {
		for (const entry of selected.filter((row) => row.kind === kind.kind)) {
			const identity = kind.identity(entry.doc)
			await kind.current.deleteOne(identity, { session })
			await kind.revisions.deleteMany(identity, { session })
		}
	}
}

/** What stays stops pointing at the forgotten messages. */
async function dropSourceIds(ctx: ForgetContext, eventIds: string[]) {
	const { db, prefix, partition, session } = ctx
	if (eventIds.length === 0) return
	const gone = new Set(eventIds)
	const kept = (value: unknown) => strings(value).filter((id) => !gone.has(id))
	for (const kind of derivedKinds(db, prefix)) {
		for (const collection of [kind.current, kind.revisions]) {
			const rows = await collection
				.find(
					{
						agentId: partition.agentId,
						$or: [
							{ sourceEventIds: { $in: eventIds } },
							{ "provenance.supportingEventIds": { $in: eventIds } },
						],
					},
					{ session },
				)
				.toArray()
			for (const row of rows) {
				const set: Document = {}
				if (row.sourceEventIds) set.sourceEventIds = kept(row.sourceEventIds)
				if (row.provenance?.supportingEventIds)
					set["provenance.supportingEventIds"] = kept(
						row.provenance.supportingEventIds,
					)
				if (citedEventIds(row).length > 0)
					await collection.updateOne(
						{ _id: row._id },
						{ $set: set },
						{ session },
					)
			}
		}
	}
}

/** What the deleted rows said, read before they go. */
async function forgottenText(
	ctx: ForgetContext,
	selected: ForgetEntry[],
): Promise<Forgotten> {
	const { db, prefix, session } = ctx
	const [facts] = derivedKinds(db, prefix)
	const messages = selected.filter((entry) => entry.kind === "message")
	const values = new Set<string>()
	const factKeys = new Set<string>()
	for (const entry of selected.filter((row) => row.kind === "fact")) {
		const revisions = await facts.revisions
			.find(facts.identity(entry.doc), { session })
			.toArray()
		for (const row of [entry.doc, ...revisions])
			if (typeof row.value === "string") values.add(row.value)
		factKeys.add(String(entry.doc.key))
	}
	return {
		eventIds: messages.map((entry) => String(entry.doc.eventId)),
		bodies: messages.map((entry) => entry.text),
		values,
		factKeys,
	}
}

const ACCESS_COLLECTIONS = {
	message: "events",
	fact: "structured_mem",
	procedure: "procedures",
	episode: "episodes",
} as const

/** Access history names a fact by its key, which can be its text. */
async function deleteAccessHistory(
	ctx: ForgetContext,
	selected: ForgetEntry[],
) {
	const { db, prefix, partition, session } = ctx
	for (const { target, kind } of selected) {
		if (kind === "quarantine") continue
		const memoryId =
			target.kind === "message"
				? target.eventId
				: target.kind === "fact"
					? target.key
					: target.kind === "procedure"
						? target.procedureId
						: target.kind === "episode"
							? target.episodeId
							: undefined
		await accessEventsCollection(db, prefix).deleteMany(
			{
				"meta.agentId": partition.agentId,
				"meta.collection": ACCESS_COLLECTIONS[kind],
				memoryId,
				scope: { $in: [partition.scope, null] },
				scopeRef: { $in: [partition.scopeRef, null] },
				...(target.kind === "fact"
					? { type: { $in: [target.type, null] } }
					: {}),
			},
			{ session },
		)
	}
}

export async function deleteForgotten(
	ctx: ForgetContext,
	selected: ForgetEntry[],
	accessHistoryDeletable: boolean,
): Promise<{ forgotten: string[]; unverified: Unverified[] }> {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	const text = await forgottenText(ctx, selected)
	const keyHashes = selected.flatMap((entry) =>
		typeof entry.doc.idempotencyKey === "string"
			? [hashIdempotencyKey(agentId, entry.doc.idempotencyKey)]
			: [],
	)

	await deleteMessages(ctx, text.eventIds)
	const copies = await deleteCopiesOf(ctx, text.eventIds, selected)
	await deleteDerived(ctx, selected)
	await scrubHistory(ctx, text)
	await scrubReferences(ctx, text)
	const forgotten = [
		...new Set([...selected.map((entry) => entry.id), ...copies]),
	]
	const unverified = await scrubAudit(
		ctx,
		text,
		selected.flatMap<Parameters<typeof scrubAudit>[2][number]>(({ target }) => {
			const shared = { scope: partition.scope, scopeRef: partition.scopeRef }
			if (target.kind === "fact")
				return [
					{
						collectionName: "structured_mem",
						key: target.key,
						identity: { ...shared, type: target.type, key: target.key },
					},
				]
			if (target.kind === "procedure")
				return [
					{
						collectionName: "procedures",
						key: target.procedureId,
						identity: { ...shared, procedureId: target.procedureId },
					},
				]
			return []
		}),
		copies.flatMap((id) =>
			id.startsWith("quarantine:") ? [id.slice("quarantine:".length)] : [],
		),
	)
	await scrubGraph(ctx, text)
	await deleteDerivedText(ctx, text, forgotten)
	if (accessHistoryDeletable) await deleteAccessHistory(ctx, selected)
	else if (selected.length > 0)
		unverified.push({
			collection: "access_events",
			reason: "a time-series sink cannot be deleted from inside a transaction",
		})
	await dropSourceIds(ctx, text.eventIds)
	await invalidateQueryCache({
		db,
		prefix,
		...partition,
		session,
		throwOnError: true,
	})

	if (forgotten.length === 0) return { forgotten, unverified }
	const counts: Record<string, number> = {}
	for (const id of forgotten) {
		const kind = id.split(/[/:]/, 1)[0]
		counts[kind] = (counts[kind] ?? 0) + 1
	}
	await recordMutation({
		db,
		prefix,
		session,
		mutation: {
			collectionName: "forget",
			documentId: `forget:${randomUUID()}`,
			operation: "delete",
			agentId,
			oldValue: null,
			newValue: {
				scope: partition.scope,
				scopeRef: partition.scopeRef,
				counts,
				ids: forgotten.map(sha256),
				idempotencyKeyHashes: keyHashes,
			},
			actorRole: "user",
			severity: "warning",
		},
	})
	return { forgotten, unverified }
}
