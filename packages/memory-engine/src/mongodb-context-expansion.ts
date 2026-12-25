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
	compareTurns,
	type EventBatchPlace,
	readNearest,
} from "./mongodb-turn-order.js"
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

type SessionTurn = {
	result: MemorySearchResult
	sessionId: string
	timestamp: Date
}

/** The results that are events of a session, so they have neighbors. */
function sessionTurns(results: MemorySearchResult[]): SessionTurn[] {
	return results.flatMap((result) =>
		result.path.startsWith("events/") && result.sessionId && result.timestamp
			? [{ result, sessionId: result.sessionId, timestamp: result.timestamp }]
			: [],
	)
}

/**
 * The stored time, place and insertion order of each result that is an event,
 * keyed by path: a search result carries none of the last two. One read, by
 * the unique event id.
 */
async function readTurnRows(
	collection: Collection,
	namespace: Document,
	results: MemorySearchResult[],
): Promise<Map<string, Document>> {
	const eventIds = results.flatMap((result) =>
		result.path.startsWith("events/")
			? [result.path.slice("events/".length)]
			: [],
	)
	if (eventIds.length === 0) return new Map()
	const rows: Document[] = await collection
		.find({ ...namespace, eventId: { $in: eventIds } })
		.project({ eventId: 1, timestamp: 1, batch: 1 })
		.toArray()
	return new Map(rows.map((row) => [`events/${row.eventId}`, row]))
}

/**
 * Up to `windowSize` turns on one side of each hit, nearest first. A lookup
 * that fails is empty and reported, one row per distinct stage and reason.
 */
async function readNeighbours(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	lookups: Array<{ hit: SessionTurn; direction: 1 | -1 }>
	windowSize: number
	operation: string
}): Promise<{ found: Document[][]; failures: SectionFailure[] }> {
	const { agentId, scope, scopeRef, lookups, windowSize } = params
	if (lookups.length === 0) return { found: [], failures: [] }
	const lifecycle = buildEventLifecycleClause()
	const collection = eventsCollection(params.db, params.prefix)
	// Awaited by every lookup, so a failed read is reported once with theirs.
	const rows = readTurnRows(
		collection,
		{ agentId, scope, scopeRef },
		lookups.map(({ hit }) => hit.result),
	)

	const fetchSide = async (
		{ result, sessionId, timestamp }: SessionTurn,
		direction: 1 | -1,
	): Promise<Document[]> => {
		const past = direction === 1 ? "$gt" : "$lt"
		const namespace = { agentId, scope, scopeRef, sessionId }
		// RET-10: neighbor candidates are events — apply the same lifecycle
		// guard the events search lanes apply so an expired, invalidated, or
		// not-yet-valid turn cannot re-enter context as an expanded neighbor.
		const key = (await rows).get(result.path)
		// A hit whose row is gone has no place among same-time turns: take only
		// strictly earlier or later ones.
		const sameTime: Document[] = key
			? await collection
					.find({
						...namespace,
						timestamp,
						_id: { [past]: key._id },
						...lifecycle,
					})
					.sort({ _id: direction })
					.limit(windowSize)
					.toArray()
			: []
		const beyond = await readNearest(
			collection,
			{ ...namespace, timestamp: { [past]: timestamp }, ...lifecycle },
			direction,
			windowSize,
		)
		return [...sameTime, ...beyond].slice(0, windowSize)
	}

	return runLookups(
		lookups,
		({ hit, direction }) => fetchSide(hit, direction),
		[] as Document[],
		params.operation,
	)
}

/**
 * Lookups run under the concurrency cap. One that fails finds `missing` and is
 * reported, one row per distinct stage and reason.
 */
async function runLookups<Lookup, Found>(
	lookups: Lookup[],
	run: (lookup: Lookup) => Promise<Found>,
	missing: Found,
	operation: string,
): Promise<{ found: Found[]; failures: SectionFailure[] }> {
	const collector = new SectionFailureCollector({ log, operation })
	const found: Found[] = lookups.map(() => missing)
	let nextLookup = 0
	const workers = Array.from(
		{ length: Math.min(CONTEXT_EXPANSION_MAX_CONCURRENCY, lookups.length) },
		async () => {
			while (nextLookup < lookups.length) {
				const index = nextLookup++
				try {
					found[index] = await run(lookups[index])
				} catch (err) {
					collector.fail("context-expansion", "lane", err, {
						lane: "raw-window",
					})
				}
			}
		},
	)
	await Promise.all(workers)

	const seen = new Set<string>()
	return {
		found,
		failures: collector.failures.filter((row) => {
			const key = `${row.stage}:${row.outcome}:${row.reason}`
			if (seen.has(key)) return false
			seen.add(key)
			return true
		}),
	}
}

