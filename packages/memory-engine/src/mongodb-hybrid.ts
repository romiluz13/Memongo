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

import type { Document } from "mongodb"
import { searchResultIdentityKey } from "./mongodb-search-ranking.js"
import type { MemorySearchResult } from "./types.js"

// ---------------------------------------------------------------------------
// The shared scale: raw vector similarity, plus for turns and documents a text
// match that closes at most a share of the distance to 1
// ---------------------------------------------------------------------------

// Small enough that a weak double hit stays below a clearly stronger
// semantic-only hit.
const TEXT_BONUS_SHARE = 0.25
// The BM25 score that earns half of the bonus.
const TEXT_BONUS_MIDPOINT = 2
// What an item with no vector score counts as: orthogonal to the query, which
// Atlas scores 0.5 — not 0, or minScore would drop a text match that a deeper
// vector pool pushed out, or that is not embedded yet.
export const UNKNOWN_VECTOR_SCORE = 0.5

/** `$scoreFusion` expression over one vector input and one text input. */
export function similarityWithTextBonusExpression(
	vectorInput: string,
	textInput: string,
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
					{ $divide: [text, { $add: [text, TEXT_BONUS_MIDPOINT] }] },
				],
			},
		],
	}
}

/** The same scale for a hit that only a text search found. */
export function textOnlyScore(textScore: number): number {
	return (
		UNKNOWN_VECTOR_SCORE +
		TEXT_BONUS_SHARE *
			(1 - UNKNOWN_VECTOR_SCORE) *
			(textScore / (textScore + TEXT_BONUS_MIDPOINT))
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

function isConversationTurn(result: MemorySearchResult): boolean {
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
 * not dropped: they follow in score order, so places no turn can take are
 * still filled and a list of one kind keeps its order.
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

const MAX_REQUESTED_PLACES = 3

/**
 * Marks a hit of a lane the request asked for. A symbol, so the mark follows
 * the hit to the executor's cut and never reaches a response.
 */
export const REQUESTED_HIT = Symbol("requestedHit")

export type RankedHit = MemorySearchResult & { [REQUESTED_HIT]?: true }

/**
 * The first `maxResults` of a ranked list, with up to 3 of those places (a
 * third of a small list, at least one) held for the best hits of the lanes the
 * request asked for. A hit the cut would lose is returned at the end.
 */
export function keepRequestedPlaces(params: {
	served: MemorySearchResult[]
	ranked: MemorySearchResult[]
	isRequested: (result: MemorySearchResult) => boolean
	maxResults: number
}): MemorySearchResult[] {
	const places = Math.min(
		MAX_REQUESTED_PLACES,
		Math.max(1, Math.floor(params.maxResults / 3)),
	)
	const servedKeys = new Set(params.served.map(searchResultIdentityKey))
	const owed = params.ranked
		.filter(params.isRequested)
		.slice(0, places)
		.filter((result) => !servedKeys.has(searchResultIdentityKey(result)))
	if (owed.length === 0) return params.served
	// The owed hits go through the cap first, so they count against it and the
	// cut cannot drop them.
	const chosen = limitNonTurns([...owed, ...params.served])
		.slice(0, params.maxResults)
		.filter((result) => !owed.includes(result))
	return [...limitNonTurns(chosen), ...owed]
}
