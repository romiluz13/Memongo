import { createHash, randomUUID } from "node:crypto"
import type { ClientSession, Db, Document } from "mongodb"
import {
	citedEventIds,
	derivedKinds,
	type ForgetEntry,
	strings,
} from "./mongodb-forget-plan.js"
import { recordMutation } from "./mongodb-mutations.js"
import {
	episodeEntryId,
	type Partition,
	quarantineEntryId,
} from "./mongodb-memory-ids.js"
import {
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
		{ agentId, path: { $in: eventIds.map((id) => `events/${id}`) } },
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

export async function deleteForgotten(
	ctx: ForgetContext,
	selected: ForgetEntry[],
): Promise<string[]> {
	const { db, prefix, partition, session } = ctx
	const eventIds = selected.flatMap((entry) =>
		entry.kind === "message" ? [String(entry.doc.eventId)] : [],
	)
	await deleteMessages(ctx, eventIds)
	const copies = await deleteCopiesOf(ctx, eventIds, selected)
	await deleteDerived(ctx, selected)
	await dropSourceIds(ctx, eventIds)

	const forgotten = [
		...new Set([...selected.map((entry) => entry.id), ...copies]),
	]
	if (forgotten.length === 0) return forgotten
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
			agentId: partition.agentId,
			oldValue: null,
			newValue: {
				scope: partition.scope,
				scopeRef: partition.scopeRef,
				counts,
				ids: forgotten.map(sha256),
			},
			actorRole: "user",
			severity: "warning",
		},
	})
	return forgotten
}
