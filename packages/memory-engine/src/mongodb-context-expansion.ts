import type { Collection, Db, Document } from "mongodb"
import { type MemoryScope, createSubsystemLogger } from "@memongo/lib"
import { derivationFromRole } from "./memory-derivation.js"
import { renderEventChunkText } from "./mongodb-events.js"
import { eventsCollection } from "./mongodb-schema.js"
import {
	buildEventLifecycleClause,
	mergeQueryClauses,
} from "./mongodb-temporal.js"
import {
	SectionFailureCollector,
	type SectionFailure,
} from "./section-failures.js"
import type { MemorySearchResult } from "./types.js"

const log = createSubsystemLogger("memory:mongodb:context-expansion")

/**
 * WS-16 (C-033): neighbor lookups run in parallel under this cap instead of a
 * sequential N+1 on the search hot path, while bounding events-collection load.
 */
export const CONTEXT_EXPANSION_MAX_CONCURRENCY = 8

// Code point order, which is how the server sorts strings.
function compareTurns(a: Document, b: Document): number {
	return (
		a.timestamp.getTime() - b.timestamp.getTime() ||
		Buffer.compare(Buffer.from(a.eventId), Buffer.from(b.eventId))
	)
}

/** The `take` turns matching `filter` nearest to the hit, nearest first. */
async function readNearest(
	collection: Collection,
	filter: Document,
	direction: 1 | -1,
	take: number,
): Promise<Document[]> {
	// No eventId in this sort: no events index covers it, so the server would
	// read the whole side of the session to sort it.
	let rows: Document[] = await collection
		.find(filter)
		.sort({ timestamp: direction })
		.limit(take + 1)
		.toArray()
	const edge: number | undefined = rows[take - 1]?.timestamp.getTime()
	if (edge !== undefined && rows[take]?.timestamp.getTime() === edge) {
		const tied = await collection
			.find({ ...filter, timestamp: new Date(edge) })
			.sort({ eventId: direction })
			.limit(take)
			.toArray()
		rows = [...rows.filter((row) => row.timestamp.getTime() !== edge), ...tied]
	}
	return rows.sort((a, b) => direction * compareTurns(a, b)).slice(0, take)
}

/**
 * Expand search results by fetching neighbor events (N-1, N+1 by timestamp,
 * then eventId) from the same session for event-based chunks.
 *
 * Only expands results that have a `sessionId` field and path matching `events/{eventId}`.
 * Results without sessionId are passed through unchanged.
 *
 * Context expansion behavior:
 * - Adds neighbors up to `maxResults`; if adding neighbors would exceed maxResults,
 *   drop the lowest-scored tail results to make room.
 * - Neighbors get a score of `parentScore * 0.95` (slightly below parent).
 * - Deduplicates by path against already-present results.
 *
 * Collection: Queries the EVENTS collection (not chunks) because:
 *   - Events have sessionId natively
 *   - The events timestamp indexes support bounded neighbor lookups
 *   - Neighbor text is rendered via renderEventChunkText() for consistency with chunk text
 *
 * Expansion is declared optional enrichment of an already-successful search:
 * a neighbor lookup that fails is skipped and reported as a typed
 * `context-expansion` failure row (one per distinct stage and reason), never
 * as a silent empty list.
 *
 * Performance: one index range query per hit and side, limited to the window,
 * whatever the session length. A second query runs only when turns sharing a
 * timestamp are cut by that limit.
 */
