/**
 * Search lane executors extracted from `mongodb-manager.ts` (P4.3):
 * conversation/event lane queries, graph query candidates, and raw-window
 * scoring used by searchV2.
 */

import type { Db, Document } from "mongodb"
import type { MemoryScope } from "@memongo/lib"
import type { ResolvedMongoDBConfig } from "./backend-config.js"
import type { Entity, RelationType } from "./mongodb-graph.js"
import type { MemorySearchExecutorTimeRange } from "./mongodb-search-executor.js"
import type { DetectedCapabilities } from "./mongodb-schema.js"
import { eventsCollection } from "./mongodb-schema.js"
import {
	type SearchBudgetReservation,
	searchWorkDenialReason,
	tryConsumeSearchWork,
} from "./mongodb-search-budget.js"
import type { MemorySearchResult } from "./types.js"
import {
	EVENT_RESULT_PROJECTION,
	runEventRankFusion,
} from "./mongodb-event-rank-fusion.js"
import { buildSearchFilterEquals } from "./mongodb-search-ranking.js"
import { isConversationEvidenceQuery } from "./mongodb-search-temporal.js"
import type { CanonicalEvent } from "./mongodb-events.js"
import {
	freshnessRevalidationStages,
	runSearchAggregateWithRetry,
} from "./mongodb-search.js"
import { buildEventLifecycleClause } from "./mongodb-temporal.js"
import {
	type SearchTierOutcomeSink,
	toTypedSearchError,
} from "./search-outcomes.js"

export async function searchConversationEvidenceEvents(params: {
	db: Db
	prefix: string
	query: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	maxResults: number
	numCandidates: number
	capabilities: DetectedCapabilities
	embeddingMode: ResolvedMongoDBConfig["embeddingMode"]
	queryEmbeddingModel: ResolvedMongoDBConfig["queryEmbeddingModel"]
	onTierOutcome?: SearchTierOutcomeSink
	budgetReservation?: SearchBudgetReservation
	/** RET-02: explicit caller-resolved occurrence-time bounds. */
	timeRange?: MemorySearchExecutorTimeRange
}): Promise<MemorySearchResult[]> {
	if (!isConversationEvidenceQuery(params.query)) {
		params.onTierOutcome?.({
			stage: "plan",
			outcome: "not-applicable",
			reason: "query-shape",
		})
		return []
	}
	const queryTime = new Date()
	// Post-stage, the full request filter AND the lifecycle window are
	// re-checked against the hydrated document: the Search-stage filters run
	// against the indexed copy, which can lag an owner/scope mutation, a
	// timestamp drift, a retraction, or an expiry.
	const lifecycleMatch: Document = {
		$and: [
			{
				$or: [
					{ validAt: { $exists: false } },
					{ validAt: { $lte: queryTime } },
				],
			},
			{
				$or: [{ invalidAt: null }, { invalidAt: { $gt: queryTime } }],
			},
			{
				$or: [
					{ expiresAt: { $exists: false } },
					{ expiresAt: { $gt: new Date() } },
				],
			},
		],
	}
	const vectorFilter: Document = {
		agentId: params.agentId,
		scope: params.scope,
		scopeRef: params.scopeRef,
	}
	// RET-02: an explicit caller range narrows the evidence window.
	const rangeEnd = params.timeRange?.end
	if (params.timeRange?.start && rangeEnd) {
		vectorFilter.timestamp = {
			$gte: params.timeRange.start,
			$lte: rangeEnd,
		}
	} else if (rangeEnd) {
		vectorFilter.timestamp = { $lte: rangeEnd }
	}

	const searchFilters = [
		buildSearchFilterEquals("agentId", params.agentId),
		buildSearchFilterEquals("scope", params.scope),
		buildSearchFilterEquals("scopeRef", params.scopeRef),
		params.timeRange?.start && rangeEnd
			? {
					range: {
						path: "timestamp",
						gte: params.timeRange.start,
						lte: rangeEnd,
					},
				}
			: rangeEnd
				? {
						range: {
							path: "timestamp",
							lte: rangeEnd,
						},
					}
				: null,
	].filter((value): value is Document => Boolean(value))

	const reservation = params.budgetReservation
	const fused = await runEventRankFusion({
		db: params.db,
		prefix: params.prefix,
		query: params.query,
		maxResults: params.maxResults,
		numCandidates: params.numCandidates,
		capabilities: params.capabilities,
		embeddingMode: params.embeddingMode,
		queryEmbeddingModel: params.queryEmbeddingModel,
		canonicalFilter: vectorFilter,
		textFilters: searchFilters,
		lifecycleMatch,
		consumeWork: (cost) =>
			reservation
				? reservation.tryConsumeWork(cost)
				: tryConsumeSearchWork(cost),
		denialReason: (cost) =>
			reservation ? "budget-reservation" : searchWorkDenialReason(cost),
		onTierOutcome: params.onTierOutcome,
	})
	return fused
		.map((result) => ({
			...result,
			sourceReliability: Math.max(result.sourceReliability ?? 0, 0.98),
			provenance: {
				...(result.provenance ?? {}),
				conversationEvidence: true,
			},
		}))
		.slice(0, params.maxResults)
}

