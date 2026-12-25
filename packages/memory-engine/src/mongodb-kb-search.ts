import type { Collection, Document } from "mongodb"
import type {
	MemoryMongoDBEmbeddingMode,
	MemoryMongoDBFusionMethod,
	MemoryMongoDBQueryEmbeddingModel,
} from "@memongo/lib"
import {
	SCORED_BY_MEANING,
	SCORED_BY_WORDS,
	similarityWithTextBonusExpression,
	textBonusMidpoint,
} from "./mongodb-hybrid.js"
import { summarizeExplain } from "./mongodb-relevance.js"
import { buildUnexpiredClause, mergeQueryClauses } from "./mongodb-temporal.js"
import {
	buildVectorSearchStage,
	freshnessRevalidationStages,
	MONGODB_MAX_NUM_CANDIDATES,
	normalizeAndFilterRankFusionResults,
	reportExplainFailure,
	runSearchAggregateWithRetry,
	splitAtlasSearchFilter,
	type SearchExplainOptions,
} from "./mongodb-search.js"
import {
	SearchLaneError,
	type SearchStage,
	type SearchTierOutcomeSink,
	toTypedSearchError,
} from "./search-outcomes.js"
import type { MemorySearchResult } from "./types.js"

// $rankFusion weights — the same 0.7/0.3 split the general search path uses,
// kept as named constants so the score normalization and the pipeline can
// never drift apart.
const KB_FUSION_VECTOR_WEIGHT = 0.7
const KB_FUSION_TEXT_WEIGHT = 0.3

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toKBSearchResult(
	doc: Document,
	sharedScopeRef?: string,
): MemorySearchResult {
	const rawPath = typeof doc.path === "string" ? doc.path : ""
	return {
		path: rawPath ? `kb:${rawPath}` : "kb:",
		filePath: rawPath || undefined,
		startLine: typeof doc.startLine === "number" ? doc.startLine : 0,
		endLine: typeof doc.endLine === "number" ? doc.endLine : 0,
		score: typeof doc.score === "number" ? Number(doc.score.toFixed(6)) : 0,
		snippet: typeof doc.text === "string" ? doc.text.slice(0, 700) : "",
		source: "reference",
		sourceType: "reference",
		// RET-09: KB chunks are verbatim spans of ingested external
		// documents — cited material, not conversation authorship.
		derivation: "reference",
		// Provenance, not `scopeRef`: trust reads a `scopeRef` that differs from
		// the request's as a mismatch, and this ref was authorized.
		...(sharedScopeRef && doc.scopeRef === sharedScopeRef
			? { provenance: { scope: doc.scope, scopeRef: doc.scopeRef } }
			: {}),
		...(doc.updatedAt instanceof Date ? { timestamp: doc.updatedAt } : {}),
		// Preserve the source retention deadline in result provenance.
		...(doc.expiresAt instanceof Date ? { expiresAt: doc.expiresAt } : {}),
	}
}

function dropSharedCopies(
	docs: Document[],
	sharedScopeRef: string,
): Document[] {
	const own = new Set(
		docs
			.filter((doc) => doc.scopeRef !== sharedScopeRef)
			.map((doc) => doc.text),
	)
	return docs.filter(
		(doc) => doc.scopeRef !== sharedScopeRef || !own.has(doc.text),
	)
}

function normalizeKBFilter(raw?: {
	tags?: string[]
	category?: string
	source?: string
}): { tags?: string[]; category?: string; source?: string } | null {
	if (!raw) {
		return null
	}
	const tags = Array.isArray(raw.tags)
		? raw.tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)
		: []
	const category = raw.category?.trim()
	const source = raw.source?.trim()
	if (tags.length === 0 && !category && !source) {
		return null
	}
	return {
		...(tags.length > 0 ? { tags } : {}),
		...(category ? { category } : {}),
		...(source ? { source } : {}),
	}
}

async function resolveKBChunkFilter(params: {
	scopeRef: string
	sharedScopeRef?: string
	kbDocs?: Collection
	filter?: { tags?: string[]; category?: string; source?: string }
}): Promise<Document> {
	// scopeRef is ALWAYS applied — it is the tenant isolation predicate, so a
	// search can never return another tenant's KB chunks (issue #27).
	const scopeRef = params.sharedScopeRef
		? { $in: [params.scopeRef, params.sharedScopeRef] }
		: params.scopeRef
	const base: Document = { scopeRef }
	const normalized = normalizeKBFilter(params.filter)
	if (!normalized) {
		return base
	}
	const { kbDocs } = params
	if (!kbDocs) {
		// A filter the caller asked for is never dropped: searching without it
		// would return chunks the caller excluded.
		throw new SearchLaneError({
			lane: "kb",
			stage: "filter",
			reason: "internal-error",
		})
	}

	const kbDocFilter: Document = {}
	if (normalized.tags?.length) {
		kbDocFilter.tags = { $all: normalized.tags }
	}
	if (normalized.category) {
		kbDocFilter.category = normalized.category
	}
	if (normalized.source) {
		kbDocFilter["source.type"] = normalized.source
	}

	// Keep this bounded to avoid oversized $in filters. Each ref has its own
	// cap, so the agent's documents cannot crowd out the caller's.
	const refs = params.sharedScopeRef
		? [params.scopeRef, params.sharedScopeRef]
		: [params.scopeRef]
	const docs = await Promise.all(
		refs.map((ref) =>
			kbDocs
				.find({ scopeRef: ref, ...kbDocFilter }, { projection: { _id: 1 } })
				.limit(10_000)
				.toArray(),
		),
	)
	const docIds = docs.flat().map((doc) => String(doc._id))
	return { scopeRef, docId: { $in: docIds } }
}

