import type { RetrievalPath } from "./mongodb-retrieval-planner.js"
import {
	classifyRetrievalQuery,
	resolveNumCandidates,
	resolveTimeRangePreset,
} from "./mongodb-retrieval-planner.js"
import { isExactCapableDerivation } from "./memory-derivation.js"
import { sharedDocumentOrigin, resolveScopeRef } from "./mongodb-scope.js"
import { SearchLaneError } from "./search-outcomes.js"
import { sortObject } from "./search-utils.js"
import {
	keepRequestedPlaces,
	limitNonTurns,
	requestedLanesByResults,
	type RequestedLanes,
} from "./mongodb-hybrid.js"
import {
	annotateResultsWithTrust,
	rerankResultsByTrust,
	shouldAbstainForLowTrust,
	summarizeTrust,
} from "./mongodb-trust.js"
import type { MemorySearchResult } from "./types.js"
import type {
	EvidenceCoverage,
	MemorySearchClassification,
	MemorySearchMetadata,
	MemorySearchMode,
	MemorySearchPass,
	MemorySearchRequest,
	MemorySearchResponse,
	MemorySearchSourcePreference,
	ResolvedSearchConfig,
	RejectedResultSummary,
	SearchConfig,
	SearchLaneOutcome,
	SearchOutcomeStatus,
	SearchRecallProfile,
	SearchRecipe,
} from "./types.js"

const MONGODB_MAX_NUM_CANDIDATES = 10_000

export type MemorySearchExecutorTimeRange = {
	start: Date
	end: Date
}

export type MemorySearchExecutorRequest = MemorySearchRequest & {
	searchMode: MemorySearchMode
	maxPasses: number
	sourcePreference: MemorySearchSourcePreference[]
}

export type MemorySearchExecutorPlanPass = {
	pass: number
	query: string
	reason: string
	variant:
		| "original"
		| "rewrite"
		| "family-expansion"
		| "decomposition"
		| "breadth"
		| "recovery"
		| "constraint-retry"
	preferredPaths?: RetrievalPath[]
	kind?: "breadth" | "current-state" | "temporal-freshness" | "exact-evidence"
}

function defaultSourcePreference(): MemorySearchSourcePreference[] {
	return [
		"conversation",
		"structured",
		"procedural",
		"reference",
		"episodic",
		"graph",
	]
}

function recipeDefaults(recipe: SearchRecipe): SearchConfig {
	switch (recipe) {
		case "fast":
			return {
				recipe,
				maxResults: 5,
				searchMode: "direct",
				maxPasses: 1,
				sourcePreference: ["conversation", "structured", "reference"],
				numCandidates: 20,
				fusionMethod: "scoreFusion",
				hybridMode: "vector-only",
				allowHybridBackstop: false,
			}
		case "hybrid":
			return {
				recipe,
				searchMode: "auto",
				maxPasses: 2,
				numCandidates: 100,
				fusionMethod: "scoreFusion",
				hybridMode: "hybrid",
				allowHybridBackstop: true,
			}
		case "deep":
			return {
				recipe,
				searchMode: "agentic",
				maxPasses: 3,
				numCandidates: 200,
				fusionMethod: "scoreFusion",
				hybridMode: "hybrid",
				allowHybridBackstop: true,
			}
		case "temporal":
			return {
				recipe,
				searchMode: "agentic",
				maxPasses: 3,
				timeRange: { preset: "last-30d" },
				sourcePreference: [
					"conversation",
					"episodic",
					"structured",
					"reference",
					"procedural",
					"graph",
				],
				numCandidates: 100,
				fusionMethod: "scoreFusion",
				hybridMode: "hybrid",
				allowHybridBackstop: true,
			}
		case "chain-of-thought":
			return {
				recipe,
				searchMode: "agentic",
				maxPasses: 4,
				numCandidates: 200,
				fusionMethod: "scoreFusion",
				hybridMode: "hybrid",
				allowHybridBackstop: true,
			}
	}
}

function normalizeRequestedNumCandidates(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return undefined
	}
	return Math.min(Math.floor(value), MONGODB_MAX_NUM_CANDIDATES)
}

export function resolveProfileNumCandidates(params: {
	maxResults: number
	recallProfile: SearchRecallProfile
	requested?: number
}): number | undefined {
	const requested = normalizeRequestedNumCandidates(params.requested)
	if (params.recallProfile !== "proof") {
		return requested
	}
	const proofMinimum = Math.min(
		resolveNumCandidates(params.maxResults),
		MONGODB_MAX_NUM_CANDIDATES,
	)
	return Math.max(requested ?? proofMinimum, proofMinimum)
}

export function resolveSearchConfig(request: MemorySearchRequest): Omit<
	ResolvedSearchConfig,
	"numCandidates" | "fusionMethod"
> & {
	numCandidates?: number
	fusionMethod?: ResolvedSearchConfig["fusionMethod"]
} {
	if (
		request.searchConfig &&
		Object.hasOwn(request.searchConfig, "lexicalPrefilter")
	) {
		throw new SearchLaneError({
			stage: "request",
			reason: "query-error",
			cause: new Error(
				"searchConfig.lexicalPrefilter was removed; remove it from the request",
			),
		})
	}
	const recipe = request.searchConfig?.recipe
	const seeded = recipe ? recipeDefaults(recipe) : {}
	const configured = { ...seeded, ...request.searchConfig }
	const maxResults = Math.max(
		1,
		Math.trunc(request.maxResults ?? configured.maxResults ?? 10),
	)
	const recallProfile = configured.recallProfile ?? "balanced"
	return {
		recipe: recipe ?? "custom",
		recallProfile,
		maxResults,
		searchMode: request.searchMode ?? configured.searchMode ?? "auto",
		maxPasses: Math.max(
			1,
			Math.min(
				4,
				Math.trunc(
					request.maxPasses ??
						configured.maxPasses ??
						((request.searchMode ?? configured.searchMode ?? "auto") ===
						"direct"
							? 1
							: (request.searchMode ?? configured.searchMode ?? "auto") ===
									"agentic"
								? 3
								: 2),
				),
			),
		),
		sourcePreference:
			request.sourcePreference ??
			configured.sourcePreference ??
			defaultSourcePreference(),
		timeRange: request.timeRange ?? configured.timeRange,
		needExactEvidence:
			request.needExactEvidence ?? configured.needExactEvidence ?? false,
		allowConstraintRelaxation:
			request.allowConstraintRelaxation ??
			request.searchConfig?.allowConstraintRelaxation ??
			configured.allowConstraintRelaxation ??
			false,
		numCandidates: resolveProfileNumCandidates({
			maxResults,
			recallProfile,
			requested:
				request.searchConfig?.numCandidates ?? configured.numCandidates,
		}),
		fusionMethod: request.searchConfig?.fusionMethod ?? configured.fusionMethod,
		hybridMode:
			request.searchConfig?.hybridMode ?? configured.hybridMode ?? "hybrid",
		allowHybridBackstop:
			request.searchConfig?.allowHybridBackstop ??
			configured.allowHybridBackstop ??
			true,
	}
}