// ---------------------------------------------------------------------------

const GRAPH_QUERY_STOPWORDS = new Set([
	"a",
	"about",
	"and",
	"for",
	"how",
	"in",
	"is",
	"of",
	"on",
	"or",
	"the",
	"to",
	"what",
	"who",
])

export function graphRelationPriority(type: RelationType): number {
	switch (type) {
		case "works_on":
		case "owns":
		case "depends_on":
		case "blocked_by":
		case "decided":
		case "reported_by":
			return 4
		case "related_to":
			return 3
		default:
			return 1
	}
}

function entityMatchScore(entity: Entity, query: string): number {
	const normalizedQuery = query.trim().toLowerCase()
	const normalizedName = entity.name.trim().toLowerCase()
	if (!normalizedQuery || !normalizedName) {
		return 0
	}
	if (normalizedQuery === normalizedName) {
		return 10
	}
	if (normalizedQuery.includes(normalizedName)) {
		return 8
	}
	if (normalizedName.includes(normalizedQuery)) {
		return 6
	}
	const aliasMatch = entity.aliases?.some((alias) => {
		const normalizedAlias = alias.trim().toLowerCase()
		return (
			normalizedAlias === normalizedQuery ||
			normalizedQuery.includes(normalizedAlias)
		)
	})
	if (aliasMatch) {
		return 7
	}
	return 1
}

export function pickBestEntityMatch(
	candidates: Entity[],
	query: string,
): Entity | null {
	if (candidates.length === 0) {
		return null
	}
	return (
		[...candidates].toSorted((a, b) => {
			const scoreDiff = entityMatchScore(b, query) - entityMatchScore(a, query)
			if (scoreDiff !== 0) {
				return scoreDiff
			}
			const recencyDiff =
				(b.updatedAt instanceof Date ? b.updatedAt.getTime() : 0) -
				(a.updatedAt instanceof Date ? a.updatedAt.getTime() : 0)
			if (recencyDiff !== 0) {
				return recencyDiff
			}
			return a.name.localeCompare(b.name)
		})[0] ?? null
	)
}

