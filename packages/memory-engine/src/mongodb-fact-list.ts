import type { Db } from "mongodb"
import type { UnconfirmedFact } from "./mongodb-derived-memory.js"
import type { Partition } from "./mongodb-memory-ids.js"
import { eventsCollection, structuredMemCollection } from "./mongodb-schema.js"
import { structuredLifecycleItemFromDoc } from "./mongodb-structured-memory.js"
import {
	buildCurrentValidityClause,
	buildEventLifecycleClause,
	buildUnexpiredClause,
	mergeQueryClauses,
} from "./mongodb-temporal.js"
import type { MemoryUnconfirmedFact } from "./types.js"

const NEWEST_MESSAGES = 1000

type Page = {
	db: Db
	prefix: string
	partition: Partition
	limit: number
	offset: number
}

export async function listFacts({
	db,
	prefix,
	partition,
	limit,
	offset,
}: Page) {
	const docs = await structuredMemCollection(db, prefix)
		.find(
			mergeQueryClauses(
				{ ...partition, state: "active" },
				buildCurrentValidityClause(),
				buildUnexpiredClause(),
			),
		)
		.sort({ updatedAt: -1, _id: -1 })
		.skip(offset)
		.limit(limit)
		.toArray()
	return docs.map(structuredLifecycleItemFromDoc)
}

/** Facts read in one message only, each as an entry a structured write takes. */
export async function listUnconfirmedFacts({
	db,
	prefix,
	partition,
	limit,
	offset,
}: Page): Promise<MemoryUnconfirmedFact[]> {
	const messages = await eventsCollection(db, prefix)
		.find(
			mergeQueryClauses(
				{ ...partition, unconfirmedFacts: { $exists: true } },
				buildEventLifecycleClause(),
			),
			{ projection: { _id: 0, eventId: 1, unconfirmedFacts: 1 } },
		)
		// _id orders messages of one instant, so pages and the limit are stable.
		.sort({ timestamp: -1, _id: -1 })
		.limit(NEWEST_MESSAGES)
		.toArray()
	const found = new Map<
		string,
		UnconfirmedFact & { sourceEventIds: string[] }
	>()
	for (const { eventId, unconfirmedFacts } of messages)
		for (const fact of unconfirmedFacts as UnconfirmedFact[]) {
			const same = found.get(fact.key)
			if (same) same.sourceEventIds.push(String(eventId))
			else found.set(fact.key, { ...fact, sourceEventIds: [String(eventId)] })
		}
	// A stored row settles the key: confirmed, corrected or rejected.
	const settled = await structuredMemCollection(db, prefix)
		.find(
			{ ...partition, type: "fact", key: { $in: [...found.keys()] } },
			{ projection: { _id: 0, key: 1 } },
		)
		.toArray()
	for (const { key } of settled) found.delete(String(key))
	const now = new Date()
	return [...found.values()]
		.filter((fact) => !fact.validTo || fact.validTo > now)
		.slice(offset, offset + limit)
		.map((fact) => ({ ...partition, type: "fact" as const, ...fact }))
}