export async function expandSearchContext(params: {
	db: Db
	prefix: string
	agentId: string
	/**
	 * Tenant identity the neighbor lookup must stay inside. Required, because
	 * expansion re-queries the events collection directly — an unscoped lookup
	 * would pull neighbors from any scope that happens to share a sessionId.
	 */
	scope: MemoryScope
	scopeRef: string
	results: MemorySearchResult[]
	maxResults?: number
	windowSize?: number // neighbors per side (default: 1)
}): Promise<{ results: MemorySearchResult[]; failures: SectionFailure[] }> {
	const {
		db,
		prefix,
		agentId,
		scope,
		scopeRef,
		results,
		windowSize = 1,
	} = params
	const maxResults = params.maxResults ?? results.length + 10
	const collector = new SectionFailureCollector({
		log,
		operation: "expandSearchContext",
	})
	const distinctFailures = (): SectionFailure[] => {
		const seen = new Set<string>()
		return collector.failures.filter((row) => {
			const key = `${row.stage}:${row.outcome}:${row.reason}`
			if (seen.has(key)) return false
			seen.add(key)
			return true
		})
	}

	// Identify event-based chunks that can be expanded
	const expandable: Array<{
		result: MemorySearchResult
		sessionId: string
		timestamp: Date
	}> = []
	const existingPaths = new Set(results.map((r) => r.path))

	for (const r of results) {
		if (r.path.startsWith("events/") && r.sessionId && r.timestamp) {
			expandable.push({
				result: r,
				sessionId: r.sessionId,
				timestamp: r.timestamp,
			})
		}
	}

	if (expandable.length === 0) {
		return { results, failures: [] }
	}

	const collection = eventsCollection(db, prefix)
	const lifecycle = buildEventLifecycleClause()

	const fetchSide = async (
		{ result, sessionId, timestamp }: (typeof expandable)[number],
		direction: 1 | -1,
	): Promise<Document[]> => {
		const eventId = result.path.slice("events/".length)
		const [from, past] = direction === 1 ? ["$gte", "$gt"] : ["$lte", "$lt"]
		const namespace = { agentId, scope, scopeRef, sessionId }
		// RET-10: neighbor candidates are events — apply the same lifecycle
		// guard the events search lanes apply so an expired, invalidated, or
		// not-yet-valid turn cannot re-enter context as an expanded neighbor.
		const fromHit = await readNearest(
			collection,
			{
				...namespace,
				timestamp: { [from]: timestamp },
				...mergeQueryClauses(lifecycle, {
					$or: [
						{ timestamp: { [past]: timestamp } },
						{ eventId: { [from]: eventId } },
					],
				}),
			},
			direction,
			windowSize + 1,
		)
		if (fromHit[0]?.eventId === eventId) return fromHit.slice(1)
		if (
			!fromHit.some((row) => row.timestamp.getTime() === timestamp.getTime())
		) {
			return fromHit.slice(0, windowSize)
		}
		// The hit itself is not visible, so its place among same-time turns is
		// unknown: take only strictly earlier or later ones.
		return readNearest(
			collection,
			{ ...namespace, timestamp: { [past]: timestamp }, ...lifecycle },
			direction,
			windowSize,
		)
	}

	// Hits in first-appearance session order, so the output is deterministic
	// regardless of fetch completion order.
	const sessionOrder = [...new Set(expandable.map((hit) => hit.sessionId))]
	const hits = sessionOrder.flatMap((sessionId) =>
		expandable.filter((hit) => hit.sessionId === sessionId),
	)
	const lookups = hits.flatMap((hit) =>
		([-1, 1] as const).map((direction) => ({ hit, direction })),
	)
	const found: Document[][] = lookups.map(() => [])
	let nextLookup = 0
	const workers = Array.from(
		{ length: Math.min(CONTEXT_EXPANSION_MAX_CONCURRENCY, lookups.length) },
		async () => {
			while (nextLookup < lookups.length) {
				const index = nextLookup++
				const { hit, direction } = lookups[index]
				try {
					found[index] = await fetchSide(hit, direction)
				} catch (err) {
					collector.fail("context-expansion", "lane", err, {
						lane: "raw-window",
					})
				}
			}
		},
	)
	await Promise.all(workers)

	const neighbors: MemorySearchResult[] = []
	for (const [index, { direction, hit }] of lookups.entries()) {
		// Each side arrives nearest first; emit both in chronological order.
		const turns = direction === -1 ? found[index].reverse() : found[index]
		for (const event of turns) {
			const eventPath = `events/${event.eventId}`
			if (existingPaths.has(eventPath)) {
				continue // Already in results, skip
			}
			existingPaths.add(eventPath)

			neighbors.push({
				path: eventPath,
				filePath: eventPath,
				startLine: 0,
				endLine: 0,
				score: hit.result.score * 0.95,
				snippet: renderEventChunkText({
					role: event.role,
					body: event.body,
				}),
				source: "conversation",
				sourceType: "conversation",
				// RET-09: neighboring turns carry their authoring role —
				// expanded context should classify like the lane results.
				role: event.role,
				derivation: derivationFromRole(event.role),
				sessionId: event.sessionId,
				timestamp: event.timestamp,
			})
		}
	}

	if (neighbors.length === 0) {
		return { results, failures: distinctFailures() }
	}

	// Combine and cap at maxResults (drop lowest-scored tail)
	const combined = [...results, ...neighbors]
	combined.sort((a, b) => b.score - a.score)
	return {
		results: combined.slice(0, maxResults),
		failures: distinctFailures(),
	}
}