export function applySearchConfig(
	request: MemorySearchRequest,
): MemorySearchRequest {
	const resolved = resolveSearchConfig(request)
	const requestSearchConfig: SearchConfig = {
		...(resolved.recipe !== "custom" ? { recipe: resolved.recipe } : {}),
		...(request.searchConfig?.recallProfile
			? { recallProfile: resolved.recallProfile }
			: {}),
		maxResults: resolved.maxResults,
		searchMode: resolved.searchMode,
		maxPasses: resolved.maxPasses,
		sourcePreference: resolved.sourcePreference,
		...(resolved.timeRange ? { timeRange: resolved.timeRange } : {}),
		needExactEvidence: resolved.needExactEvidence,
		allowConstraintRelaxation: resolved.allowConstraintRelaxation,
		...(resolved.numCandidates != null
			? { numCandidates: resolved.numCandidates }
			: {}),
		...(resolved.fusionMethod ? { fusionMethod: resolved.fusionMethod } : {}),
		hybridMode: resolved.hybridMode,
		allowHybridBackstop: resolved.allowHybridBackstop,
	}
	return {
		...request,
		maxResults: request.maxResults ?? resolved.maxResults,
		searchMode: request.searchMode ?? resolved.searchMode,
		maxPasses: request.maxPasses ?? resolved.maxPasses,
		sourcePreference: request.sourcePreference ?? resolved.sourcePreference,
		timeRange: request.timeRange ?? resolved.timeRange,
		needExactEvidence: request.needExactEvidence ?? resolved.needExactEvidence,
		allowConstraintRelaxation:
			request.allowConstraintRelaxation ?? resolved.allowConstraintRelaxation,
		searchConfig: requestSearchConfig,
	}
}

/**
 * The sources the caller named, directly or through a recipe: the normalized
 * request fills in every source, so it cannot say what was asked for.
 */
export function namedSourcePreference(
	request: MemorySearchRequest,
): MemorySearchSourcePreference[] | undefined {
	const recipe = request.searchConfig?.recipe
	return (
		request.sourcePreference ??
		request.searchConfig?.sourcePreference ??
		(recipe ? recipeDefaults(recipe).sourcePreference : undefined)
	)
}

function sourcePreferencePaths(
	source: MemorySearchSourcePreference,
): RetrievalPath[] {
	switch (source) {
		case "conversation":
			return ["hybrid", "raw-window"]
		case "reference":
			return ["kb"]
		case "structured":
			return ["active-critical", "structured"]
		case "procedural":
			return ["procedural"]
		case "episodic":
			return ["episodic"]
		case "graph":
			return ["graph"]
	}
}

function selectPassPaths(params: {
	availablePaths: Set<RetrievalPath>
	sourcePreference: MemorySearchSourcePreference[]
	timeRange?: MemorySearchExecutorTimeRange
	preferredPaths?: RetrievalPath[]
}): Set<RetrievalPath> {
	const allowed = new Set(params.availablePaths)
	if (params.timeRange) {
		for (const path of allowed) {
			if (!["raw-window", "hybrid", "episodic"].includes(path)) {
				allowed.delete(path)
			}
		}
	}
	if (params.preferredPaths && params.preferredPaths.length > 0) {
		const hintedAllowed = new Set(
			params.preferredPaths.filter((path) => allowed.has(path)),
		)
		if (hintedAllowed.size > 0) {
			if (params.sourcePreference.length === 0) {
				return hintedAllowed
			}
			const preferredAllowed = new Set(
				params.sourcePreference.flatMap((source) =>
					sourcePreferencePaths(source),
				),
			)
			const scopedHinted = new Set(
				Array.from(hintedAllowed).filter((path) => preferredAllowed.has(path)),
			)
			return scopedHinted.size > 0 ? scopedHinted : hintedAllowed
		}
	}
	if (params.sourcePreference.length === 0) {
		return allowed
	}
	// RET-03: source ordering is a ranking signal, not an exclusion filter.
	// The eligible set for every pass is ALL preferred sources' paths within
	// the allowed set (a timeRange still restricts to time-capable lanes);
	// follow-up passes narrow via their preferredPaths hint instead.
	const preferredAllowed = new Set(
		params.sourcePreference.flatMap((source) => sourcePreferencePaths(source)),
	)
	return new Set(
		Array.from(allowed).filter((path) => preferredAllowed.has(path)),
	)
}

export function buildMemorySearchRequestSignature(
	request: MemorySearchRequest,
): string {
	return JSON.stringify(
		sortObject({
			query: request.query,
			// Authorization changes lane eligibility, so any future request
			// coalescing keyed by this signature must keep it distinct.
			kbRestricted: request.kbRestricted,
			kbAgentRefAllowed: request.kbAgentRefAllowed,
			maxResults: request.maxResults,
			minScore: request.minScore,
			searchMode: request.searchMode,
			sourcePreference: request.sourcePreference,
			timeRange: request.timeRange,
			needExactEvidence: request.needExactEvidence,
			allowConstraintRelaxation: request.allowConstraintRelaxation,
			maxPasses: request.maxPasses,
			conversationScope: request.conversationScope,
			structuredScope: request.structuredScope,
			referenceScope: request.referenceScope,
			proceduralScope: request.proceduralScope,
			searchConfig: request.searchConfig,
		}),
	)
}

export function normalizeMemorySearchRequest(
	request: MemorySearchRequest,
): MemorySearchExecutorRequest {
	const configuredRequest = applySearchConfig(request)
	const requestedMode = configuredRequest.searchMode ?? "auto"
	const maxPassDefaults: Record<MemorySearchMode, number> = {
		direct: 1,
		auto: 2,
		agentic: 3,
	}
	const maxPasses = Math.max(
		1,
		Math.min(
			4,
			Math.trunc(configuredRequest.maxPasses ?? maxPassDefaults[requestedMode]),
		),
	)
	return {
		...configuredRequest,
		searchMode: requestedMode,
		maxPasses,
		sourcePreference:
			configuredRequest.sourcePreference ?? defaultSourcePreference(),
	}
}

export function resolveExecutorTimeRange(
	request: MemorySearchRequest,
): MemorySearchExecutorTimeRange | undefined {
	return resolveExecutorTimeRangeAt(request.timeRange, new Date())
}

/**
 * RET-02: the executor's range resolution with an injected clock, shared
 * with searchV2 so the V2 lanes resolve an explicit request range with the
 * SAME precedence — preset wins over explicit bounds; a partial or
 * unparseable explicit range is no range — while honoring the B14
 * reference clock (questionDate for fixed-clock benchmarks, wall clock
 * otherwise) for preset resolution.
 */
export function resolveExecutorTimeRangeAt(
	raw: MemorySearchRequest["timeRange"] | undefined,
	now: Date,
): MemorySearchExecutorTimeRange | undefined {
	if (!raw) {
		return undefined
	}
	if (raw.preset) {
		return resolveTimeRangePreset(raw.preset, now)
	}
	const start = raw.start ? new Date(raw.start) : undefined
	const end = raw.end ? new Date(raw.end) : undefined
	if (
		(start && Number.isNaN(start.getTime())) ||
		(end && Number.isNaN(end.getTime())) ||
		!start ||
		!end
	) {
		return undefined
	}
	return { start, end }
}

