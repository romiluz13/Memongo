import { randomUUID } from "node:crypto"
import type { ClientSession, Db } from "mongodb"
import {
	deleteDerivedText,
	type Forgotten,
	identified,
	scrubGraph,
	scrubSurvivors,
	type Unverified,
} from "./mongodb-forget-copies.js"
import {
	derivedKinds,
	type ForgetEntry,
	type Touched,
} from "./mongodb-forget-plan.js"
import { hashIdempotencyKey } from "./mongodb-forgotten-keys.js"
import { invalidateQueryCache } from "./mongodb-query-cache-invalidation.js"
import { recordMutation } from "./mongodb-mutations.js"
import type { Partition } from "./mongodb-memory-ids.js"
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

async function deleteMessages(ctx: ForgetContext, eventIds: string[]) {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	if (eventIds.length === 0) return
	await eventsCollection(db, prefix).deleteMany(
		{ ...partition, eventId: { $in: eventIds } },
		{ session },
	)
	// Only benchmark ingest writes chunks that name their sources in metadata,
	// with no path or one under `session_chunks/`. Each branch uses the path index.
	const sourced = { agentId, "metadata.sourceEventIds": { $in: eventIds } }
	await chunksCollection(db, prefix).deleteMany(
		{
			$or: [
				{ agentId, path: { $in: eventIds.map((id) => `events/${id}`) } },
				{ ...sourced, path: null },
				{
					...sourced,
					path: { $gte: "session_chunks/", $lt: "session_chunks0" },
				},
			],
		},
		{ session },
	)
	await memoryJobsCollection(db, prefix).deleteMany(
		{ agentId, jobId: { $in: eventIds.map((id) => `extraction-${id}`) } },
		{ session },
	)
}

/** The quarantine rows and episodes chosen, or copies of a chosen message. */
async function deleteCopies(ctx: ForgetContext, selected: ForgetEntry[]) {
	const { db, prefix, partition, session } = ctx
	const { agentId } = partition
	const ids = (kind: "quarantine" | "episode") =>
		selected.flatMap(({ target }) =>
			target.kind === "quarantine" && kind === "quarantine"
				? [target.quarantineId]
				: target.kind === "episode" && kind === "episode"
					? [target.episodeId]
					: [],
		)
	const quarantineIds = ids("quarantine")
	const episodeIds = ids("episode")
	if (quarantineIds.length > 0)
		await memoryQuarantineCollection(db, prefix).deleteMany(
			{ agentId, quarantineId: { $in: quarantineIds } },
			{ session },
		)
	if (episodeIds.length > 0)
		await episodesCollection(db, prefix).deleteMany(
			{ agentId, episodeId: { $in: episodeIds } },
			{ session },
		)
	return quarantineIds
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

/** What the deleted rows said, read before they go. */
async function forgottenText(
	ctx: ForgetContext,
	selected: ForgetEntry[],
): Promise<Forgotten> {
	const { db, prefix, session } = ctx
	const [kind] = derivedKinds(db, prefix)
	const values = new Set<string>()
	const facts: Forgotten["facts"] = []
	for (const { target, doc } of selected) {
		if (target.kind !== "fact") continue
		const revisions = await kind.revisions
			.find(kind.identity(doc), { session })
			.toArray()
		for (const row of [doc, ...revisions])
			if (typeof row.value === "string") values.add(row.value)
		facts.push({ type: target.type, key: target.key })
	}
	return {
		eventIds: selected.flatMap(({ target }) =>
			target.kind === "message" ? [target.eventId] : [],
		),
		values,
		facts,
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
	touched: Touched[],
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
	const quarantineIds = await deleteCopies(ctx, selected)
	await deleteDerived(ctx, selected)
	const forgotten = selected.map((entry) => entry.id)
	const unverified = await scrubSurvivors(
		ctx,
		text,
		selected.flatMap(({ kind, doc }) =>
			kind === "fact" || kind === "procedure" ? [identified(doc)] : [],
		),
		touched,
		quarantineIds,
	)
	await scrubGraph(ctx, text.eventIds)
	await deleteDerivedText(ctx, text.eventIds, forgotten)
	if (accessHistoryDeletable) await deleteAccessHistory(ctx, selected)
	else if (selected.length > 0)
		unverified.push({
			collection: "access_events",
			reason: "a time-series sink cannot be deleted from inside a transaction",
		})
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
				idempotencyKeyHashes: keyHashes,
			},
			actorRole: "user",
			severity: "warning",
		},
	})
	return { forgotten, unverified }
}