// ---------------------------------------------------------------------------
// KB Search
// ---------------------------------------------------------------------------

/**
 * M2 decision 5: KB search is one configured native fusion over kb_chunks —
 * `$scoreFusion` (raw scores, combined by expression) or `$rankFusion` — fixed
 * before it runs.
 * A healthy zero is final. An error or a budget denial is a typed throw at the
 * fusion stage; no weaker tier (vector-only, keyword-only, JavaScript merge,
 * `$text`) runs after any outcome.
 */
export async function searchKB(
	kbChunks: Collection,
	query: string,
	queryVector: number[] | null,
	opts: {
		maxResults: number
		minScore: number
		scopeRef: string
		/** A second ref the caller was authorized to read (see sharedKBScopeRef in mongodb-scope.ts). */
		sharedScopeRef?: string
		filter?: { tags?: string[]; category?: string; source?: string }
		/** Resolves `filter` to document ids; required whenever `filter` is set. */
		kbDocs?: Collection
		vectorIndexName: string
		textIndexName: string
		embeddingMode: MemoryMongoDBEmbeddingMode
		queryEmbeddingModel?: MemoryMongoDBQueryEmbeddingModel
		numCandidates?: number
		explain?: SearchExplainOptions
		/**
		 * The server-side fusion to run: "scoreFusion" ($scoreFusion, MongoDB
		 * 8.3+, the default) or "rankFusion" ($rankFusion). Any other value is
		 * a typed failure before anything runs.
		 */
		fusionMethod?: MemoryMongoDBFusionMethod
		/** #101: per-call sink for this lane's tier outcome rows. */
		onTierOutcome?: SearchTierOutcomeSink
	},
): Promise<MemorySearchResult[]> {
	const fusionMethod = opts.fusionMethod ?? "scoreFusion"
	if (fusionMethod !== "scoreFusion" && fusionMethod !== "rankFusion") {
		throw new SearchLaneError({
			lane: "kb",
			stage: "plan",
			reason: "query-error",
		})
	}
	const stage: SearchStage =
		fusionMethod === "scoreFusion" ? "score-fusion" : "rank-fusion"

	const sharedScopeRef =
		opts.sharedScopeRef === opts.scopeRef ? undefined : opts.sharedScopeRef
	// Copies are dropped after the fusion, so ask for twice as many to fill up.
	const fetchLimit = sharedScopeRef ? opts.maxResults * 2 : opts.maxResults

	let chunkFilter: Document
	try {
		chunkFilter = await resolveKBChunkFilter({
			scopeRef: opts.scopeRef,
			sharedScopeRef,
			kbDocs: opts.kbDocs,
			filter: opts.filter,
		})
	} catch (err) {
		throw toTypedSearchError(err, "filter", "kb")
	}
	const filteredDocIds = (
		chunkFilter as { docId?: { $in?: string[] } } | undefined
	)?.docId?.$in
	if (Array.isArray(filteredDocIds) && filteredDocIds.length === 0) {
		// K1: the tag/category filter matched no document — a successful empty.
		opts.onTierOutcome?.({
			stage: "filter",
			outcome: "ok-empty",
			reason: "zero-hits",
			resultCount: 0,
		})
		return []
	}
	const numCandidates = Math.min(
		opts.numCandidates ?? Math.max(fetchLimit * 20, 100),
		MONGODB_MAX_NUM_CANDIDATES,
	)

	// `expiresAt` is not an indexed filter field of the KB vector or text index
	// and no TTL index sweeps kb_chunks, so retention can only be enforced on
	// the hydrated document, after the Search stage.
	const revalidationFilter = mergeQueryClauses(
		chunkFilter,
		buildUnexpiredClause({ field: "expiresAt" }),
	)

	const runKbFusion = async (): Promise<MemorySearchResult[] | null> => {
		const { compoundFilter } = splitAtlasSearchFilter(chunkFilter)
		const vsStage = buildVectorSearchStage({
			queryVector,
			queryText: query,
			embeddingMode: opts.embeddingMode,
			model: opts.queryEmbeddingModel,
			indexName: opts.vectorIndexName,
			numCandidates,
			// A caller's lower numCandidates holds, down to four times the results.
			// $rankFusion keeps its own depth.
			limit:
				fusionMethod === "scoreFusion"
					? Math.max(fetchLimit * 4, Math.min(SCORED_BY_MEANING, numCandidates))
					: fetchLimit,
			filter: chunkFilter,
			// Authoritative serving hydrates the full current document from
			// mongod (the documented default); storedSource may return stale
			// data and would defeat the post-stage freshness $match below.
			returnStoredSource: false,
			stage,
		})
		if (!vsStage) {
			return null
		}

		const textPipeline: Document[] = [
			{
				$search: {
					index: opts.textIndexName,
					compound: {
						must: [{ text: { query, path: "text" } }],
						...(compoundFilter ? { filter: compoundFilter } : {}),
					},
				},
			},
			// Re-validate the full chunk filter against the hydrated
			// document — the compound filter runs against the indexed copy,
			// which can lag the latest write.
			...freshnessRevalidationStages(revalidationFilter),
			{
				$limit:
					fusionMethod === "scoreFusion" ? SCORED_BY_WORDS : fetchLimit * 4,
			},
		]
		const pipelines = {
			vector: [
				{ $vectorSearch: vsStage },
				...freshnessRevalidationStages(revalidationFilter),
			],
			words: textPipeline,
		}
		const weights = {
			vector: KB_FUSION_VECTOR_WEIGHT,
			words: KB_FUSION_TEXT_WEIGHT,
		}
		// Not minMaxScaler: it scores each hit against the other hits, so the
		// lowest one is 0 (a lone match always is) and minScore drops it.
		const fusionStage =
			fusionMethod === "scoreFusion"
				? {
						$scoreFusion: {
							input: { pipelines, normalization: "none" },
							combination: {
								method: "expression",
								expression: similarityWithTextBonusExpression(
									"vector",
									"words",
									await textBonusMidpoint(kbChunks),
								),
							},
						},
					}
				: {
						$rankFusion: {
							input: { pipelines },
							combination: { weights },
						},
					}
		const pipeline: Document[] = [
			fusionStage,
			{ $limit: fetchLimit },
			{
				$project: {
					_id: 0,
					path: 1,
					startLine: 1,
					endLine: 1,
					text: 1,
					docId: 1,
					// RET-11 wave-3e followup: the mapper's expiresAt carry
					// was dead — no KB projection included the field.
					expiresAt: 1,
					updatedAt: 1,
					...(sharedScopeRef ? { scope: 1, scopeRef: 1 } : {}),
					score: { $meta: "score" },
				},
			},
		]

		if (opts.explain?.enabled) {
			try {
				const cursor = kbChunks.aggregate(pipeline) as unknown as {
					explain?: (verbosity?: string) => Promise<unknown>
				}
				if (typeof cursor.explain === "function") {
					const explained = await cursor.explain("executionStats")
					opts.explain.onArtifact?.({
						artifactType: "fusionExplain",
						summary: {
							source: "kb",
							method: fusionMethod,
							...summarizeExplain(explained),
						},
						...(opts.explain.deep ? { rawExplain: explained } : {}),
					})
				}
			} catch (err) {
				reportExplainFailure(err, opts.onTierOutcome)
			}
		}

		const docs = await runSearchAggregateWithRetry(kbChunks, pipeline, {
			stage,
		})
		const results = (
			sharedScopeRef ? dropSharedCopies(docs, sharedScopeRef) : docs
		).map((doc) => toKBSearchResult(doc, sharedScopeRef))
		// scoreFusion: the expression stays in [0,1] — threshold directly.
		// P0.10: raw RRF scores top out at Σweights/61 ≈ 0.0164 — rescale into
		// [0,1] exactly like the general path before thresholding, or the lane
		// silently empties under the default minScore.
		const passing =
			fusionMethod === "scoreFusion"
				? results.filter((r) => r.score >= opts.minScore)
				: normalizeAndFilterRankFusionResults(
						results,
						opts.minScore,
						KB_FUSION_VECTOR_WEIGHT,
						KB_FUSION_TEXT_WEIGHT,
					)
		return passing.slice(0, opts.maxResults)
	}

	let results: MemorySearchResult[] | null
	try {
		results = await runKbFusion()
	} catch (err) {
		throw toTypedSearchError(err, stage, "kb")
	}
	if (results === null) {
		opts.onTierOutcome?.({
			stage,
			outcome: "not-applicable",
			reason: "empty-query",
		})
		return []
	}
	opts.onTierOutcome?.({
		stage,
		outcome: results.length > 0 ? "ok" : "ok-empty",
		...(results.length > 0 ? {} : { reason: "zero-hits" as const }),
		resultCount: results.length,
	})
	return results
}
