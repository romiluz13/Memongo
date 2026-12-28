/**
 * Score helpers for the MongoDB backend: the similarity scale every search
 * result is ordered on, RRF rank scoring, and the places the ordered list keeps
 * for conversation turns.
 *
 * A collection's text and vector inputs are fused by the server
 * (`$rankFusion` / `$scoreFusion`); this module merges no result lists.
 * `rrfScore` rescales `$rankFusion` output and merges decomposed sub-queries.
 *
 * @module memory:mongodb:hybrid
 */

import type { Collection, Document } from "mongodb"
import { resolveUserSearchMaxTimeMs } from "./mongodb-search-budget.js"
import { isScoringHeuristicAblated } from "./mongodb-search-executor.js"
import { searchResultIdentityKey } from "./mongodb-search-ranking.js"
import type { MemorySearchResult } from "./types.js"

// ---------------------------------------------------------------------------
// The shared scale: raw vector similarity, plus for turns and documents a text
// match that closes at most a share of the distance to 1
// ---------------------------------------------------------------------------

// Small enough that a weak double hit stays below a clearly stronger
// semantic-only hit.
const TEXT_BONUS_SHARE = 0.25
// The word score that earns half of the bonus, counted in unique words: what one
// word earns when a single message of the collection has it. Words most messages
// share ("what", "is", "my") add up to less, a name or a code to more.
const TEXT_BONUS_MIDPOINT_WORDS = 3
// What an item with no vector score counts as: orthogonal to the query, which
// Atlas scores 0.5 — not 0, or minScore would drop a text match that a deeper
// vector pool pushed out, or that is not embedded yet.
export const UNKNOWN_VECTOR_SCORE = 0.5

// How deep the two inputs are read. An item past the end of either list loses its
// similarity or its word match, so the depth must not follow the number of
// results asked for, or one item scores differently in a short and a long answer.
// A caller's lower numCandidates still shortens the list by meaning.
// The word list is the longer: common words match most turns.
export const SCORED_BY_MEANING = 500
export const SCORED_BY_WORDS = 2000

/**
 * The word score that earns half of the bonus in this collection. BM25 grows with
 * the collection: a unique word scores 0.7 among 6 messages and 4 among 12,000,
 * so a fixed value would ignore an exact name in a small one.
 */
export async function textBonusMidpoint(
	collection: Pick<Collection, "estimatedDocumentCount">,
): Promise<number> {
	const count = Math.max(
		1,
		await collection.estimatedDocumentCount({
			maxTimeMS: resolveUserSearchMaxTimeMs(),
		}),
	)
	// Lucene's BM25 for a word in one message of average length (k1 1.2).
	const uniqueWord = Math.log(1 + (count - 0.5) / 1.5) / 2.2
	return TEXT_BONUS_MIDPOINT_WORDS * uniqueWord
}

/** `$scoreFusion` expression over one vector input and one text input. */
export function similarityWithTextBonusExpression(
	vectorInput: string,
	textInput: string,
	midpoint: number,
): Document {
	const vector = {
		$cond: [
			{ $gt: [`$$${vectorInput}`, 0] },
			`$$${vectorInput}`,
			UNKNOWN_VECTOR_SCORE,
		],
	}
	const text = `$$${textInput}`
	return {
		$add: [
			vector,
			{
				$multiply: [
					TEXT_BONUS_SHARE,
					{ $subtract: [1, vector] },
					{ $divide: [text, { $add: [text, midpoint] }] },
				],
			},
		],
	}
}

/** The same scale for a hit that only a text search found. */
export function textOnlyScore(textScore: number, midpoint: number): number {
	return (
		UNKNOWN_VECTOR_SCORE +
		TEXT_BONUS_SHARE *
			(1 - UNKNOWN_VECTOR_SCORE) *
			(textScore / (textScore + midpoint))
	)
}

// ---------------------------------------------------------------------------
// Reciprocal Rank Fusion (RRF) scoring
// ---------------------------------------------------------------------------

/** Default RRF constant. Standard value from the original RRF paper. */
const DEFAULT_RRF_K = 60