export function classifyExecutorSearch(
	request: MemorySearchRequest,
): MemorySearchClassification {
	return classifyRetrievalQuery({
		query: request.query,
		hasTimeRange: Boolean(request.timeRange),
		hasScopes: Boolean(
			request.scope ||
				request.scopeRef ||
				request.conversationScope ||
				request.structuredScope ||
				request.referenceScope ||
				request.proceduralScope,
		),
	})
}

export function buildExecutorPasses(
	request: MemorySearchExecutorRequest,
	_classification: MemorySearchClassification,
): MemorySearchExecutorPlanPass[] {
	return [
		{
			pass: 1,
			query: request.query,
			reason: "original query",
			variant: "original",
		},
	]
}

function queryNeedsCurrentState(query: string): boolean {
	return /\b(right now|currently|status|situation|blocker|blocked|owns?|owner|depends?|active)\b/i.test(
		query,
	)
}

function filterPreferredPaths(
	preferred: RetrievalPath[],
	availablePaths: Set<RetrievalPath>,
	executedPaths: Set<RetrievalPath>,
): RetrievalPath[] {
	const eligible = preferred.filter((path) => availablePaths.has(path))
	const untried = eligible.filter((path) => !executedPaths.has(path))
	return untried.length > 0 ? untried : eligible
}

export function planFollowUpPass(params: {
	request: MemorySearchExecutorRequest
	classification: MemorySearchClassification
	availablePaths: Set<RetrievalPath>
	executedPaths: Set<RetrievalPath>
	acceptedResults: MemorySearchResult[]
	evidenceCoverage: EvidenceCoverage
	timeRange?: MemorySearchExecutorTimeRange
	trustSummary: NonNullable<MemorySearchMetadata["trustSummary"]>
	seenKinds: Set<string>
}): MemorySearchExecutorPlanPass | null {
	const allowAgentic =
		params.request.searchMode === "agentic" ||
		(params.request.searchMode === "auto" && params.classification !== "direct")
	if (!allowAgentic) {
		return null
	}

	const lowTrustOnly =
		params.trustSummary.distribution.high === 0 &&
		params.trustSummary.distribution.medium === 0 &&
		params.trustSummary.distribution.low > 0
	const hasStaleOrContradicted =
		params.trustSummary.staleCount > 0 ||
		params.trustSummary.contradictionCount > 0
	const targetCount = Math.min(params.request.maxResults ?? 10, 3)

	if (
		!params.seenKinds.has("current-state") &&
		(hasStaleOrContradicted || lowTrustOnly) &&
		queryNeedsCurrentState(params.request.query)
	) {
		const preferredPaths = filterPreferredPaths(
			["active-critical", "raw-window", "structured", "graph", "procedural"],
			params.availablePaths,
			params.executedPaths,
		)
		if (preferredPaths.length > 0) {
			return {
				pass: 0,
				query: params.request.query,
				reason: "current-state recovery follow-up",
				variant: "recovery",
				preferredPaths,
				kind: "current-state",
			}
		}
	}

	if (
		!params.seenKinds.has("temporal-freshness") &&
		params.timeRange &&
		(params.evidenceCoverage === "none" ||
			params.trustSummary.staleCount > 0 ||
			params.acceptedResults.length === 0)
	) {
		const preferredPaths = filterPreferredPaths(
			["raw-window", "episodic", "hybrid", "structured"],
			params.availablePaths,
			params.executedPaths,
		)
		if (preferredPaths.length > 0) {
			return {
				pass: 0,
				query: params.request.query,
				reason: "temporal freshness follow-up",
				variant: "recovery",
				preferredPaths,
				kind: "temporal-freshness",
			}
		}
	}

	if (
		!params.seenKinds.has("exact-evidence") &&
		params.request.needExactEvidence &&
		(params.evidenceCoverage === "none" ||
			params.evidenceCoverage === "indirect")
	) {
		const preferredPaths = filterPreferredPaths(
			["raw-window", "structured", "procedural", "graph", "hybrid"],
			params.availablePaths,
			params.executedPaths,
		)
		if (preferredPaths.length > 0) {
			return {
				pass: 0,
				query: params.request.query,
				reason: "exact-evidence follow-up",
				variant: "constraint-retry",
				preferredPaths,
				kind: "exact-evidence",
			}
		}
	}

	if (
		!params.seenKinds.has("breadth") &&
		(params.classification === "family" ||
			params.classification === "comparison" ||
			params.classification === "multi-hop") &&
		params.acceptedResults.length < targetCount
	) {
		const preferredByClass: Record<
			"family" | "comparison" | "multi-hop",
			RetrievalPath[]
		> = {
			family: ["kb", "procedural", "structured", "hybrid", "graph", "episodic"],
			comparison: ["structured", "kb", "procedural", "hybrid", "graph"],
			"multi-hop": ["graph", "episodic", "raw-window", "hybrid", "structured"],
		}
		const preferredPaths = filterPreferredPaths(
			preferredByClass[params.classification],
			params.availablePaths,
			params.executedPaths,
		)
		if (preferredPaths.length > 0) {
			return {
				pass: 0,
				query: params.request.query,
				reason: "breadth follow-up",
				variant: "breadth",
				preferredPaths,
				kind: "breadth",
			}
		}
	}

	return null
}

/**
 * RET-09: a locator (canonicalId / path) alone proves nothing about the
 * NATURE of the hit — every result carries a locator, so the old "any
 * non-empty locator ⇒ exact evidence" check passed for agent paraphrases,
 * summaries, and inferred relations alike. Exactness additionally requires
 * a derivation whose span is quotable by construction: user-authored
 * turns, user-extracted facts, or verbatim reference spans. Results with
 * no provenance metadata (legacy rows) are NOT exact — absent provenance
 * must never read as quotable support.
 */
export function resultHasExactEvidence(result: MemorySearchResult): boolean {
	const hasLocator = Boolean(result.canonicalId?.trim() ?? result.path.trim())
	if (!hasLocator) {
		return false
	}
	if (result.role === "user") {
		return true
	}
	return isExactCapableDerivation(result.derivation)
}

function searchResultIdentity(result: MemorySearchResult): string {
	return (
		result.canonicalId ??
		`${result.path}:${result.startLine}:${result.endLine}:${sharedDocumentOrigin(result)?.scopeRef ?? ""}`
	)
}

