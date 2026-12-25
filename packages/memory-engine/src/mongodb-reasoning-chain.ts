/**
 * Reasoning Chain Traversal — trace any derived fact back through its
 * reasoning chain using `$graphLookup` for multi-hop traversal.
 *
 * structured_mem records can reference other structured_mem records via
 * `sourceEventIds`. `$graphLookup` traverses these links recursively up to
 * `maxDepth` hops, building a full premise tree. Leaf events (which do NOT
 * have sourceEventIds) are fetched in a second `$lookup` pass.
 *
 * Also supports reverse traversal: find all conclusions that depend on a
 * given fact (downstream dependents).
 *
 * @module mongodb-reasoning-chain
 */

import type { Db, Document } from "mongodb"
import type { ChainTraceCollectionValue, MemoryScope } from "@memongo/lib"
import { isChainTraceCollectionValue } from "@memongo/lib"
import { requireTenantIdentity } from "./mongodb-tenant-identity.js"
import {
	buildEventLifecycleClause,
	buildUnexpiredClause,
} from "./mongodb-temporal.js"
import type {
	ReasoningChain,
	ReasoningChainNode,
	ReasoningChainOptions,
} from "./types.js"

export type { ReasoningChain, ReasoningChainNode, ReasoningChainOptions }

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Known source collections that carry `sourceEventIds`.
 * Maps collection short name to its primary id field.
 *
 * Keyed by the canonical contract type (CHAIN_TRACE_COLLECTION_VALUES in
 * @memongo/lib, WS-08 / C-015) so the engine traversal allowlist and the
 * API/tools route validation can never drift apart: the compiler fails if
 * a collection is added to one without the other. The route layer rejects
 * names outside this set with 400 instead of letting the engine fabricate
 * an empty chainComplete result.
 */
const COLLECTION_ID_FIELDS: Record<ChainTraceCollectionValue, string> = {
	structured_mem: "key",
	entities: "entityId",
	relations: "fromEntityId",
	procedures: "procedureId",
	entity_links: "linkId",
}

const DEFAULT_MAX_DEPTH = 3

/**
 * M2 T10 (G2-51): a collection outside the traversal allowlist is a caller
 * error, not an empty chain. Direct engine callers get this typed error; the
 * API route rejects the same names with a 400 before the engine is reached.
 */
export class ReasoningChainCollectionError extends Error {
	readonly code = "CHAIN_TRACE_COLLECTION_INVALID"

