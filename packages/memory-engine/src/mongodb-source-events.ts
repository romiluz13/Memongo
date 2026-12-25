import type { ClientSession, Collection, Db, Document } from "mongodb"
import { eventsCollection } from "./mongodb-schema.js"
import { buildEventLifecycleClause } from "./mongodb-temporal.js"

/**
 * What a late writer may still derive from: it read its source messages before
 * its transaction, and forget or retract may have committed in between.
 * `live` also drops retracted, expired and not-yet-valid messages.
 */
export async function readSourceEvents(params: {
	db: Db
	prefix: string
	agentId: string
	eventIds: string[]
	session: ClientSession
	live?: boolean
}): Promise<Map<string, Document>> {
	const rows = await eventsCollection(params.db, params.prefix)
		.find(
			{
				agentId: params.agentId,
				eventId: { $in: params.eventIds },
				...(params.live ? buildEventLifecycleClause() : {}),
			},
			{
				projection: { eventId: 1, invalidAt: 1 },
				session: params.session,
			},
		)
		.toArray()
	return new Map(rows.map((row) => [String(row.eventId), row]))
}

/** False once one of the facts an inference quotes is gone or retracted. */
export async function factsStillPresent(params: {
	facts: Collection
	ids: Document["_id"][]
	session: ClientSession
}): Promise<boolean> {
	const rows = await params.facts
		.find(
			{ _id: { $in: params.ids }, state: { $ne: "invalidated" } },
			{ projection: { _id: 1 }, session: params.session },
		)
		.toArray()
	return rows.length === params.ids.length
}

export const factKey = (fact: Document) =>
	JSON.stringify([fact.scope, fact.scopeRef, fact.type, fact.key])

/** The `factKey` of every fact these identities still name. */
export async function readFactKeys(params: {
	facts: Collection
	identities: Document[]
	session: ClientSession
}): Promise<Set<string>> {
	if (params.identities.length === 0) return new Set()
	const rows = await params.facts
		.find({ $or: params.identities }, { session: params.session })
		.toArray()
	return new Set(rows.map(factKey))
}