export function buildGraphQueryCandidates(query: string): string[] {
	const candidates = new Set<string>()
	const add = (value: string | undefined) => {
		const trimmed = value?.trim()
		if (
			trimmed &&
			trimmed.length >= 2 &&
			!GRAPH_QUERY_STOPWORDS.has(trimmed.toLowerCase())
		) {
			candidates.add(trimmed)
		}
	}

	for (const match of query.matchAll(/"([^"]+)"/g)) {
		add(match[1])
	}
	for (const match of query.matchAll(/[@#]([A-Za-z0-9_./-]+)/g)) {
		add(match[1])
	}
	for (const match of query.matchAll(
		/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\b/g,
	)) {
		add(match[0])
	}

	if (candidates.size < 2) {
		const words = query
			.split(/\s+/)
			.map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
			.filter(
				(word) =>
					word.length >= 3 && !GRAPH_QUERY_STOPWORDS.has(word.toLowerCase()),
			)
		for (const word of words.slice(0, 6)) {
			add(word)
		}
	}

	return Array.from(candidates).slice(0, 6)
}

export function isTrustedPlannerEntityCandidate(
	candidate: string,
	query: string,
): boolean {
	const trimmed = candidate.trim()
	if (!trimmed) {
		return false
	}
	if (/\s/.test(trimmed) || /[./_-]/.test(trimmed)) {
		return true
	}
	if (/^\p{Lu}/u.test(trimmed)) {
		return true
	}
	const lowerQuery = query.toLowerCase()
	const lowerCandidate = trimmed.toLowerCase()
	return (
		lowerQuery.includes(`"${lowerCandidate}"`) ||
		lowerQuery.includes(`@${lowerCandidate}`) ||
		lowerQuery.includes(`#${lowerCandidate}`)
	)
}

const RAW_WINDOW_QUERY_STOPWORDS = new Set([
	"what",
	"when",
	"where",
	"which",
	"who",
	"whom",
	"whose",
	"why",
	"how",
	"is",
	"are",
	"was",
	"were",
	"do",
	"does",
	"did",
	"the",
	"a",
	"an",
	"this",
	"that",
	"these",
	"those",
	"in",
	"on",
	"for",
	"with",
	"to",
	"from",
	"of",
	"my",
	"our",
	"your",
	"current",
	"exactly",
	"please",
	"thread",
])

export function extractRawWindowQueryTerms(query: string): string[] {
	return Array.from(
		new Set(
			query
				.toLowerCase()
				.split(/[^a-z0-9-]+/i)
				.map((part) => part.trim())
				.filter(
					(part) => part.length >= 3 && !RAW_WINDOW_QUERY_STOPWORDS.has(part),
				),
		),
	)
}

/**
 * M2 (G1-28): raw-window candidates come from one `$search` on events:
 * `text` on the body over the query's content terms, with the tenant
 * identity and the [start, end] window (`range` on the `date`-mapped
 * timestamp) in `compound.filter`. The caller's term scoring,
 * temporal-proximity boost and ordering stay composition over these
 * candidates. Search hits are candidates, not proof: identity, window and
 * lifecycle (validity at the reference clock, retention at wall-now) are
 * re-checked against the hydrated document before the bound. A query with
 * no content terms selects nothing; no chronological listing stands in.
 */
export async function searchRawWindowEvents(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	start: Date
	end: Date
	referenceDate: Date
	queryTerms: string[]
	limit: number
	onTierOutcome?: SearchTierOutcomeSink
}): Promise<CanonicalEvent[]> {
	if (params.queryTerms.length === 0) {
		params.onTierOutcome?.({
			stage: "atlas-search",
			outcome: "not-applicable",
			reason: "query-shape",
		})
		return []
	}
	const canonicalFilter: Document = {
		agentId: params.agentId,
		scope: params.scope,
		scopeRef: params.scopeRef,
		timestamp: { $gte: params.start, $lte: params.end },
	}
	const pipeline: Document[] = [
		{
			$search: {
				index: `${params.prefix}events_text`,
				compound: {
					filter: [
						{ equals: { path: "agentId", value: params.agentId } },
						{ equals: { path: "scope", value: params.scope } },
						{ equals: { path: "scopeRef", value: params.scopeRef } },
						{
							range: {
								path: "timestamp",
								gte: params.start,
								lte: params.end,
							},
						},
					],
					must: [{ text: { query: params.queryTerms, path: "body" } }],
				},
			},
		},
		...freshnessRevalidationStages(canonicalFilter),
		{ $match: buildEventLifecycleClause({ asOf: params.referenceDate }) },
		{ $limit: params.limit },
		{ $project: EVENT_RESULT_PROJECTION },
	]
	let docs: Document[]
	try {
		// One aggregation charged to the request ledger; maxTimeMS and the
		// typed warmup retry come from the shared runner.
		docs = await runSearchAggregateWithRetry(
			eventsCollection(params.db, params.prefix),
			pipeline,
			{ stage: "atlas-search" },
		)
	} catch (err) {
		throw toTypedSearchError(err, "atlas-search")
	}
	params.onTierOutcome?.({
		stage: "atlas-search",
		outcome: docs.length > 0 ? "ok" : "ok-empty",
		...(docs.length > 0 ? {} : { reason: "zero-hits" as const }),
		resultCount: docs.length,
	})
	return docs as unknown as CanonicalEvent[]
}

export function computeRawWindowEventQueryScore(
	body: string,
	queryTerms: string[],
): number {
	if (queryTerms.length === 0) {
		return 0
	}
	const haystack = body.toLowerCase()
	let score = 0
	for (const term of queryTerms) {
		const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		if (new RegExp(`\\b${escaped}\\b`, "i").test(haystack)) {
			score += term.includes("-") || /\d/.test(term) ? 5 : 1
		}
	}
	return score
}

/**
 * Execute a v2 retrieval plan: call planRetrieval, execute top 3 paths, deduplicate results.
 * Each path has its own try/catch so one failure doesn't kill the whole search.
 */
/**
 * P3.1: the conversation and bridge chunk lanes read the SAME collection
 * with the SAME query text, and under autoEmbed each $vectorSearch re-embeds
 * that text server-side — two lanes cost two paid embeddings per request.
 * When both filters pin the same identity fields they differ only in the
 * `source` set, so they fuse into ONE lane with the union of sources: one
 * aggregation, one embedding. Structurally incompatible filters (different
 * identity, non-$in source sets) keep the split lanes — a fusion must never
 * widen or narrow either read. Returns undefined when fusion is unsafe.
 */
export function fuseChunkLaneFilters(
	conversation: Document,
	bridge: Document | undefined,
): Document | undefined {
	if (!bridge) {
		return conversation
	}
	for (const key of ["agentId", "scope", "scopeRef", "status"] as const) {
		if (JSON.stringify(conversation[key]) !== JSON.stringify(bridge[key])) {
			return undefined
		}
	}
	const conversationSources = (conversation.source as { $in?: unknown[] })?.$in
	const bridgeSources = (bridge.source as { $in?: unknown[] })?.$in
	if (!Array.isArray(conversationSources) || !Array.isArray(bridgeSources)) {
		return undefined
	}
	return {
		...conversation,
		source: { $in: [...new Set([...conversationSources, ...bridgeSources])] },
	}
}