	constructor(readonly collection: string) {
		super(`collection is not traversable: ${collection}`)
		this.name = "ReasoningChainCollectionError"
	}
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Trace a reasoning chain from a derived fact back through its premises
 * using `$graphLookup` for multi-hop traversal.
 *
 * The chain includes:
 * - Structured memory premises (intermediate facts linked via sourceEventIds)
 *   with `hopDistance` indicating depth from the starting fact
 * - Leaf events (original conversation events) fetched via $lookup
 * - Gap nodes for unresolved sourceEventIds
 *
 * Nodes are ordered by depth ascending then timestamp ascending.
 */
export async function traceReasoningChain(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	factId: string
	collection: string
	options?: ReasoningChainOptions
}): Promise<ReasoningChain> {
	const { db, prefix, factId, collection, options } = params
	const tenant = requireTenantIdentity("traceReasoningChain", params)
	const { agentId } = tenant
	const maxDepth = Math.max(0, options?.maxDepth ?? DEFAULT_MAX_DEPTH)
	// One validity clock for the whole trace: the fact, its premises and every
	// leaf event are judged at the same instant.
	const asOf = new Date()

	const emptyResult: ReasoningChain = {
		factId,
		collection,
		nodes: [],
		chainComplete: true,
		maxDepthReached: false,
		agentId,
	}

	// Validate collection name against the canonical traversal allowlist.
	// The API route layer rejects names outside the allowlist with 400
	// (WS-08 / C-015); direct callers get the same rejection as a typed error.
	if (!isChainTraceCollectionValue(collection)) {
		throw new ReasoningChainCollectionError(collection)
	}
	const idField = COLLECTION_ID_FIELDS[collection]

	const fullCollectionName = `${prefix}${collection}`
	const col = db.collection(fullCollectionName)

	// Phase 1: $graphLookup to find all structured_mem premises recursively.
	// Traverses sourceEventIds -> key links within the same collection.
	// $graphLookup follows: startWith "$sourceEventIds", connect sourceEventIds -> key.
	const pipeline: Document[] = [
		// P4.4.1 (B1): hide TTL-expired docs from the trace (starting fact and
		// traversed premises) until the sweep removes them. Semantics-neutral
		// for collections without expiresAt via the $exists:false branch.
		{
			$match: {
				[idField]: factId,
				...tenant,
				...buildUnexpiredClause({ asOf }),
			},
		},
		{
			$graphLookup: {
				from: fullCollectionName,
				startWith: "$sourceEventIds",
				connectFromField: "sourceEventIds",
				connectToField: idField,
				as: "premises",
				maxDepth,
				depthField: "hopDistance",
				restrictSearchWithMatch: {
					...tenant,
					...buildUnexpiredClause({ asOf }),
				},
			},
		},
	]

	const results = await col.aggregate(pipeline).toArray()

	if (results.length === 0) {
		return emptyResult
	}

	const factDoc = results[0]
	const premises: Document[] = factDoc.premises ?? []
	const sourceEventIds: string[] = factDoc.sourceEventIds ?? []

	// Collect all event IDs referenced across the fact and all premises
	const allEventIds = new Set<string>()
	for (const sid of sourceEventIds) {
		allEventIds.add(sid)
	}
	for (const premise of premises) {
		const premiseSourceIds = premise.sourceEventIds as string[] | undefined
		if (premiseSourceIds) {
			for (const sid of premiseSourceIds) {
				allEventIds.add(sid)
			}
		}
	}

	// Remove IDs that resolved to structured_mem premises (not events)
	const premiseIds = new Set(
		premises.map((p: Document) => p[idField] as string),
	)
	const leafEventIds = [...allEventIds].filter((id) => !premiseIds.has(id))

	// Phase 2: Fetch leaf events via $lookup. A leaf is evidence only while its
	// event is retained, already valid and not retracted at the trace clock
	// (the store's full event lifecycle, as every other events read applies);
	// a leaf outside it becomes a gap, never a body.
	const eventsCol = db.collection(`${prefix}events`)
	const eventDocs =
		leafEventIds.length > 0
			? await eventsCol
					.find({
						eventId: { $in: leafEventIds },
						...tenant,
						...buildEventLifecycleClause({ asOf }),
					})
					.sort({ timestamp: 1, _id: 1 })
					.toArray()
			: []

	const resolvedEventIds = new Set(
		eventDocs.map((e: Document) => e.eventId as string),
	)

	// Build nodes
	const nodes: ReasoningChainNode[] = []

	// Event nodes (leaf level, depth 0)
	for (const evt of eventDocs) {
		nodes.push({
			type: "event",
			id: evt.eventId as string,
			collection: "events",
			body: evt.body as string | undefined,
			role: evt.role as string | undefined,
			timestamp: evt.timestamp instanceof Date ? evt.timestamp : undefined,
			depth: 0,
		})
	}

	// Gap nodes for unresolved leaf event IDs
	let chainComplete = true
	for (const sid of leafEventIds) {
		if (!resolvedEventIds.has(sid)) {
			chainComplete = false
			nodes.push({
				type: "gap",
				id: sid,
				collection: "events",
				depth: 0,
				reason: "deleted",
			})
		}
	}

	// Premise nodes (intermediate structured_mem facts at various depths)
	for (const premise of premises) {
		const hopDistance =
			typeof premise.hopDistance === "number" ? premise.hopDistance : 1
		nodes.push({
			type: "fact",
			id: premise[idField] as string,
			collection,
			body: premise.value as string | undefined,
			timestamp:
				premise.updatedAt instanceof Date ? premise.updatedAt : undefined,
			depth: hopDistance,
		})
	}

	// The starting fact itself is the last node at max depth + 1
	nodes.push({
		type: "fact",
		id: factId,
		collection,
		body: factDoc.value as string | undefined,
		timestamp:
			factDoc.updatedAt instanceof Date ? factDoc.updatedAt : undefined,
		depth:
			premises.length > 0
				? Math.max(
						...premises.map((p: Document) => (p.hopDistance as number) ?? 0),
					) + 1
				: sourceEventIds.length > 0
					? 1
					: 0,
	})

	// Sort by depth ascending, then timestamp ascending
	nodes.sort((a, b) => {
		if (a.depth !== b.depth) return a.depth - b.depth
		const aTs = a.timestamp?.getTime() ?? 0
		const bTs = b.timestamp?.getTime() ?? 0
		return aTs - bTs
	})

	// If no sourceEventIds at all, the chain is self-contained
	if (sourceEventIds.length === 0 && premises.length === 0) {
		chainComplete = true
	}

	return {
		factId,
		collection,
		nodes,
		chainComplete,
		maxDepthReached: premises.some(
			(p: Document) => (p.hopDistance as number) >= maxDepth,
		),
		agentId,
	}
}