function neighbourResult(event: Document, score: number): MemorySearchResult {
	const eventPath = `events/${event.eventId}`
	return {
		path: eventPath,
		filePath: eventPath,
		startLine: 0,
		endLine: 0,
		score,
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
	}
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
	const hits = sessionTurns(results)
	if (hits.length === 0) {
		return { results, failures: [] }
	}

	// Hits in first-appearance session order, so the output is deterministic
	// regardless of fetch completion order.
	const sessionOrder = [...new Set(hits.map((hit) => hit.sessionId))]
	const lookups = sessionOrder
		.flatMap((sessionId) => hits.filter((hit) => hit.sessionId === sessionId))
		.flatMap((hit) =>
			([-1, 1] as const).map((direction) => ({ hit, direction })),
		)
	const { found, failures } = await readNeighbours({
		db,
		prefix,
		agentId,
		scope,
		scopeRef,
		lookups,
		windowSize,
		operation: "expandSearchContext",
	})

	const existingPaths = new Set(results.map((r) => r.path))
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
			neighbors.push(neighbourResult(event, hit.result.score * 0.95))
		}
	}

	if (neighbors.length === 0) {
		return { results, failures }
	}

	// Combine and cap at maxResults (drop lowest-scored tail)
	const combined = [...results, ...neighbors]
	combined.sort((a, b) => b.score - a.score)
	return {
		results: combined.slice(0, maxResults),
		failures,
	}
}

/** How far from a hit the other half of its exchange is looked for. */
const ROUND_LOOKUP_TURNS = 8

/** Every turn of one session stored at one time, hidden ones too. */
type TurnsAt = (sessionId: string, timestamp: Date) => Promise<Document[]>

/**
 * One read for each session and time, however many hits share it: no events
 * index covers the batch place, so each query at a time reads all of it.
 */
function turnsAtReader(collection: Collection, namespace: Document): TurnsAt {
	const reads = new Map<string, Promise<Document[]>>()
	return (sessionId, timestamp) => {
		const key = `${timestamp.getTime()} ${sessionId}`
		let read = reads.get(key)
		if (!read) {
			read = collection
				.find({ ...namespace, sessionId, timestamp })
				.project({ eventId: 1, role: 1, timestamp: 1, batch: 1 })
				.toArray()
			reads.set(key, read)
		}
		return read
	}
}

/**
 * The turns of a walk up to the first sign that one is missing from a batch: a
 * place that does not follow the one before it, a batch left backwards before
 * its first turn, or one entered forwards after it.
 */
function upToGap(
	walk: Document[],
	from: EventBatchPlace | undefined,
	direction: 1 | -1,
): Document[] {
	// A batch may be sent newest first, so a neighbor's place may be either side.
	const gap = walk.findIndex((turn, index) => {
		const before: EventBatchPlace | undefined = index
			? walk[index - 1].batch
			: from
		if (before && turn.batch?.id === before.id)
			return Math.abs(turn.batch.at - before.at) !== 1
		const open = direction === -1 ? before : turn.batch
		return (open?.at ?? 0) > 0
	})
	return gap < 0 ? walk : walk.slice(0, gap)
}

/**
 * The other turn of a hit's exchange, or nothing when that is not certain. A
 * reply answers the nearest user turn before it. A hidden turn still counts,
 * a turn gone from a batch ends the walk, and a user turn that shares a time
 * without sharing a batch leaves the reply alone, so no reply moves to another
 * question.
 */