/**
 * Compute the RRF score for a result at a given rank.
 *
 * Formula: `1 / (k + rank)` where k defaults to 60.
 *
 * Properties:
 * - Top-ranked result (rank=1) scores 1/61 ~ 0.0164
 * - Scores decrease smoothly with rank
 * - Results appearing in multiple lists get their RRF scores summed
 * - k=60 dampens the influence of high-ranked results, producing more uniform fusion
 */
export function rrfScore(rank: number, k: number = DEFAULT_RRF_K): number {
	return 1 / (k + rank)
}

// ---------------------------------------------------------------------------
// Turns keep their places
// ---------------------------------------------------------------------------

const TOP_RESULTS = 10
const MAX_TOP_NON_TURNS = 3

export function isConversationTurn(result: MemorySearchResult): boolean {
	// Graph relations and episode summaries carry source "conversation" but
	// are not turns.
	return (
		result.source === "conversation" &&
		!result.path.startsWith("relation:") &&
		!result.path.startsWith("episode:")
	)
}

/**
 * At most 3 of the top 10 are not conversation turns. The rest are deferred,
 * not dropped: they follow in the order they came, so places no turn can take
 * are still filled and a list of one kind keeps its order.
 */
export function limitNonTurns(
	results: MemorySearchResult[],
): MemorySearchResult[] {
	const top: MemorySearchResult[] = []
	const deferred: MemorySearchResult[] = []
	let nonTurns = 0
	for (const result of results) {
		const turn = isConversationTurn(result)
		if (top.length < TOP_RESULTS && (turn || nonTurns < MAX_TOP_NON_TURNS)) {
			top.push(result)
			if (!turn) nonTurns++
		} else {
			deferred.push(result)
		}
	}
	return [...top, ...deferred]
}

// ---------------------------------------------------------------------------
// Near-copies of a long turn
// ---------------------------------------------------------------------------

const NEAR_COPY_OVERLAP = 0.7
// Short messages repeat each other's words without saying the same thing.
const NEAR_COPY_MIN_WORDS = 100
// Measured: reading 150 found almost nothing that 80 did not.
const NEAR_COPY_MIN_READ = 80

/** Shared words as a share of the words of both sets together. */
export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	let intersection = 0
	for (const word of a) {
		if (b.has(word)) {
			intersection++
		}
	}
	const union = a.size + b.size - intersection
	return union === 0 ? 0 : intersection / union
}

function isNearCopy(words: Set<string>, kept: Set<string>): boolean {
	// The overlap is at most the smaller set over the larger one.
	const smaller = Math.min(words.size, kept.size)
	const larger = Math.max(words.size, kept.size)
	return (
		smaller >= NEAR_COPY_OVERLAP * larger &&
		jaccardSimilarity(words, kept) >= NEAR_COPY_OVERLAP
	)
}

/** How many hits to read so that turns are left to replace near-copies. */
export function nearCopyReadLimit(places: number): number {
	return isScoringHeuristicAblated("near-copies")
		? places
		: Math.max(NEAR_COPY_MIN_READ, places)
}

/**
 * Replaces each long turn in the served list that is a near-copy of a turn kept
 * above it with the best spare turn that is not one. Kept turns stay in their
 * order, new turns follow them, and near-copies fill the turn places left over.
 * Results of other kinds keep their places, and no score changes.
 *
 * Runs last, on the list `keepRequestedPlaces` returned: a near-copy moved
 * earlier could take a requested place back from a distinct result. So the first
 * served hit of each requested lane stays, near-copy or not.
 */
