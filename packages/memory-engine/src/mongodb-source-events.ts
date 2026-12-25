import type { ClientSession, Db, Document } from "mongodb"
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