async function readPartner(
	collection: Collection,
	namespace: Document,
	{ result, sessionId, timestamp }: SessionTurn,
	batch: EventBatchPlace | undefined,
	turnsAt: TurnsAt,
): Promise<Document | undefined> {
	const eventId = result.path.slice("events/".length)
	const seeksReply = result.role === "user"
	const direction = seeksReply ? 1 : -1
	const past = seeksReply ? "$gt" : "$lt"
	// No lifecycle filter: a hidden question must end the walk, not be skipped.
	// Among turns of the hit's time only its own batch has a known side.
	const together = await turnsAt(sessionId, timestamp)
	const sameBatch = batch
		? together
				.filter(
					(turn) =>
						turn.batch?.id === batch.id &&
						(turn.batch.at - batch.at) * direction > 0,
				)
				.sort((a, b) => (a.batch.at - b.batch.at) * direction)
		: []
	const beyond = await readNearest(
		collection,
		{ ...namespace, timestamp: { [past]: timestamp } },
		direction,
		ROUND_LOOKUP_TURNS,
		{ eventId: 1, role: 1, timestamp: 1, batch: 1 },
	)

	const near = upToGap(
		[...sameBatch, ...beyond].slice(0, ROUND_LOOKUP_TURNS),
		batch,
		direction,
	)
	const userAt = near.findIndex((turn) => turn.role === "user")
	// A reply comes before the next question; a question is that user turn.
	let candidates = userAt < 0 ? near : near.slice(0, userAt)
	if (!seeksReply) candidates = userAt < 0 ? [] : [near[userAt]]
	if (candidates.length === 0) return undefined

	const visible: Document[] = await collection
		.find({
			...namespace,
			eventId: { $in: candidates.map((turn) => turn.eventId) },
			...buildEventLifecycleClause(),
		})
		.toArray()
	const byId = new Map(visible.map((event) => [event.eventId, event]))
	const partner = candidates.map((turn) => byId.get(turn.eventId)).find(Boolean)
	if (!partner) return undefined

	// One batch at one time is the caller's own sequence: nothing else can sit
	// between two of its turns.
	const sharedTime = partner.timestamp.getTime() === timestamp.getTime()
	if (batch && partner.batch?.id === batch.id && sharedTime) return partner

	// A user turn at either time whose place against that turn is not known.
	const unordered = (turns: Document[], own: EventBatchPlace | undefined) =>
		turns.some(
			(turn) =>
				turn.role === "user" &&
				turn.eventId !== eventId &&
				turn.eventId !== partner.eventId &&
				!(own && turn.batch?.id === own.id),
		)
	const atPartner = sharedTime
		? together
		: await turnsAt(sessionId, partner.timestamp)
	return unordered(together, batch) || unordered(atPartner, partner.batch)
		? undefined
		: partner
}

/**
 * The other turn of each conversation hit's exchange, keyed by the hit's path:
 * the reply that follows a user turn, or the user turn an assistant one answers.
 * A partner that is a hit itself is returned as that hit.
 */
export async function findRoundPartners(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	results: MemorySearchResult[]
}): Promise<{
	partners: Map<string, MemorySearchResult>
	/** The paths of the hits and partners, in conversation order. */
	order: string[]
	failures: SectionFailure[]
}> {
	const { agentId, scope, scopeRef } = params
	const hits = sessionTurns(params.results).filter(
		({ result }) => result.role === "user" || result.role === "assistant",
	)
	if (!params.results.some((result) => result.path.startsWith("events/")))
		return { partners: new Map(), order: [], failures: [] }
	const collection = eventsCollection(params.db, params.prefix)
	const keys = await runLookups(
		[params.results],
		(results) =>
			readTurnRows(collection, { agentId, scope, scopeRef }, results),
		new Map<string, Document>(),
		"findRoundPartners",
	)
	const rows = keys.found[0]
	const turnsAt = turnsAtReader(collection, { agentId, scope, scopeRef })
	const { found, failures } = await runLookups(
		hits,
		(hit) =>
			readPartner(
				collection,
				{ agentId, scope, scopeRef, sessionId: hit.sessionId },
				hit,
				rows.get(hit.result.path)?.batch,
				turnsAt,
			),
		undefined,
		"findRoundPartners",
	)

	const hitsByPath = new Map(params.results.map((r) => [r.path, r]))
	const partners = new Map<string, MemorySearchResult>()
	for (const [index, { result }] of hits.entries()) {
		const event = found[index]
		const counterpart = result.role === "user" ? "assistant" : "user"
		if (event?.role !== counterpart) continue
		rows.set(`events/${event.eventId}`, event)
		partners.set(
			result.path,
			hitsByPath.get(`events/${event.eventId}`) ??
				neighbourResult(event, result.score),
		)
	}
	const order = [...rows]
		.sort(([, a], [, b]) => compareTurns(a, b))
		.map(([path]) => path)
	return { partners, order, failures: [...keys.failures, ...failures] }
}
