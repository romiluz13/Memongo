/**
 * The turn selector of the temporal-coverage lane: one `$search` over the
 * user turns of the given sessions, terms as an optional `should`, returning a
 * bounded, deterministic pick per session in session-list order, each
 * session's earliest turn (its opener) always kept.
 *
 * The namespace (agentId, scope, scopeRef) is mandatory on every query sent,
 * in the Search filter and in the post-stage revalidation.
 */

import type { Db, Document } from "mongodb"
import type { MemoryScope } from "@memongo/lib"
import { EVENT_RESULT_PROJECTION } from "./mongodb-event-rank-fusion.js"
import { eventsCollection } from "./mongodb-schema.js"
import {
	buildSearchFilterEquals,
	mapEventSearchDocToResult,
} from "./mongodb-search-ranking.js"
import { scoreTemporalCoverageSessionEvent } from "./mongodb-search-temporal.js"
import {
	freshnessRevalidationStages,
	runSearchAggregateWithRetry,
} from "./mongodb-search.js"
import { buildEventLifecycleClause } from "./mongodb-temporal.js"
import {
	SearchLaneError,
	type SearchTierOutcomeSink,
	toTypedSearchError,
} from "./search-outcomes.js"
import type { MemorySearchResult } from "./types.js"

export type SessionNamespace = {
	agentId: string
	scope: MemoryScope
	scopeRef: string
}

/**
 * The Search `compound.filter` clauses and the matching post-stage filter
 * for turns of these sessions in this namespace. A blank namespace field is
 * refused, never dropped from the filter.
 */
export function sessionScopedEventFilters(params: {
	namespace: SessionNamespace
	sessionIds: string[]
	role?: "user"
	asOf?: Date
}): { searchFilters: Document[]; canonicalFilter: Document } {
	const { agentId, scope, scopeRef } = params.namespace
	if (![agentId, scope, scopeRef].every((value) => value?.trim())) {
		throw new SearchLaneError({ stage: "filter", reason: "query-error" })
	}
	const searchFilters = [
		buildSearchFilterEquals("agentId", agentId),
		buildSearchFilterEquals("scope", scope),
		buildSearchFilterEquals("scopeRef", scopeRef),
		buildSearchFilterEquals("sessionId", params.sessionIds),
		...(params.role ? [buildSearchFilterEquals("role", params.role)] : []),
		...(params.asOf
			? [{ range: { path: "timestamp", lte: params.asOf } }]
			: []),
	].filter((value): value is Document => Boolean(value))
	const canonicalFilter: Document = {
		agentId,
		scope,
		scopeRef,
		sessionId: { $in: params.sessionIds },
		...(params.role ? { role: params.role } : {}),
		...(params.asOf ? { timestamp: { $lte: params.asOf } } : {}),
	}
	return { searchFilters, canonicalFilter }
}

function groupBySession(
	sessionIds: string[],
	docs: Document[],
): Map<string, Document[]> {
	const bySession = new Map<string, Document[]>()
	for (const doc of docs) {
		const sessionId: unknown = doc.sessionId
		if (typeof sessionId !== "string" || !sessionIds.includes(sessionId)) {
			continue
		}
		const bucket = bySession.get(sessionId)
		if (bucket) {
			bucket.push(doc)
		} else {
			bySession.set(sessionId, [doc])
		}
	}
	return bySession
}

function timeOf(value: unknown): number {
	return value instanceof Date ? value.getTime() : 0
}

export async function selectSessionScopedTurns(params: {
	db: Db
	prefix: string
	namespace: SessionNamespace
	sessionIds: string[]
	perSession: number
	terms: string[]
	/** The question clock: turns after it are out of reach. */
	questionDate: Date
	/** Lower bound of the Search candidate limit. */
	candidateLimit: number
	onTierOutcome?: SearchTierOutcomeSink
}): Promise<MemorySearchResult[]> {
	const sessionIds = [...new Set(params.sessionIds)].filter(Boolean)
	if (sessionIds.length === 0) {
		params.onTierOutcome?.({
			stage: "plan",
			outcome: "not-applicable",
			reason: "no-candidates",
		})
		return []
	}
	const { questionDate } = params
	// M2 (G1-28): the hit sessions' user turns are selected through $search
	// with the session ids in compound.filter. The lane's terms are an
	// optional `should`, so a session opener without a term match stays a
	// candidate while term-bearing turns rank first under the bound. The
	// indexed copy can lag an owner/scope/session mutation, a retraction or
	// an expiry, so the hydrated document is re-checked post-stage.
	const { searchFilters, canonicalFilter } = sessionScopedEventFilters({
		namespace: params.namespace,
		sessionIds,
		role: "user",
		asOf: questionDate,
	})
	const pipeline: Document[] = [
		{
			$search: {
				index: `${params.prefix}events_text`,
				compound: {
					filter: searchFilters,
					should: [{ text: { query: params.terms, path: "body" } }],
				},
			},
		},
		...freshnessRevalidationStages(canonicalFilter),
		{ $match: buildEventLifecycleClause({ asOf: questionDate }) },
		{ $limit: Math.max(params.candidateLimit, sessionIds.length * 6) },
		{ $project: EVENT_RESULT_PROJECTION },
	]
	let searched: Document[]
	try {
		searched = await runSearchAggregateWithRetry(
			eventsCollection(params.db, params.prefix),
			pipeline,
			{ stage: "atlas-search" },
		)
	} catch (err) {
		throw toTypedSearchError(err, "atlas-search")
	}
	params.onTierOutcome?.({
		stage: "atlas-search",
		outcome: searched.length > 0 ? "ok" : "ok-empty",
		...(searched.length > 0 ? {} : { reason: "zero-hits" as const }),
		resultCount: searched.length,
	})
	// The per-session pick below reads each session's turns in time order,
	// whatever order Search returned them in.
	const docs = searched.toSorted((left, right) => {
		const byTime = timeOf(left.timestamp) - timeOf(right.timestamp)
		return byTime !== 0
			? byTime
			: String(left.eventId).localeCompare(String(right.eventId))
	})
	const bySession = groupBySession(sessionIds, docs)
	const score = (doc: Document) =>
		scoreTemporalCoverageSessionEvent(
			typeof doc.body === "string" ? doc.body : "",
			params.terms,
			doc.timestamp instanceof Date ? doc.timestamp : undefined,
			questionDate,
		)

	const selected: MemorySearchResult[] = []
	for (const sessionId of sessionIds) {
		const sessionDocs = bySession.get(sessionId) ?? []
		if (sessionDocs.length === 0) continue
		const scored = sessionDocs
			.map((doc, index) => ({ doc, index, score: score(doc) }))
			.toSorted((left, right) => {
				const scoreDelta = right.score - left.score
				return Math.abs(scoreDelta) > 0.000001
					? scoreDelta
					: left.index - right.index
			})
		const picked = new Map<Document, number>()
		picked.set(sessionDocs[0], score(sessionDocs[0]))
		for (const entry of scored) {
			picked.set(entry.doc, entry.score)
			if (picked.size >= params.perSession) break
		}
		for (const [doc, docScore] of picked) {
			const result = mapEventSearchDocToResult(
				{ ...doc, score: docScore },
				"turn-text",
			)
			if (result) selected.push(result)
		}
	}
	return selected
}
