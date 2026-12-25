import type { MemoryScope } from "@memongo/lib"
import type { ClientSession, Db } from "mongodb"
import {
	type MemoryId,
	type Partition,
	parseMemoryIds,
	resolvePartition,
	UnsupportedMemoryIdError,
} from "./mongodb-memory-ids.js"
import { invalidateProcedureByHandle } from "./mongodb-procedures.js"
import { invalidateQueryCache } from "./mongodb-query-cache-invalidation.js"
import { chunksCollection, eventsCollection } from "./mongodb-schema.js"
import { invalidateStructuredMemoryByHandle } from "./mongodb-structured-memory.js"
import { type AdmissionToken, withFencedWrite } from "./mongodb-write-fence.js"

export type RetractReceipt = { retracted: string[]; missing: string[] }

function handleBase(partition: Partition, parts: string[]) {
	return {
		...partition,
		id: parts.map((part) => encodeURIComponent(part)).join(":"),
		revision: 0,
		state: "active" as const,
	}
}

async function retractOne(params: {
	db: Db
	prefix: string
	partition: Partition
	target: MemoryId
	session: ClientSession
}): Promise<boolean> {
	const { db, prefix, partition, target, session } = params
	const { agentId, scope, scopeRef } = partition
	const invalidatedBy = { reason: "retracted" }
	const shared = {
		db,
		prefix,
		session,
		invalidatedBy,
		actorRole: "user" as const,
		transactionalSideEffects: "inline" as const,
	}
	switch (target.kind) {
		case "message": {
			const events = eventsCollection(db, prefix)
			const filter = { ...partition, eventId: target.eventId }
			const event = await events.findOne(filter, { session })
			if (!event) return false
			const now = new Date()
			const invalidAt =
				event.invalidAt instanceof Date && event.invalidAt <= now
					? event.invalidAt
					: now
			await events.updateOne(filter, { $set: { invalidAt } }, { session })
			await chunksCollection(db, prefix).updateOne(
				{ agentId, path: target.id },
				{ $set: { invalidAt, updatedAt: now } },
				{ session },
			)
			return true
		}
		case "fact": {
			const { type, key } = target
			return Boolean(
				await invalidateStructuredMemoryByHandle({
					...shared,
					handle: {
						...handleBase(partition, [
							"structured",
							agentId,
							scope,
							scopeRef,
							type,
							key,
						]),
						family: "structured",
						structured: { type, key },
					},
				}),
			)
		}
		case "procedure":
			return Boolean(
				await invalidateProcedureByHandle({
					...shared,
					handle: {
						...handleBase(partition, [
							"procedure",
							agentId,
							scope,
							scopeRef,
							target.procedureId,
						]),
						family: "procedure",
						procedure: { procedureId: target.procedureId },
					},
				}),
			)
		default:
			throw new UnsupportedMemoryIdError(target.id)
	}
}

/**
 * The ids are no longer true: they stop being read, and their history stays.
 */
export async function retractMemories(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef?: string
	ids: string[]
	admission: AdmissionToken
}): Promise<RetractReceipt> {
	const { db, prefix } = params
	const partition = resolvePartition(params)
	const { parsed, foreign } = parseMemoryIds(params.ids, partition)
	return withFencedWrite({
		db,
		prefix,
		token: params.admission,
		fn: async (session) => {
			const retracted: string[] = []
			const missing = [...foreign]
			for (const target of parsed) {
				const found = await retractOne({
					db,
					prefix,
					partition,
					target,
					session,
				})
				;(found ? retracted : missing).push(target.id)
			}
			await invalidateQueryCache({
				db,
				prefix,
				...partition,
				session,
				throwOnError: true,
			})
			return { retracted, missing }
		},
	})
}