export function replaceNearCopies(params: {
	served: MemorySearchResult[]
	/** Where new turns come from, best first; served ones are skipped. */
	candidates: MemorySearchResult[]
	lanes: RequestedLanes
}): MemorySearchResult[] {
	const { served } = params
	if (isScoringHeuristicAblated("near-copies")) return served
	const requested = new Set(firstHitByLane(served, params.lanes).values())
	const keptWords: Set<string>[] = []
	const keepIfDistinct = (turn: MemorySearchResult): boolean => {
		// Recent events carry their whole text in the snippet.
		const text = turn.text ?? turn.snippet
		const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu))
		if (
			!requested.has(turn) &&
			words.size >= NEAR_COPY_MIN_WORDS &&
			keptWords.some((other) => isNearCopy(words, other))
		) {
			return false
		}
		keptWords.push(words)
		return true
	}
	const kept: MemorySearchResult[] = []
	const nearCopies: MemorySearchResult[] = []
	for (const turn of served.filter(isConversationTurn)) {
		;(keepIfDistinct(turn) ? kept : nearCopies).push(turn)
	}
	if (nearCopies.length === 0) return served
	const seen = new Set(served.map(searchResultIdentityKey))
	const added: MemorySearchResult[] = []
	for (const turn of params.candidates.filter(isConversationTurn)) {
		if (added.length === nearCopies.length) break
		const key = searchResultIdentityKey(turn)
		if (seen.has(key)) continue
		seen.add(key)
		if (keepIfDistinct(turn)) added.push(turn)
	}
	const turns = [...kept, ...added, ...nearCopies].values()
	return served.map((result) =>
		isConversationTurn(result) ? (turns.next().value ?? result) : result,
	)
}

/**
 * What a search served before near-copies were replaced, and every hit a new
 * turn can come from, served ones included. Keyed by the results array of one
 * search: the executor filters and reorders results, so it must replace
 * near-copies itself, after that. A copy of that array has no entry, so the
 * executor then finds new turns only among the results it was given.
 */
export const beforeNearCopiesByResults = new WeakMap<
	MemorySearchResult[],
	{ served: MemorySearchResult[]; candidates: MemorySearchResult[] }
>()

const MAX_REQUESTED_PLACES = 3

/** The requested lanes that returned a hit, by hit identity. */
export type RequestedLanes = Map<string, Set<string>>

/**
 * Keyed by the results array of one search, so the executor can read it and no
 * marker reaches a caller on a result.
 */
export const requestedLanesByResults = new WeakMap<
	MemorySearchResult[],
	RequestedLanes
>()

function firstHitByLane(
	served: MemorySearchResult[],
	lanes: RequestedLanes,
): Map<string, MemorySearchResult> {
	const first = new Map<string, MemorySearchResult>()
	for (const result of served) {
		for (const lane of lanes.get(searchResultIdentityKey(result)) ?? []) {
			if (!first.has(lane)) first.set(lane, result)
		}
	}
	return first
}

/**
 * Gives each requested lane with no hit in the served list a place for its best
 * hit, lane by lane, then second and third hits while places are left. Those
 * hits stand outside the cap on non-turns, and a limit of 1 gives up nothing.
 */
export function keepRequestedPlaces(params: {
	served: MemorySearchResult[]
	ranked: MemorySearchResult[]
	lanes: RequestedLanes
	maxResults: number
}): MemorySearchResult[] {
	const places = Math.min(
		MAX_REQUESTED_PLACES,
		Math.max(1, Math.floor(params.maxResults / 3)),
		params.maxResults - 1,
	)
	// The first served hit of each lane, which the cut must not remove.
	const first = firstHitByLane(params.served, params.lanes)
	const waiting = new Map<string, MemorySearchResult[]>()
	for (const result of params.ranked) {
		for (const lane of params.lanes.get(searchResultIdentityKey(result)) ??
			[]) {
			if (first.has(lane)) continue
			const hits = waiting.get(lane)
			if (hits) hits.push(result)
			else waiting.set(lane, [result])
		}
	}
	const taken = new Set<MemorySearchResult>()
	for (let turn = 0; turn < places; turn++) {
		for (const hits of waiting.values()) {
			const hit = hits[turn]
			if (hit && taken.size < places) taken.add(hit)
		}
	}
	if (taken.size === 0) return params.served
	const room = params.maxResults - taken.size
	// The first served hit always stays, ahead of any lane's only hit.
	const kept = new Set(
		// One turn can be the first hit of two lanes, and takes one place.
		[...new Set([...params.served.slice(0, 1), ...first.values()])].slice(
			0,
			room,
		),
	)
	for (const result of params.served) {
		if (kept.size >= room) break
		kept.add(result)
	}
	return [...params.served.filter((result) => kept.has(result)), ...taken]
}