const QUERY_STOPWORDS = new Set([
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

function extractExactEvidenceAnchors(query: string): string[] {
	const anchors = new Set<string>()
	for (const match of query.matchAll(/"([^"]+)"|'([^']+)'/g)) {
		const phrase = (match[1] ?? match[2] ?? "").trim()
		if (phrase.length >= 3) {
			anchors.add(phrase.toLowerCase())
		}
	}
	for (const match of query.matchAll(
		/\b(?:[A-Z][A-Za-z0-9-]*)(?:\s+[A-Z][A-Za-z0-9-]*)*/g,
	)) {
		const phrase = match[0]?.trim()
		if (!phrase) {
			continue
		}
		const normalizedPhrase = phrase.toLowerCase()
		if (!QUERY_STOPWORDS.has(normalizedPhrase)) {
			anchors.add(normalizedPhrase)
		}
		for (const token of phrase.split(/\s+/)) {
			const normalizedToken = token.trim().toLowerCase()
			if (
				normalizedToken.length >= 3 &&
				!QUERY_STOPWORDS.has(normalizedToken)
			) {
				anchors.add(normalizedToken)
			}
		}
	}
	return Array.from(anchors)
}

function resultMatchesExactEvidenceAnchor(
	result: MemorySearchResult,
	anchors: string[],
): boolean {
	if (anchors.length === 0) {
		return true
	}
	const haystack = [
		result.snippet,
		result.path,
		result.filePath,
		result.canonicalId,
		result.citation,
	]
		.filter(
			(value): value is string => typeof value === "string" && value.length > 0,
		)
		.join(" ")
		.toLowerCase()
	const text = typeof result.text === "string" ? result.text.toLowerCase() : ""
	return anchors.some((anchor) => {
		const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		const start = /\w/.test(anchor[0] ?? "") ? "\\b" : ""
		const end = /\w/.test(anchor.at(-1) ?? "") ? "\\b" : ""
		const matcher = new RegExp(
			`${start}${escaped.replace(/\s+/g, "\\s+")}${end}`,
			"i",
		)
		return matcher.test(haystack) || (text.length > 0 && matcher.test(text))
	})
}

export function computeEvidenceCoverage(
	results: MemorySearchResult[],
): EvidenceCoverage {
	if (results.length === 0) {
		return "none"
	}
	const exactCount = results.filter(resultHasExactEvidence).length
	if (exactCount === results.length) {
		return "direct"
	}
	if (exactCount > 0) {
		return "partial"
	}
	return "indirect"
}

export function applyHardConstraintRejections(params: {
	results: MemorySearchResult[]
	request: MemorySearchRequest
	timeRange?: MemorySearchExecutorTimeRange
}): { accepted: MemorySearchResult[]; rejected: RejectedResultSummary[] } {
	const accepted: MemorySearchResult[] = []
	const rejected: RejectedResultSummary[] = []
	const expectedConversationScopeRef = params.request.conversationScope
		?.sessionKey
		? resolveScopeRef({
				scope: "session",
				agentId: "__search__",
				sessionId: params.request.conversationScope.sessionKey,
			})
		: undefined
	const exactEvidenceAnchors =
		params.request.needExactEvidence && params.request.query.trim()
			? extractExactEvidenceAnchors(params.request.query)
			: []

	for (const result of params.results) {
		if (params.timeRange) {
			if (!(result.timestamp instanceof Date)) {
				rejected.push({
					canonicalId: result.canonicalId,
					path: result.path,
					source: result.source,
					reason: "missing timestamp for requested time range",
				})
				continue
			}
			const ts = result.timestamp.getTime()
			if (
				ts < params.timeRange.start.getTime() ||
				ts > params.timeRange.end.getTime()
			) {
				rejected.push({
					canonicalId: result.canonicalId,
					path: result.path,
					source: result.source,
					reason: "outside requested time range",
				})
				continue
			}
		}
		if (params.request.needExactEvidence && !resultHasExactEvidence(result)) {
			rejected.push({
				canonicalId: result.canonicalId,
				path: result.path,
				source: result.source,
				reason:
					result.canonicalId?.trim() || result.path.trim()
						? "exact evidence requires user-authored or reference span"
						: "missing exact evidence locator",
			})
			continue
		}
		if (expectedConversationScopeRef) {
			const matchesSession =
				result.sessionId === params.request.conversationScope?.sessionKey ||
				(result.scope === "session" &&
					result.scopeRef === expectedConversationScopeRef)
			if (!matchesSession) {
				rejected.push({
					canonicalId: result.canonicalId,
					path: result.path,
					source: result.source,
					reason: "outside requested conversation scope",
				})
				continue
			}
		}
		if (
			params.request.needExactEvidence &&
			exactEvidenceAnchors.length > 0 &&
			!resultMatchesExactEvidenceAnchor(result, exactEvidenceAnchors)
		) {
			rejected.push({
				canonicalId: result.canonicalId,
				path: result.path,
				source: result.source,
				reason: "missing requested entity/value anchor",
			})
			continue
		}
		accepted.push(result)
	}

	return { accepted, rejected }
}

export function requestHasHardConstraints(
	request: MemorySearchRequest,
): boolean {
	return Boolean(
		request.needExactEvidence ||
			request.timeRange ||
			request.conversationScope ||
			request.structuredScope ||
			request.referenceScope ||
			request.proceduralScope,
	)
}

export function buildConstraintSummaries(
	request: MemorySearchRequest,
): string[] {
	const applied: string[] = []
	if (request.timeRange) {
		if (request.timeRange.preset) {
			applied.push(`timeRange:${request.timeRange.preset}`)
		} else if (request.timeRange.start && request.timeRange.end) {
			applied.push(
				`timeRange:${request.timeRange.start}..${request.timeRange.end}`,
			)
		}
	}
	if (request.needExactEvidence) {
		applied.push("needExactEvidence")
	}
	if (request.conversationScope?.sessionKey) {
		applied.push(
			`conversationScope.sessionKey:${request.conversationScope.sessionKey}`,
		)
	}
	if (request.structuredScope?.type) {
		applied.push(`structuredScope.type:${request.structuredScope.type}`)
	}
	if (request.referenceScope?.category) {
		applied.push(`referenceScope.category:${request.referenceScope.category}`)
	}
	if (request.referenceScope?.source) {
		applied.push(`referenceScope.source:${request.referenceScope.source}`)
	}
	if (request.proceduralScope?.state) {
		applied.push(`proceduralScope.state:${request.proceduralScope.state}`)
	}
	return applied
}

export function mergeMetadata(params: {
	request: MemorySearchExecutorRequest
	classification: MemorySearchClassification
	passes: Array<
		MemorySearchPass & {
			metadata: Pick<
				MemorySearchMetadata,
				| "pathsExecuted"
				| "resultsByPath"
				| "queryRewritten"
				| "reranked"
				| "plan"
				| "throttled"
				| "laneOutcomes"
				| "outcomeStatus"
			>
		}
	>
	resultsRejected: RejectedResultSummary[]
	results: MemorySearchResult[]
	noDirectEvidenceReason?: string
	constraintRelaxations?: Array<{ constraint: string; action: string }>
	mmrApplied?: boolean
	mmrLambda?: number
	trustSummary?: MemorySearchMetadata["trustSummary"]
}): MemorySearchMetadata {
	const pathsExecuted = Array.from(
		new Set(params.passes.flatMap((pass) => pass.metadata.pathsExecuted)),
	)
	const resultsByPath = params.passes.reduce<Record<string, number>>(
		(acc, pass) => {
			for (const [path, count] of Object.entries(pass.metadata.resultsByPath)) {
				acc[path] = (acc[path] ?? 0) + count
			}
			return acc
		},
		{},
	)
	// WS-11: carry the first throttled pass's retry hint into the merged
	// metadata so the executor layer cannot silently drop the admission
	// outcome — a denied pass must remain distinguishable from an empty one.
	const throttled = params.passes.find(
		(pass) => pass.metadata.throttled != null,
	)?.metadata.throttled
	// RET-13: concatenate each pass's per-lane outcome ledger so the merged
	// metadata answers "why did lane X produce nothing" across the whole
	// request — pathsExecuted shows ATTEMPTED paths, resultsByPath only
	// CONTRIBUTING lanes, and laneOutcomes carries the per-lane why.
	// #101 E1: each row keeps its pass index; rows carry no raw text.
	const laneOutcomes = params.passes.flatMap((pass, passIndex) =>
		(pass.metadata.laneOutcomes ?? []).map((row) => ({
			...row,
			pass: passIndex,
		})),
	)
	const outcomeStatus = mergePassOutcomeStatus(
		params.passes.flatMap((pass) =>
			pass.metadata.outcomeStatus ? [pass.metadata.outcomeStatus] : [],
		),
	)
	return {
		mode: params.request.searchMode,
		classification: params.classification,
		sourceOrder: params.request.sourcePreference,
		...(params.request.searchConfig
			? {
					resolvedSearchConfig: params.request
						.searchConfig as ResolvedSearchConfig,
				}
			: {}),
		passes: params.passes.map(({ metadata: _metadata, ...pass }) => pass),
		queriesTried: params.passes.map((pass) => pass.query),
		constraintsApplied: buildConstraintSummaries(params.request),
		resultsRejected: params.resultsRejected,
		evidenceCoverage: computeEvidenceCoverage(params.results),
		pathsExecuted,
		resultsByPath,
		queryRewritten: params.passes.some((pass) => pass.metadata.queryRewritten),
		reranked: params.passes.some((pass) => pass.metadata.reranked),
		...(params.noDirectEvidenceReason
			? { noDirectEvidenceReason: params.noDirectEvidenceReason }
			: {}),
		...(params.constraintRelaxations?.length
			? { constraintRelaxations: params.constraintRelaxations }
			: {}),
		...(params.mmrApplied != null ? { mmrApplied: params.mmrApplied } : {}),
		...(params.mmrLambda != null ? { mmrLambda: params.mmrLambda } : {}),
		...(params.trustSummary ? { trustSummary: params.trustSummary } : {}),
		...(params.request.returnPlan && params.passes[0]?.metadata.plan
			? { plan: params.passes[0].metadata.plan }
			: {}),
		...(throttled ? { throttled } : {}),
		...(laneOutcomes.length ? { laneOutcomes } : {}),
		...(outcomeStatus ? { outcomeStatus } : {}),
	}
}

/**
 * #101: the request status over its passes — complete when every pass was
 * complete, failed when every pass failed, partial otherwise.
 */
function mergePassOutcomeStatus(
	statuses: SearchOutcomeStatus[],
): SearchOutcomeStatus | undefined {
	if (statuses.length === 0) {
		return undefined
	}
	if (statuses.every((status) => status === "complete")) {
		return "complete"
	}
	return statuses.every((status) => status === "failed") ? "failed" : "partial"
}

export function buildNoDirectEvidenceResponse(params: {
	request: MemorySearchExecutorRequest
	classification: MemorySearchClassification
	passes: Array<
		MemorySearchPass & {
			metadata: Pick<
				MemorySearchMetadata,
				| "pathsExecuted"
				| "resultsByPath"
				| "queryRewritten"
				| "reranked"
				| "plan"
				| "throttled"
				| "laneOutcomes"
				| "outcomeStatus"
			>
		}
	>
	resultsRejected: RejectedResultSummary[]
	reason: string
	trustSummary?: MemorySearchMetadata["trustSummary"]
}): MemorySearchResponse {
	return {
		results: [],
		metadata: mergeMetadata({
			request: params.request,
			classification: params.classification,
			passes: params.passes,
			resultsRejected: params.resultsRejected,
			results: [],
			noDirectEvidenceReason: params.reason,
			trustSummary: params.trustSummary,
		}),
	}
}

// ---------------------------------------------------------------------------
// CRAG-style corrective retrieval analysis (pure function, no LLM)
// ---------------------------------------------------------------------------

export function analyzeCorrectionNeeded(params: {
	evidenceCoverage: EvidenceCoverage
	rejected: RejectedResultSummary[]
	passCount: number
	maxPasses: number
}): { needed: boolean; correction?: string; reason?: string } {
	if (params.passCount >= params.maxPasses) {
		return { needed: false }
	}
	if (
		params.evidenceCoverage !== "none" &&
		params.evidenceCoverage !== "indirect"
	) {
		return { needed: false }
	}
	if (params.rejected.length === 0) {
		return { needed: false }
	}
	const reasonCounts = new Map<string, number>()
	for (const r of params.rejected) {
		reasonCounts.set(r.reason, (reasonCounts.get(r.reason) ?? 0) + 1)
	}
	let dominantReason = ""
	let maxCount = 0
	for (const [reason, count] of reasonCounts) {
		if (count > maxCount) {
			dominantReason = reason
			maxCount = count
		}
	}
	if (dominantReason === "outside requested time range") {
		return {
			needed: true,
			correction: "time-range-widened-3x",
			reason: dominantReason,
		}
	}
	if (
		dominantReason === "missing exact evidence locator" ||
		dominantReason === "exact evidence requires user-authored or reference span"
	) {
		return {
			needed: true,
			correction: "hybrid-evidence-relaxed",
			reason: dominantReason,
		}
	}
	if (dominantReason === "missing timestamp for requested time range") {
		return {
			needed: true,
			correction: "time-range-widened-3x",
			reason: dominantReason,
		}
	}
	return { needed: false }
}

// ---------------------------------------------------------------------------
// Constraint relaxation fallback (pure function)
// ---------------------------------------------------------------------------

export function identifyRelaxableConstraint(
	rejected: RejectedResultSummary[],
): { constraint: string; action: string } | null {
	if (rejected.length === 0) {
		return null
	}
	const reasonCounts = new Map<string, number>()
	for (const r of rejected) {
		reasonCounts.set(r.reason, (reasonCounts.get(r.reason) ?? 0) + 1)
	}
	let dominantReason = ""
	let maxCount = 0
	for (const [reason, count] of reasonCounts) {
		if (count > maxCount) {
			dominantReason = reason
			maxCount = count
		}
	}
	if (
		dominantReason === "outside requested time range" ||
		dominantReason === "missing timestamp for requested time range"
	) {
		return { constraint: "timeRange", action: "removed-time-range" }
	}
	if (
		dominantReason === "missing exact evidence locator" ||
		dominantReason === "exact evidence requires user-authored or reference span"
	) {
		// RET-09 followup: the provenance-based rejection reason is the same
		// binding constraint as the locator-missing one — needExactEvidence.
		// Opt-in relaxation must arm for both, or results that carry locators
		// but no exact-capable provenance become un-relaxable.
		return {
			constraint: "needExactEvidence",
			action: "disabled-exact-evidence",
		}
	}
	return null
}

// ---------------------------------------------------------------------------
// MMR diversity scoring (pure function, uses Jaccard similarity on snippets)
// ---------------------------------------------------------------------------

function tokenize(text: string): Set<string> {
	return new Set(text.toLowerCase().split(/\s+/).filter(Boolean))
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	let intersection = 0
	for (const word of a) {
		if (b.has(word)) {
			intersection++
		}
	}
	const union = a.size + b.size - intersection
	return union === 0 ? 0 : intersection / union
}

// #40 ablation switches. Each named heuristic can be turned OFF through the
// same shipped code path (never a parallel benchmark scorer), so on/off
// recall deltas measure exactly what production would do. The env var is in
// the benchmark run identity's environmentKeys, so an ablated run hashes
// differently and can never masquerade as the shipped default.
export type ScoringAblationName = "classification-mmr"

export function isScoringHeuristicAblated(name: ScoringAblationName): boolean {
	const raw = process.env.MEMONGO_SCORING_ABLATION
	if (!raw) {
		return false
	}
	return raw
		.split(",")
		.map((token) => token.trim())
		.includes(name)
}

export function applyMMRReranking(params: {
	results: MemorySearchResult[]
	classification: MemorySearchClassification
}): {
	results: MemorySearchResult[]
	mmrApplied: boolean
	mmrLambda: number
} {
	const lambdaByClassification: Record<MemorySearchClassification, number> = {
		family: 0.3,
		comparison: 0.4,
		direct: 0.7,
		temporal: 0.7,
		scoped: 0.7,
		"multi-hop": 0.7,
	}
	const lambda = isScoringHeuristicAblated("classification-mmr")
		? 0.5
		: (lambdaByClassification[params.classification] ?? 0.5)

	if (params.results.length < 3) {
		return {
			results: params.results,
			mmrApplied: false,
			mmrLambda: lambda,
		}
	}

	const scores = params.results.map((r) => r.score)
	const minScore = Math.min(...scores)
	const maxScore = Math.max(...scores)
	const scoreRange = maxScore - minScore || 1

	const tokenSets = params.results.map((r) => tokenize(r.snippet))

	const selected: MemorySearchResult[] = [params.results[0]]
	const selectedTokens: Set<string>[] = [tokenSets[0]]
	const remaining = new Set(params.results.slice(1).map((_, i) => i + 1))

	while (remaining.size > 0) {
		let bestIdx = -1
		let bestScore = -Infinity

		for (const idx of remaining) {
			const normalizedRelevance =
				(params.results[idx].score - minScore) / scoreRange
			let maxSimilarity = 0
			for (const selTokens of selectedTokens) {
				const sim = jaccardSimilarity(tokenSets[idx], selTokens)
				if (sim > maxSimilarity) {
					maxSimilarity = sim
				}
			}
			const mmrScore =
				lambda * normalizedRelevance - (1 - lambda) * maxSimilarity
			if (mmrScore > bestScore) {
				bestScore = mmrScore
				bestIdx = idx
			}
		}

		if (bestIdx >= 0) {
			selected.push(params.results[bestIdx])
			selectedTokens.push(tokenSets[bestIdx])
			remaining.delete(bestIdx)
		} else {
			break
		}
	}

	return { results: selected, mmrApplied: true, mmrLambda: lambda }
}

export async function executeMongoSearchPlan(params: {
	request: MemorySearchRequest
	availablePaths: Set<
		| "active-critical"
		| "structured"
		| "raw-window"
		| "graph"
		| "hybrid"
		| "kb"
		| "episodic"
		| "procedural"
	>
	executePass: (input: {
		pass: number
		query: string
		availablePaths: Set<
			| "active-critical"
			| "structured"
			| "raw-window"
			| "graph"
			| "hybrid"
			| "kb"
			| "episodic"
			| "procedural"
		>
		timeRange?: MemorySearchExecutorTimeRange
	}) => Promise<{
		results: MemorySearchResult[]
		metadata: {
			plan: {
				paths: string[]
				confidence: "high" | "medium" | "low"
				reasoning: string
				constraints?: Record<string, unknown>
			}
			pathsExecuted: string[]
			resultsByPath: Record<string, number>
			reranked?: boolean
			queryRewritten?: boolean
			/** WS-11: present when admission control denied this pass. */
			throttled?: { retryAfterMs: number }
			/** RET-13: per-lane outcome ledger recorded by this pass. */
			laneOutcomes?: SearchLaneOutcome[]
			/** #101: this pass's outcome status. */
			outcomeStatus?: SearchOutcomeStatus
		}
	}>
	trustContext?: {
		now?: Date
		scope?: "session" | "user" | "agent" | "workspace" | "tenant" | "global"
		scopeRef?: string
	}
}): Promise<MemorySearchResponse> {
	const normalized = normalizeMemorySearchRequest(params.request)
	const classification = classifyExecutorSearch(normalized)
	const timeRange = resolveExecutorTimeRange(normalized)
	const passPlans = buildExecutorPasses(normalized, classification)
	const passes: Array<
		MemorySearchPass & {
			metadata: Pick<
				MemorySearchMetadata,
				| "pathsExecuted"
				| "resultsByPath"
				| "queryRewritten"
				| "reranked"
				| "plan"
				| "throttled"
				| "laneOutcomes"
				| "outcomeStatus"
			>
		}
	> = []
	const allRejected: RejectedResultSummary[] = []
	const acceptedById = new Map<string, MemorySearchResult>()
	const seenFollowUpKinds = new Set<string>()
	// A follow-up narrows the paths; it must not turn on a lane nobody named.
	const named: readonly string[] = namedSourcePreference(params.request) ?? []
	const followUpPaths = new Set(
		Array.from(params.availablePaths).filter(
			(path) =>
				(path !== "graph" && path !== "episodic") || named.includes(path),
		),
	)
	let lanesIncomplete = false
	const accept = (result: MemorySearchResult) => {
		const key = searchResultIdentity(result)
		const kept = acceptedById.get(key)
		if (!kept || result.score > kept.score) acceptedById.set(key, result)
	}
	const requestedLanes: RequestedLanes = new Map()
	const executePass: typeof params.executePass = async (input) => {
		const executed = await params.executePass(input)
		const lanes = requestedLanesByResults.get(executed.results) ?? []
		for (const [key, names] of lanes) {
			requestedLanes.set(
				key,
				new Set([...(requestedLanes.get(key) ?? []), ...names]),
			)
		}
		return executed
	}

	for (let passIndex = 0; passIndex < passPlans.length; passIndex++) {
		const passPlan = passPlans[passIndex]
		const passPaths = selectPassPaths({
			availablePaths: params.availablePaths,
			sourcePreference: normalized.sourcePreference,
			...(timeRange ? { timeRange } : {}),
			...(passPlan.preferredPaths
				? { preferredPaths: passPlan.preferredPaths }
				: {}),
		})
		const executed = await executePass({
			pass: passPlan.pass,
			query: passPlan.query,
			availablePaths: passPaths,
			...(timeRange ? { timeRange } : {}),
		})
		const filtered = applyHardConstraintRejections({
			results: executed.results,
			request: normalized,
			...(timeRange ? { timeRange } : {}),
		})
		allRejected.push(...filtered.rejected)
		for (const result of filtered.accepted) {
			accept(result)
		}
		passes.push({
			pass: passPlan.pass,
			query: passPlan.query,
			reason: passPlan.reason,
			pathsExecuted: executed.metadata.pathsExecuted,
			resultCount: filtered.accepted.length,
			queryRewritten: executed.metadata.queryRewritten === true,
			reranked: executed.metadata.reranked === true,
			metadata: {
				pathsExecuted: executed.metadata.pathsExecuted,
				resultsByPath: executed.metadata.resultsByPath,
				queryRewritten: executed.metadata.queryRewritten === true,
				reranked: executed.metadata.reranked === true,
				plan: {
					paths: executed.metadata.plan.paths,
					confidence: executed.metadata.plan.confidence,
					reasoning: executed.metadata.plan.reasoning,
					...(executed.metadata.plan.constraints
						? { constraints: executed.metadata.plan.constraints }
						: {}),
				},
				...(executed.metadata.throttled
					? { throttled: executed.metadata.throttled }
					: {}),
				// RET-13: the pass's per-lane outcome ledger rides into the
				// executor merge (concatenated across passes below).
				...(executed.metadata.laneOutcomes?.length
					? { laneOutcomes: executed.metadata.laneOutcomes }
					: {}),
				...(executed.metadata.outcomeStatus
					? { outcomeStatus: executed.metadata.outcomeStatus }
					: {}),
			},
		})

		// WS-11: admission denial ends the pass loop. A throttled pass
		// retrieved nothing by design — follow-up passes would only stack
		// more denied attempts on the same dry bucket and blur the outcome
		// with extra throttled telemetry.
		if (executed.metadata.throttled) {
			break
		}
		// #101 E3: a partial or failed pass is not a zero-hit verdict — no
		// follow-up or corrective pass may key on its missing results.
		if (
			executed.metadata.outcomeStatus &&
			executed.metadata.outcomeStatus !== "complete"
		) {
			lanesIncomplete = true
			break
		}

		const acceptedResults = Array.from(acceptedById.values())
		const trustedPassResults = annotateResultsWithTrust(acceptedResults, {
			now: params.trustContext?.now,
			scope: params.trustContext?.scope,
			scopeRef: params.trustContext?.scopeRef,
			sessionKey: normalized.conversationScope?.sessionKey,
		})
		const evidenceCoverage = computeEvidenceCoverage(acceptedResults)
		const trustSummary = summarizeTrust(trustedPassResults)
		const followUp =
			passPlans.length < normalized.maxPasses
				? planFollowUpPass({
						request: normalized,
						classification,
						availablePaths: followUpPaths,
						executedPaths: new Set(
							passes.flatMap((pass) => pass.pathsExecuted as RetrievalPath[]),
						),
						acceptedResults,
						evidenceCoverage,
						...(timeRange ? { timeRange } : {}),
						trustSummary,
						seenKinds: seenFollowUpKinds,
					})
				: null
		const shouldStop =
			acceptedResults.length > 0 &&
			(classification === "direct"
				? !normalized.needExactEvidence ||
					evidenceCoverage === "direct" ||
					evidenceCoverage === "partial"
				: classification === "family" || classification === "comparison"
					? acceptedResults.length >= Math.min(normalized.maxResults ?? 10, 3)
					: !normalized.needExactEvidence ||
						evidenceCoverage === "direct" ||
						evidenceCoverage === "partial")
		if (followUp) {
			seenFollowUpKinds.add(followUp.kind ?? followUp.reason)
			passPlans.push({
				...followUp,
				pass: passPlans.length + 1,
			})
			continue
		}
		if (shouldStop) {
			break
		}
	}

	let acceptedResults = Array.from(acceptedById.values())
	let trustedResults = annotateResultsWithTrust(acceptedResults, {
		now: params.trustContext?.now,
		scope: params.trustContext?.scope,
		scopeRef: params.trustContext?.scopeRef,
		sessionKey: normalized.conversationScope?.sessionKey,
	})
	let trustSummary = summarizeTrust(trustedResults)

	// --- CRAG corrective retrieval: if coverage is poor, try a corrective pass ---
	const correction = analyzeCorrectionNeeded({
		evidenceCoverage: computeEvidenceCoverage(acceptedResults),
		rejected: allRejected,
		passCount: passes.length,
		maxPasses: normalized.maxPasses,
	})
	// RET-01: when relaxation is armed (opted in, spare pass budget, dominant
	// relaxable constraint), the corrective widening pass cannot serve — its
	// outputs are re-validated against the ORIGINAL caller constraints below,
	// so an out-of-range fetch is rejected again. Running it would only
	// consume the very pass the relaxation fallback needs (observed live:
	// corrective starved relaxation at maxPasses 2). Skip it and let the
	// relaxation fallback take the budget. Without opt-in the corrective
	// machinery is unchanged.
	const relaxationArmed =
		normalized.allowConstraintRelaxation === true &&
		passes.length < normalized.maxPasses &&
		identifyRelaxableConstraint(allRejected) !== null
	if (
		correction.needed &&
		correction.correction &&
		!relaxationArmed &&
		!lanesIncomplete
	) {
		let correctiveTimeRange = timeRange
		if (correction.correction === "time-range-widened-3x" && timeRange) {
			const duration = timeRange.end.getTime() - timeRange.start.getTime()
			correctiveTimeRange = {
				start: new Date(timeRange.start.getTime() - duration),
				end: new Date(timeRange.end.getTime() + duration),
			}
		}
		const correctivePaths =
			correction.correction === "hybrid-evidence-relaxed"
				? new Set(["hybrid" as const, ...params.availablePaths])
				: params.availablePaths
		const corrExec = await executePass({
			pass: passes.length + 1,
			query: normalized.query,
			availablePaths: correctivePaths,
			...(correctiveTimeRange ? { timeRange: correctiveTimeRange } : {}),
		})
		// RET-01: a corrective pass broadens candidate RETRIEVAL only — a
		// wider fetch window can rescue in-range results that lane windows
		// crowded out, and hybrid+all-paths can surface more evidence-bearing
		// results. Outputs are always re-validated against the ORIGINAL
		// caller constraints (normalized request, original timeRange), so a
		// corrective pass can never admit out-of-contract results into the
		// final response. Removing a constraint outright is the opt-in
		// relaxation fallback below, not a correction.
		const corrFiltered = applyHardConstraintRejections({
			results: corrExec.results,
			request: normalized,
			...(timeRange ? { timeRange } : {}),
		})
		allRejected.push(...corrFiltered.rejected)
		for (const result of corrFiltered.accepted) {
			accept(result)
		}
		passes.push({
			pass: passes.length + 1,
			query: normalized.query,
			reason: `corrective: ${correction.correction}`,
			pathsExecuted: corrExec.metadata.pathsExecuted,
			resultCount: corrFiltered.accepted.length,
			queryRewritten: corrExec.metadata.queryRewritten === true,
			reranked: corrExec.metadata.reranked === true,
			correctionApplied: correction.correction,
			metadata: {
				pathsExecuted: corrExec.metadata.pathsExecuted,
				resultsByPath: corrExec.metadata.resultsByPath,
				queryRewritten: corrExec.metadata.queryRewritten === true,
				reranked: corrExec.metadata.reranked === true,
				plan: corrExec.metadata.plan,
				...(corrExec.metadata.throttled
					? { throttled: corrExec.metadata.throttled }
					: {}),
				...(corrExec.metadata.laneOutcomes?.length
					? { laneOutcomes: corrExec.metadata.laneOutcomes }
					: {}),
				...(corrExec.metadata.outcomeStatus
					? { outcomeStatus: corrExec.metadata.outcomeStatus }
					: {}),
			},
		})
		acceptedResults = Array.from(acceptedById.values())
		trustedResults = annotateResultsWithTrust(acceptedResults, {
			now: params.trustContext?.now,
			scope: params.trustContext?.scope,
			scopeRef: params.trustContext?.scopeRef,
			sessionKey: normalized.conversationScope?.sessionKey,
		})
		trustSummary = summarizeTrust(trustedResults)
	}

	// --- Constraint relaxation fallback (RET-01: opt-in only) ---
	// Explicit caller constraints are hard by default: an empty constrained
	// answer stays empty. The executor re-runs a pass with the dominant
	// constraint removed ONLY when the caller opted in via
	// allowConstraintRelaxation AND pass budget remains — every pass
	// (original, follow-up, corrective, relaxation) counts against maxPasses.
	let constraintRelaxations:
		| Array<{ constraint: string; action: string }>
		| undefined
	let withheldRelaxation: {
		constraint: string
		action: string
		reason: string
	} | null = null
	if (acceptedResults.length === 0 && allRejected.length > 0) {
		const relaxation = identifyRelaxableConstraint(allRejected)
		const relaxationAllowed =
			normalized.allowConstraintRelaxation === true &&
			passes.length < normalized.maxPasses
		if (relaxation && relaxationAllowed) {
			let relaxedRequest = normalized
			let relaxedTimeRange = timeRange
			if (relaxation.action === "removed-time-range") {
				relaxedTimeRange = undefined
			}
			if (relaxation.action === "disabled-exact-evidence") {
				relaxedRequest = {
					...normalized,
					needExactEvidence: false,
				}
			}
			const relaxExec = await executePass({
				pass: passes.length + 1,
				query: normalized.query,
				availablePaths: params.availablePaths,
				...(relaxedTimeRange ? { timeRange: relaxedTimeRange } : {}),
			})
			const relaxFiltered = applyHardConstraintRejections({
				results: relaxExec.results,
				request: relaxedRequest,
				...(relaxedTimeRange ? { timeRange: relaxedTimeRange } : {}),
			})
			for (const result of relaxFiltered.accepted) {
				accept(result)
			}
			passes.push({
				pass: passes.length + 1,
				query: normalized.query,
				reason: `relaxation: ${relaxation.action}`,
				pathsExecuted: relaxExec.metadata.pathsExecuted,
				resultCount: relaxFiltered.accepted.length,
				queryRewritten: relaxExec.metadata.queryRewritten === true,
				reranked: relaxExec.metadata.reranked === true,
				correctionApplied: `relaxation:${relaxation.action}`,
				metadata: {
					pathsExecuted: relaxExec.metadata.pathsExecuted,
					resultsByPath: relaxExec.metadata.resultsByPath,
					queryRewritten: relaxExec.metadata.queryRewritten === true,
					reranked: relaxExec.metadata.reranked === true,
					plan: relaxExec.metadata.plan,
					...(relaxExec.metadata.throttled
						? { throttled: relaxExec.metadata.throttled }
						: {}),
					...(relaxExec.metadata.laneOutcomes?.length
						? { laneOutcomes: relaxExec.metadata.laneOutcomes }
						: {}),
					...(relaxExec.metadata.outcomeStatus
						? { outcomeStatus: relaxExec.metadata.outcomeStatus }
						: {}),
				},
			})
			constraintRelaxations = [relaxation]
			acceptedResults = Array.from(acceptedById.values())
			trustedResults = annotateResultsWithTrust(acceptedResults, {
				now: params.trustContext?.now,
				scope: params.trustContext?.scope,
				scopeRef: params.trustContext?.scopeRef,
				sessionKey: normalized.conversationScope?.sessionKey,
			})
			trustSummary = summarizeTrust(trustedResults)
		} else if (relaxation) {
			// RET-01: a relaxable constraint was identified but the relaxation
			// pass did not run (not opted in, or no pass budget left). Record
			// it so the response can disclose the withheld relaxation instead
			// of returning a bare empty result.
			withheldRelaxation = {
				...relaxation,
				reason:
					normalized.allowConstraintRelaxation === true
						? "pass budget exhausted"
						: "constraint relaxation not enabled",
			}
		}
	}

	// RET-01: honest empty when a relaxable constraint was identified but
	// the relaxation pass was withheld. This branch fires before the generic
	// exact-evidence empty so the reason names the dominant rejecting
	// constraint and explains exactly why no relaxed results were served.
	if (withheldRelaxation && acceptedResults.length === 0) {
		const constraintDescription =
			withheldRelaxation.constraint === "timeRange"
				? "the requested time range"
				: "the exact-evidence requirement"
		const optInNote =
			withheldRelaxation.reason === "pass budget exhausted"
				? "the pass budget (maxPasses) was already exhausted"
				: "constraint relaxation is not enabled (opt in via searchConfig.allowConstraintRelaxation: true)"
		return buildNoDirectEvidenceResponse({
			request: normalized,
			classification,
			passes,
			resultsRejected: allRejected,
			reason: `All candidate results were rejected by ${constraintDescription}; the constraint was kept because ${optInNote}.`,
			trustSummary,
		})
	}

	if (normalized.needExactEvidence && acceptedResults.length === 0) {
		return buildNoDirectEvidenceResponse({
			request: normalized,
			classification,
			passes,
			resultsRejected: allRejected,
			reason: "No exact-evidence results survived the active constraints.",
			trustSummary,
		})
	}

	// --- MMR diversity scoring: reorder results for content diversity ---
	const mmr = applyMMRReranking({
		results: acceptedResults,
		classification,
	})
	const trustedMmrResults = annotateResultsWithTrust(mmr.results, {
		now: params.trustContext?.now,
		scope: params.trustContext?.scope,
		scopeRef: params.trustContext?.scopeRef,
		sessionKey: normalized.conversationScope?.sessionKey,
	})
	const trustRankedResults = rerankResultsByTrust(trustedMmrResults)
	trustSummary = summarizeTrust(trustRankedResults)
	const lowTrustAbstention = shouldAbstainForLowTrust({
		results: trustRankedResults,
		classification,
		request: normalized,
	})
	if (lowTrustAbstention) {
		return buildNoDirectEvidenceResponse({
			request: normalized,
			classification,
			passes,
			resultsRejected: allRejected,
			reason: lowTrustAbstention,
			trustSummary,
		})
	}

	// RET-04: the served response is capped to the caller's maxResults. The
	// full candidate pool stays internal for MMR and the low-trust
	// abstention check (trust rerank places high-trust results first, so
	// abstention on the pool implies abstention on the slice); the slice is
	// what the caller receives, so trustSummary and evidenceCoverage
	// describe the served results, not the internal pool.
	// The trust rerank reorders across kinds, so the cap is applied again.
	const ranked = limitNonTurns(trustRankedResults)
	const servedResults = keepRequestedPlaces({
		served: ranked.slice(0, normalized.maxResults),
		ranked,
		lanes: requestedLanes,
		maxResults: normalized.maxResults ?? ranked.length,
	})
	trustSummary = summarizeTrust(servedResults)

	return {
		results: servedResults,
		metadata: mergeMetadata({
			request: normalized,
			classification,
			passes,
			resultsRejected: allRejected,
			results: servedResults,
			constraintRelaxations,
			mmrApplied: mmr.mmrApplied,
			mmrLambda: mmr.mmrLambda,
			trustSummary,
		}),
	}
}
