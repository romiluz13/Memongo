import type { MemoryScope } from "@memongo/lib"
import type { Collection, Db, Document } from "mongodb"
import {
	kbChunksCollection,
	proceduresCollection,
	structuredMemCollection,
} from "./mongodb-schema.js"
import type { SearchLane } from "./search-outcomes.js"

/**
 * Whether a lane's collection holds nothing for the identity this search is
 * confined to, so the lane needs no search and no query embedding. Conversation
 * lanes are never checked. Lanes that share a collection share one read. A
 * failed read rejects, and is then the failure of the lane that asked.
 */
export function emptyLaneCheck(identity: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	sharedScopeRef?: string
}): (lane: SearchLane) => Promise<boolean> {
	const { db, prefix, agentId, scope, scopeRef, sharedScopeRef } = identity
	const once = (collection: () => Collection, filter: Document) => {
		let empty: Promise<boolean> | undefined
		return () => {
			empty ??= (async () => {
				const row = await collection().findOne(filter, {
					projection: { _id: 1 },
				})
				return row === null
			})()
			return empty
		}
	}
	const owned = { agentId, scope, scopeRef }
	const facts = once(() => structuredMemCollection(db, prefix), owned)
	const procedures = once(() => proceduresCollection(db, prefix), owned)
	const documents = once(() => kbChunksCollection(db, prefix), {
		scopeRef: sharedScopeRef ? { $in: [scopeRef, sharedScopeRef] } : scopeRef,
	})

	return async (lane) => {
		switch (lane) {
			case "structured":
			case "active-critical":
				return facts()
			case "procedural":
			case "backstop:procedural-exact":
				return procedures()
			case "kb":
				return documents()
			default:
				return false
		}
	}
}
