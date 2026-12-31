import type {
	MemongoAddInput,
	MemongoAccessSummaryResponse,
	MemongoAccessTrendResponse,
	MemongoActiveSlateInput,
	MemongoConsolidateInput,
	MemongoConsolidateResponse,
	MemongoConversationImportInput,
	MemongoConversationImportResponse,
	MemongoConversationRecallInput,
	MemongoConversationRecallResponse,
	MemongoMemoryJob,
	MemongoMemoryJobStatus,
	MemongoMemoryJobType,
	MemongoContextBundleInput,
	MemongoDetailedStatusResponse,
	MemongoDiscoveryProjectionInput,
	MemongoEraseAgentResponse,
	MemongoEraseUserResponse,
	MemongoExtractInput,
	MemongoExtractResponse,
	MemongoQuarantinedMemory,
	MemongoQuarantineReviewReceipt,
	MemongoQuarantineStatus,
	MemongoLifecycleDeleteInput,
	MemongoMemoryFeedbackInput,
	MemongoLifecycleGetInput,
	MemongoLifecycleHistoryEntry,
	MemongoLifecycleHistoryInput,
	MemongoLifecycleItem,
	MemongoListFactsInput,
	MemongoUnconfirmedFact,
	MemongoLifecycleUpdateInput,
	MemongoNoveltyResponse,
	MemongoProbeEmbeddingResponse,
	MemongoProfileInput,
	MemongoProfileResponse,
	MemongoReadFileResponse,
	MemongoRelevanceExplainResponse,
	MemongoRelevanceReportResponse,
	MemongoRelevanceSampleRateResponse,
	MemongoProcedureOutcomeInput,
	MemongoRecallTrace,
	MemongoScanNoveltyInput,
	MemongoScope,
	MemongoSearchBarrierRequest,
	MemongoSearchBarrierResult,
	MemongoDegradation,
	MemongoSearchInput,
	MemongoSearchKBResponse,
	MemongoForgetResponse,
	MemongoMemoryIdsInput,
	MemongoRetractResponse,
	MemongoSearchLaneOutcome,
	MemongoCommitDetail,
	MemongoCommitState,
	MemongoSearchOutcomes,
	MemongoSyncCommit,
	MemongoSearchResponse,
	MemongoSectionFailure,
	SearchConfig,
	MemongoStatsResponse,
	MemongoStatusResponse,
	MemongoTraceChainInput,
	MemongoTraceChainResponse,
	MemongoSelfEditInput,
	MemongoSelfEditResponse,
	MemongoLifecycleMutationResult,
	MemongoWriteEventsResponse,
	MemongoUserId,
} from "./types.js"
import { normalizeUserId, UserIdentityError } from "@memongo/lib/user-identity"
import { bindUser } from "./identity.js"
import { MEMONGO_CLIENT_VERSION } from "./version.js"

export type MemongoClientOptions = {
	/** Memongo API base URL (e.g. http://127.0.0.1:3847). */
	baseUrl?: string
	/** Optional Bearer token; also reads `MEMONGO_API_KEY` when unset. */
	apiKey?: string
	/** Max retries for 429/503 (default 2). */
	maxRetries?: number
	/** Timeout of each attempt in ms (default 30_000); every retry starts it again. */
	timeoutMs?: number
	/**
	 * Limit in whole milliseconds for a full call: every attempt, its response body and the
	 * waits between retries. Unset by default. A retry whose wait would not fit
	 * is not made, and the call rejects with the server's last answer; an
	 * attempt still running at the limit rejects with a `TimeoutError`.
	 */
	totalTimeoutMs?: number
	/**
	 * When true, search/read calls resolve to a benign empty result instead of
	 * throwing on HTTP errors, timeouts, or network failures — so callers like
	 * prompt middleware can inject "no memory" instead of breaking the request.
	 * Strictly opt-in: the default (throwing `MemongoClientError`) is unchanged.
	 */
	silent?: boolean
	/**
	 * Pins this client to one user's memory. Every call is addressed to
	 * `user:<userId>`, and a call naming another user, agent, scope or ref, or
	 * one that no scope can limit, is refused before it is sent. It does not
	 * authenticate anyone: the server still checks the API key.
	 */
	userId?: MemongoUserId
}

/**
 * Parse the API's `{error:{code,message}}` envelope (P0.8). Returns undefined
 * fields for non-envelope bodies (plain text, proxies, older servers).
 */
function parseErrorEnvelope(body: string): {
	code?: string
	message?: string
	outcomes?: MemongoSearchOutcomes
	commitState?: MemongoCommitState
	commit?: MemongoCommitDetail
	ids?: string[]
} {
	try {
		const parsed = JSON.parse(body) as {
			error?: {
				code?: unknown
				message?: unknown
				commitState?: unknown
				commit?: unknown
				ids?: unknown
			}
			outcomes?: unknown
		}
		const err = parsed?.error
		if (err && typeof err === "object") {
			const outcomes = parseSearchOutcomes(parsed.outcomes)
			const commitState =
				typeof err.commitState === "string" &&
				COMMIT_STATES.has(err.commitState)
					? (err.commitState as MemongoCommitState)
					: undefined
			const commit = commitState ? parseCommitDetail(err.commit) : undefined
			return {
				code: typeof err.code === "string" ? err.code : undefined,
				message: typeof err.message === "string" ? err.message : undefined,
				...(outcomes ? { outcomes } : {}),
				...(commitState ? { commitState } : {}),
				...(commit ? { commit } : {}),
				...(Array.isArray(err.ids) &&
				err.ids.every((id): id is string => typeof id === "string")
					? { ids: err.ids }
					: {}),
			}
		}
	} catch {
		// Not a JSON envelope — fall through with empty fields.
	}
	return {}
}

const COMMIT_STATES: ReadonlySet<string> = new Set([
	"none",
	"committed",
	"unknown",
])
const RUN_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function commitCounts<K extends string>(
	source: unknown,
	keys: readonly K[],
): Record<K, number> | undefined {
	if (!source || typeof source !== "object") {
		return undefined
	}
	const out = {} as Record<K, number>
	for (const key of keys) {
		const value = (source as Record<string, unknown>)[key]
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < 0
		) {
			return undefined
		}
		out[key] = value
	}
	return out
}

/**
 * M2 review D3: accept a failed operation's `commit` detail only in its
 * documented shape, rebuilt from the documented fields. A malformed detail is
 * dropped, never partially trusted.
 */
function parseCommitDetail(value: unknown): MemongoCommitDetail | undefined {
	if (!value || typeof value !== "object") {
		return undefined
	}
	const record = value as Record<string, unknown>
	if (record.operation === "consolidate") {
		const work = commitCounts(record, [
			"eventsProcessed",
			"factsPromoted",
			"factsInferred",
			"factsMerged",
			"factsPruned",
		] as const)
		if (
			typeof record.runId !== "string" ||
			!RUN_ID_PATTERN.test(record.runId) ||
			!work
		) {
			return undefined
		}
		return { operation: "consolidate", runId: record.runId, ...work }
	}
	if (record.operation === "sync") {
		const fileSync = record.fileSync as Record<string, unknown> | undefined
		const failed = commitCounts(fileSync, ["filesFailed"] as const)
		if (!failed || typeof fileSync?.enumerationComplete !== "boolean") {
			return undefined
		}
		const detail: MemongoSyncCommit = {
			operation: "sync",
			fileSync: {
				filesFailed: failed.filesFailed,
				enumerationComplete: fileSync.enumerationComplete,
			},
		}
		if (record.kbImport === undefined) {
			return detail
		}
		const kbImport = commitCounts(record.kbImport, [
			"documentsProcessed",
			"chunksCreated",
			"skipped",
		] as const)
		return kbImport ? { ...detail, kbImport } : undefined
	}
	return undefined
}

const SEARCH_OUTCOME_STATUSES = new Set(["complete", "partial", "failed"])

/** #101: accept a search failure body's `outcomes` only in its documented shape. */
function parseSearchOutcomes(
	value: unknown,
): MemongoSearchOutcomes | undefined {
	if (!value || typeof value !== "object") {
		return undefined
	}
	const { status, lanes } = value as { status?: unknown; lanes?: unknown }
	if (
		typeof status !== "string" ||
		!SEARCH_OUTCOME_STATUSES.has(status) ||
		!Array.isArray(lanes) ||
		!lanes.every(
			(row) =>
				row !== null &&
				typeof row === "object" &&
				typeof (row as { lane?: unknown }).lane === "string" &&
				typeof (row as { stage?: unknown }).stage === "string" &&
				typeof (row as { outcome?: unknown }).outcome === "string",
		)
	) {
		return undefined
	}
	return {
		status: status as MemongoSearchOutcomes["status"],
		lanes: lanes as MemongoSearchLaneOutcome[],
	}
}

/** Thrown when the Memongo HTTP API returns a non-OK status. */
export class MemongoClientError extends Error {
	readonly status: number
	readonly body: string
	/** Deliberate error code from the API envelope (e.g. "VALIDATION_ERROR"). */
	readonly code?: string
	/** Human-readable message from the API envelope. */
	readonly apiMessage?: string
	/** #101: outcome summary of a failed search (503/500 search failure bodies). */
	readonly outcomes?: MemongoSearchOutcomes
	/**
	 * M2 review D3: what the failed operation had already committed. Absent
	 * when the API made no claim, which is not the same as `none`.
	 */
	readonly commitState?: MemongoCommitState
	/** M2 review D3: the bounded detail of the work known to be committed. */
	readonly commit?: MemongoCommitDetail
	/** A stale forget token: the ids to preview again. */
	readonly ids?: string[]

	constructor(status: number, body: string, message?: string) {
		const envelope = parseErrorEnvelope(body)
		super(
			message ??
				(envelope.message
					? `Memongo API ${status}${envelope.code ? ` ${envelope.code}` : ""}: ${envelope.message}`
					: // C-002: non-envelope bodies come from proxies and raw 500s
						// that can echo request content (queries, credentials).
						// The message stays structural; the raw body remains
						// available on the `body` property for programmatic use.
						body
						? `Memongo API ${status} (non-JSON body, ${body.length} bytes)`
						: `Memongo API ${status} (empty body)`),
		)
		this.name = "MemongoClientError"
		this.status = status
		this.body = body
		this.code = envelope.code
		this.apiMessage = envelope.message
		this.outcomes = envelope.outcomes
		this.commitState = envelope.commitState
		this.commit = envelope.commit
		this.ids = envelope.ids
	}
}

/** process.env is absent in browser/edge runtimes — guard every read. */
function readEnv(name: string): string | undefined {
	return typeof process !== "undefined" ? process.env?.[name] : undefined
}

function resolveBaseUrl(opts: MemongoClientOptions): string {
	const raw =
		opts.baseUrl ?? readEnv("MEMONGO_API_URL") ?? "http://127.0.0.1:3847"
	return raw.replace(/\/$/, "")
}

function resolveApiKey(opts: MemongoClientOptions): string | undefined {
	return opts.apiKey ?? readEnv("MEMONGO_API_KEY") ?? undefined
}

function shouldRetryStatus(status: number): boolean {
	return status === 429 || status === 503
}

/**
 * Hard ceiling for server-supplied Retry-After hints so a hostile or buggy
 * server cannot park the client for minutes.
 */
const MAX_RETRY_DELAY_MS = 10_000

/**
 * Read the Retry-After header (seconds or HTTP-date per RFC 9110), capped at
 * MAX_RETRY_DELAY_MS. Returns undefined when absent or unparseable.
 */
function retryAfterDelayMs(res: Response): number | undefined {
	const raw = res.headers.get("Retry-After")
	if (!raw) {
		return undefined
	}
	const seconds = Number(raw)
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
	}
	const dateMs = Date.parse(raw)
	if (!Number.isNaN(dateMs)) {
		return Math.min(Math.max(dateMs - Date.now(), 0), MAX_RETRY_DELAY_MS)
	}
	return undefined
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms))
}

/** Normalize a HeadersInit into a plain record for header inspection. */
function headersToRecord(
	headers: RequestInit["headers"],
): Record<string, string> {
	if (!headers) {
		return {}
	}
	if (headers instanceof Headers) {
		const out: Record<string, string> = {}
		headers.forEach((value, key) => {
			out[key] = value
		})
		return out
	}
	if (Array.isArray(headers)) {
		return Object.fromEntries(headers)
	}
	// The ambient HeadersInit record type allows string[] values; join them
	// the same way Headers would when flattening to a single value.
	const out: Record<string, string> = {}
	for (const [key, value] of Object.entries(headers)) {
		out[key] = typeof value === "string" ? value : [...value].join(", ")
	}
	return out
}

/**
 * WS-08 / C-011: a 429/503 retry is only safe when the request is
 * idempotent by construction — GET/HEAD (no side effects), or a POST that
 * carries an Idempotency-Key (the server replays return the original
 * receipt instead of writing twice). Retrying any other POST could
 * double-write memory, so those now fail fast with the server's error.
 */
function isRetrySafeRequest(
	method: string,
	headers: Record<string, string>,
): boolean {
	if (method === "GET" || method === "HEAD") {
		return true
	}
	return headers["Idempotency-Key"] !== undefined
}

function buildHeaders(
	opts: MemongoClientOptions,
	method: string,
): Record<string, string> {
	const key = resolveApiKey(opts)
	const headers: Record<string, string> = {
		// Version telemetry: lets the server log client/server version skew.
		"x-memongo-client-version": MEMONGO_CLIENT_VERSION,
	}
	if (key) {
		headers.Authorization = `Bearer ${key}`
	}
	if (method !== "GET" && method !== "HEAD") {
		headers["Content-Type"] = "application/json"
	}
	return headers
}

async function apiFetch<T>(
	opts: MemongoClientOptions,
	path: string,
	init: RequestInit,
	/** WS-08 / C-011: override for POSTs idempotent by construction. */
	retrySafeOverride?: boolean,
): Promise<T> {
	const url = `${resolveBaseUrl(opts)}${path}`
	const method = (init.method ?? "GET").toUpperCase()
	const maxRetries = opts.maxRetries ?? 2
	const timeoutMs = opts.timeoutMs ?? 30_000
	// Merge caller headers once so the retry-safety predicate and every
	// attempt see the exact same header set.
	const mergedHeaders = {
		...buildHeaders(opts, method),
		...headersToRecord(init.headers),
	}
	const retrySafe =
		retrySafeOverride ?? isRetrySafeRequest(method, mergedHeaders)
	const totalTimeoutMs = opts.totalTimeoutMs
	const deadline =
		totalTimeoutMs === undefined ? undefined : Date.now() + totalTimeoutMs
	const callSignals = [
		...(init.signal ? [init.signal] : []),
		...(totalTimeoutMs === undefined
			? []
			: [AbortSignal.timeout(totalTimeoutMs)]),
	]
	let attempt = 0
	for (;;) {
		const signal = AbortSignal.any([
			...callSignals,
			AbortSignal.timeout(timeoutMs),
		])
		const res = await fetch(url, {
			...init,
			signal,
			headers: mergedHeaders,
		})
		if (res.ok) {
			return (await res.json()) as T
		}
		const text = await res.text()
		// WS-08 / C-011: only retry idempotent-by-construction requests; a
		// non-idempotent POST fails fast so it can never double-write.
		if (retrySafe && shouldRetryStatus(res.status) && attempt < maxRetries) {
			attempt += 1
			// The server's Retry-After (set on 429) wins over local backoff, capped.
			const delayMs = retryAfterDelayMs(res) ?? 200 * attempt
			if (deadline === undefined || Date.now() + delayMs < deadline) {
				await sleep(delayMs)
				continue
			}
		}
		throw new MemongoClientError(res.status, text)
	}
}

async function apiPost<T>(
	opts: MemongoClientOptions,
	path: string,
	body: Record<string, unknown>,
	headers?: Record<string, string>,
	retrySafeOverride?: boolean,
): Promise<T> {
	return apiFetch<T>(
		opts,
		path,
		{
			method: "POST",
			body: JSON.stringify(
				bindUser(opts.userId as string | undefined, path, body),
			),
			...(headers ? { headers } : {}),
		},
		retrySafeOverride,
	)
}

/**
 * Stripe-style client-generated idempotency keys: opaque UUIDv4, generated
 * once per logical write and reused across every retry of that call so the
 * server can dedup instead of double-writing. WebCrypto first (Node 20+ and
 * every modern browser expose it); Math.random fallback only for exotic
 * runtimes where crypto is absent.
 */
function resolveIdempotencyKey(customId?: string, header = false): string {
	if (customId != null) {
		if (typeof customId !== "string" || !customId.trim()) {
			throw new TypeError("customId must be a non-empty string")
		}
		if (
			header &&
			(customId.includes("\u0000") ||
				customId.includes("\r") ||
				customId.includes("\n") ||
				/[\u0100-\uFFFF]/.test(customId))
		) {
			throw new TypeError(
				"customId must be a valid Idempotency-Key header value",
			)
		}
		return customId
	}
	if (globalThis.crypto?.randomUUID) {
		return globalThis.crypto.randomUUID()
	}
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
		const r = Math.floor(Math.random() * 16)
		return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16)
	})
}

async function apiGet<T>(
	opts: MemongoClientOptions,
	path: string,
	query: Record<string, unknown> = {},
): Promise<T> {
	const bound = bindUser(opts.userId as string | undefined, path, query)
	return apiFetch<T>(opts, `${path}${q(bound)}`, { method: "GET" })
}

function q(params: Record<string, unknown>): string {
	const p = new URLSearchParams()
	for (const [k, v] of Object.entries(params)) {
		if (v !== undefined && v !== "") {
			p.set(k, String(v))
		}
	}
	const s = p.toString()
	return s ? `?${s}` : ""
}

/** For calls whose types take no userId: an untyped one is refused, not lost. */
function passedUserId(input: object | undefined): unknown {
	return (input as { userId?: unknown } | undefined)?.userId
}

/** A single result from `searchDetailed`. */
export type MemongoSearchDetailedResult = {
	path: string
	startLine: number
	endLine: number
	score: number
	snippet: string
	source: string
	canonicalId?: string
	sessionId?: string
	timestamp?: string
	scope?: string
	scopeRef?: string
	/** Authoring role of the source turn (conversation and raw-window lanes). */
	role?: "user" | "assistant" | "system" | "tool"
	/** Who authored the underlying span, independent of the score. */
	derivation?:
		| "user"
		| "user-extracted"
		| "agent"
		| "derived"
		| "inferred"
		| "reference"
	state?: string
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
	sourceReliability?: number
	reinforcementCount?: number
	validFrom?: string
	validTo?: string
	reviewAt?: string
	lastConfirmedAt?: string
	trust?: {
		score: number
		confidence: "high" | "medium" | "low"
		exactness: "exact-id" | "exact-locator" | "approximate"
		freshness: "fresh" | "aging" | "stale" | "timeless" | "unknown"
		contradiction: "none" | "conflicted" | "invalidated"
		scopeMatch: "exact" | "partial" | "unknown" | "mismatch"
		provenance: "dense" | "partial" | "sparse" | "none"
		sourceDiversity: "single" | "multi"
		factors: string[]
	}
}

/** A single retrieval pass executed during search. */
export type MemongoSearchPass = {
	pass: number
	query: string
	reason: string
	pathsExecuted: string[]
	resultCount: number
	queryRewritten: boolean
	/** Always false: there is no reranker. */
	reranked: boolean
	correctionApplied?: string
}

/** Metadata returned by `searchDetailed`. */
export type MemongoSearchDetailedMetadata = {
	mode: string
	classification: string
	sourceOrder: string[]
	resolvedSearchConfig?: SearchConfig & {
		recipe:
			| "fast"
			| "hybrid"
			| "deep"
			| "temporal"
			| "chain-of-thought"
			| "custom"
		recallProfile: "latency" | "balanced" | "proof"
		maxResults: number
		searchMode: "auto" | "direct" | "agentic"
		maxPasses: number
		sourcePreference: string[]
		needExactEvidence: boolean
		allowConstraintRelaxation: boolean
		numCandidates: number
		fusionMethod: "scoreFusion" | "rankFusion"
		hybridMode: "hybrid" | "vector-only"
	}
	passes: MemongoSearchPass[]
	queriesTried: string[]
	constraintsApplied: string[]
	resultsRejected: Array<{
		canonicalId?: string
		path?: string
		source?: string
		reason: string
	}>
	evidenceCoverage: string
	pathsExecuted: string[]
	resultsByPath: Record<string, number>
	queryRewritten: boolean
	/** Always false: there is no reranker. */
	reranked: boolean
	noDirectEvidenceReason?: string
	constraintRelaxations?: Array<{ constraint: string; action: string }>
	mmrApplied?: boolean
	mmrLambda?: number
	/** Set when admission control denied a pass — empty results are throttling, not a retrieval verdict. */
	throttled?: { retryAfterMs: number }
	/** #101: value-free outcome rows across every pass (`pass` names the pass). */
	laneOutcomes?: MemongoSearchLaneOutcome[]
	/** #101: complete or partial on a 200; a failed search is a non-2xx. */
	outcomeStatus?: MemongoSearchOutcomes["status"]
	trustSummary?: {
		topScore: number | null
		topConfidence: "high" | "medium" | "low" | null
		averageScore: number | null
		distribution: Record<"high" | "medium" | "low", number>
		contradictionCount: number
		staleCount: number
		exactCount: number
		sourceDiversity: "single" | "multi" | "none"
	}
	plan?: { paths: string[]; confidence: string; reasoning: string }
}

/** Full response from `searchDetailed`. */
export type MemongoSearchDetailedResponse = {
	results: MemongoSearchDetailedResult[]
	metadata: MemongoSearchDetailedMetadata
	/** Present in silent mode when the call was swallowed (auth/throttle/unavailable). */
	degradation?: MemongoDegradation
}

export type MemongoActiveSlateItem = {
	kind: string
	source: string
	title: string
	summary: string
	path: string
	canonicalId?: string
	timestamp?: string
	scope?: string
	scopeRef?: string
	state?: string
	salience?: string
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
}

export type MemongoActiveSlateResponse = {
	agentId: string
	scope: string
	scopeRef: string
	items: MemongoActiveSlateItem[]
	metadata: {
		maxItems: number
		truncated: boolean
		partial: boolean
		/** M2 T8: typed rows for the lanes that failed while the rest answered. */
		failures?: MemongoSectionFailure[]
		countsByKind: Record<string, number>
		sourceCounts: Record<string, number>
	}
	hydratedAt: string
}

export type MemongoMemoryBlockLabel =
	"working-memory" | "decisions" | "preferences" | "todos" | "procedures"

export type MemongoMemoryBlock = {
	label: MemongoMemoryBlockLabel
	title: string
	content: string
	tokenBudget: number
	actualTokens: number
	sourcePaths: string[]
}

export type MemongoMemoryBlocksResponse = {
	blocks: MemongoMemoryBlock[]
	totalTokenBudget: number
	totalActualTokens: number
}

export type MemongoDiscoveryProjectionResponse = {
	kind: string
	query?: string
	title: string
	summary: string
	scope: string
	scopeRef: string
	sections: Array<{
		title: string
		summary: string
		evidence: Array<{
			title: string
			summary: string
			path: string
			source: string
			canonicalId?: string
			timestamp?: string
			scope?: string
			scopeRef?: string
			sourceEventIds?: string[]
		}>
	}>
	metadata: {
		partial: boolean
		/** M2 T8: typed rows for the sections that failed while the rest answered. */
		failures?: MemongoSectionFailure[]
		evidenceCount: number
		sourceCounts: Record<string, number>
		timeRange?: {
			label: string
			start: string
			end: string
		}
	}
	builtAt: string
}

export type MemongoContextBundleSectionItem = {
	title: string
	summary: string
	path?: string
	source?: string
	canonicalId?: string
	timestamp?: string
	scope?: string
	scopeRef?: string
	sourceEventIds?: string[]
	trust?: {
		score: number
		confidence: "high" | "medium" | "low"
		exactness: "exact-id" | "exact-locator" | "approximate"
		freshness: "fresh" | "aging" | "stale" | "timeless" | "unknown"
		contradiction: "none" | "conflicted" | "invalidated"
		scopeMatch: "exact" | "partial" | "unknown" | "mismatch"
		provenance: "dense" | "partial" | "sparse" | "none"
		sourceDiversity: "single" | "multi"
		factors: string[]
	}
	metadata?: Record<string, unknown>
}

export type MemongoContextBundleResponse = {
	agentId: string
	query?: string
	scope: string
	scopeRef: string
	sessionId?: string
	rendered: string
	sections: Array<{
		kind:
			| "active-slate"
			| "query-evidence"
			| "summary"
			| "recent-events"
			| "discovery-projection"
			| "profile"
		title: string
		summary?: string
		items: MemongoContextBundleSectionItem[]
		estimatedTokens: number
		truncated: boolean
		partial: boolean
	}>
	metadata: {
		tokenBudget: number
		estimatedTokensUsed: number
		partial: boolean
		/** M2 T8: typed rows for the sections that failed while the rest answered. */
		failures?: MemongoSectionFailure[]
		/** X-09: the query-evidence search lane outcomes. */
		laneOutcomes?: MemongoSearchLaneOutcome[]
		outcomeStatus?: MemongoSearchOutcomes["status"]
		/** Set when admission control denied the query-evidence search. */
		throttled?: { retryAfterMs: number }
		truncated: boolean
		pathsExecuted: string[]
		trustSummary?: {
			topScore: number | null
			topConfidence: "high" | "medium" | "low" | null
			averageScore: number | null
			distribution: Record<"high" | "medium" | "low", number>
			contradictionCount: number
			staleCount: number
			exactCount: number
			sourceDiversity: "single" | "multi" | "none"
		}
		sectionsIncluded: Array<
			| "active-slate"
			| "query-evidence"
			| "summary"
			| "recent-events"
			| "discovery-projection"
			| "profile"
		>
	}
	builtAt: string
	/** Present in silent mode when the call was swallowed (auth/throttle/unavailable). */
	degradation?: MemongoDegradation
}

/** One unreadable `state()` section with its typed reason (M2 T10, X-03). */
export type MemongoStateFailure = {
	section: "profile" | "blocks" | "bundle"
	reason:
		| "lane-unavailable"
		| "index-missing"
		| "index-not-ready"
		| "index-stale"
		| "index-unavailable"
		| "query-timeout"
		| "dependency-unavailable"
		| "query-error"
		| "internal-error"
		| "erasure-in-progress"
}

/**
 * A section that could not be read is absent and named in `failures`; it is
 * never an empty object that reads as a healthy empty section.
 */
export type MemongoStateResponse = {
	profile?: MemongoProfileResponse
	blocks?: MemongoMemoryBlocksResponse
	bundle?: MemongoContextBundleResponse
	partial?: true
	failures?: MemongoStateFailure[]
}

/** Metadata shell for a silent-mode empty `searchDetailed` response. */
const EMPTY_DETAILED_METADATA: MemongoSearchDetailedMetadata = {
	mode: "auto",
	classification: "none",
	sourceOrder: [],
	passes: [],
	queriesTried: [],
	constraintsApplied: [],
	resultsRejected: [],
	evidenceCoverage: "none",
	pathsExecuted: [],
	resultsByPath: {},
	queryRewritten: false,
	reranked: false,
}

/** Benign empty bundle for silent mode: `rendered: ""` injects nothing. */
function emptyContextBundle(
	input: MemongoContextBundleInput,
): MemongoContextBundleResponse {
	return {
		agentId: input.agentId ?? "",
		...(input.query ? { query: input.query } : {}),
		scope: input.scope ?? "agent",
		scopeRef: input.scopeRef ?? "",
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		rendered: "",
		sections: [],
		metadata: {
			tokenBudget: 0,
			estimatedTokensUsed: 0,
			partial: true,
			truncated: false,
			pathsExecuted: [],
			sectionsIncluded: [],
		},
		builtAt: new Date(0).toISOString(),
	}
}

/**
 * Classify a swallowed silent-mode failure into a distinguishable marker
 * (C-019): auth rejection vs throttling vs unavailability, so "the API
 * refused/failed" is never confused with "no memories found".
 */
function classifySilentFailure(err: unknown): MemongoDegradation {
	if (err instanceof MemongoClientError) {
		// #101: the API's code and a failed search's outcome summary survive
		// the swallow, so a silent empty still says why it is empty.
		const detail = {
			...(err.code ? { code: err.code } : {}),
			...(err.outcomes ? { outcomes: err.outcomes } : {}),
		}
		if (err.status === 401 || err.status === 403) {
			return { kind: "auth", status: err.status, ...detail }
		}
		if (err.status === 429) {
			return { kind: "throttled", status: 429, ...detail }
		}
		return { kind: "unavailable", status: err.status, ...detail }
	}
	// Network/timeout/abort: no HTTP status to report.
	return { kind: "unavailable" }
}

/** HTTP client for the supported Memongo API surface. */
export class MemongoClient {
	/** The pinned user, when this client has one. */
	readonly userId: string | undefined
	private readonly _opts: MemongoClientOptions

	constructor(opts: MemongoClientOptions = {}) {
		// A userId key with no value is a lost id, never an unpinned client.
		this.userId = "userId" in opts ? normalizeUserId(opts.userId) : undefined
		this._opts =
			this.userId === undefined ? opts : { ...opts, userId: this.userId }
	}

	/** This client pinned to one user; it cannot be re-pinned to another. */
	withUser(userId: MemongoUserId): MemongoClient {
		const id = normalizeUserId(userId)
		if (this.userId !== undefined && this.userId !== id) {
			throw new UserIdentityError("this client is pinned to another user")
		}
		return new MemongoClient({ ...this._opts, userId: id })
	}

	/**
	 * silent-mode wrapper: search/read calls degrade to `empty` on any failure
	 * (HTTP error, timeout, network). Writes never use this — a swallowed write
	 * would look like data loss that never happened.
	 *
	 * C-019: the swallowed failure is not silent — the returned empty carries a
	 * `degradation` marker (auth/throttled/unavailable) so callers and
	 * telemetry can tell "degraded" apart from "genuinely empty".
	 */
	private async _silently<T extends { degradation?: MemongoDegradation }>(
		empty: T,
		call: () => Promise<T>,
	): Promise<T> {
		if (!this._opts.silent) {
			return call()
		}
		try {
			return await call()
		} catch (err) {
			// A refused owner is the caller's mistake, not a degraded answer.
			if (err instanceof UserIdentityError) {
				throw err
			}
			return { ...empty, degradation: classifySilentFailure(err) }
		}
	}

	async add(input: MemongoAddInput): Promise<{
		ok: true
		eventId: string
		chunkCreated: boolean
		searchBarrier?: MemongoSearchBarrierResult
	}> {
		// One key per logical write, stable across this call's retries (P0.1).
		const idempotencyKey = resolveIdempotencyKey(input.customId, true)
		return apiPost(
			this._opts,
			"/v1/add",
			{
				content: input.content,
				agentId: input.agentId,
				userId: input.userId,
				containerTag: input.containerTag,
				sessionId: input.sessionId ?? input.containerTag,
				metadata: normalizeMetadata(input.metadata),
				entityContext: input.entityContext,
				scope: input.scope,
				scopeRef: input.scopeRef,
				customId: idempotencyKey,
				expiresAt: input.expiresAt,
				searchBarrier: input.searchBarrier,
			},
			{ "Idempotency-Key": idempotencyKey },
		)
	}

	async search(
		input: MemongoSearchInput & {
			agentId?: string
			minScore?: number
			sessionKey?: string
		},
	): Promise<MemongoSearchResponse> {
		return this._silently<MemongoSearchResponse>({ results: [] }, () =>
			apiPost(this._opts, "/v1/search", {
				query: input.query,
				agentId: input.agentId,
				userId: input.userId,
				limit: input.limit,
				minScore: input.minScore,
				containerTag: input.containerTag,
				sessionKey: input.sessionKey ?? input.containerTag,
				scope: input.scope,
				scopeRef: input.scopeRef,
			}),
		)
	}

	async searchDetailed(input: {
		query: string
		agentId?: string
		userId?: MemongoUserId
		scope?: MemongoScope
		scopeRef?: string
		limit?: number
		maxResults?: number
		minScore?: number
		searchMode?: "auto" | "direct" | "agentic"
		sourcePreference?: string[]
		timeRange?: { preset?: string; start?: string; end?: string }
		needExactEvidence?: boolean
		maxPasses?: number
		returnPlan?: boolean
		conversationScope?: { sessionKey?: string }
		structuredScope?: {
			type?: string
			state?: string | string[]
			salience?: string[]
		}
		referenceScope?: {
			source?: string
			category?: string
			tags?: string[]
		}
		proceduralScope?: { state?: string; intentTags?: string[] }
		searchConfig?: SearchConfig
		/** @deprecated This legacy alias is ignored by the canonical detailed search path. */
		containerTag?: string
	}): Promise<MemongoSearchDetailedResponse> {
		return this._silently<MemongoSearchDetailedResponse>(
			{ results: [], metadata: EMPTY_DETAILED_METADATA },
			() =>
				apiPost(this._opts, "/v1/search-detailed", {
					query: input.query,
					agentId: input.agentId,
					userId: input.userId,
					scope: input.scope,
					scopeRef: input.scopeRef,
					limit: input.limit,
					maxResults: input.maxResults,
					minScore: input.minScore,
					searchMode: input.searchMode,
					sourcePreference: input.sourcePreference,
					timeRange: input.timeRange,
					needExactEvidence: input.needExactEvidence,
					maxPasses: input.maxPasses,
					returnPlan: input.returnPlan,
					conversationScope: input.conversationScope,
					structuredScope: input.structuredScope,
					referenceScope: input.referenceScope,
					proceduralScope: input.proceduralScope,
					searchConfig: input.searchConfig,
				}),
		)
	}

	async searchKB(input: {
		query: string
		agentId?: string
		userId?: MemongoUserId
		scope?: MemongoScope
		scopeRef?: string
		limit?: number
		minScore?: number
		filter?: { tags?: string[]; category?: string; source?: string }
		/** Server-side fusion preference for the KB lane (P0.10). */
		fusionMethod?: "scoreFusion" | "rankFusion"
	}): Promise<MemongoSearchKBResponse> {
		return this._silently<MemongoSearchKBResponse>({ results: [] }, () =>
			apiPost(this._opts, "/v1/search-kb", {
				query: input.query,
				agentId: input.agentId,
				userId: input.userId,
				scope: input.scope,
				scopeRef: input.scopeRef,
				limit: input.limit,
				minScore: input.minScore,
				filter: input.filter,
				fusionMethod: input.fusionMethod,
			}),
		)
	}

	async recallConversation(
		input: MemongoConversationRecallInput,
	): Promise<MemongoConversationRecallResponse> {
		return this._silently<MemongoConversationRecallResponse>(
			{
				results: [],
				metadata: {
					totalMatched: 0,
					filtersApplied: [],
					searchMethod: "standard",
					durationMs: 0,
				},
			},
			() =>
				apiPost(
					this._opts,
					"/v1/recall-conversation",
					{
						query: input.query,
						sessionId: input.sessionId,
						roles: input.roles,
						startTime: input.startTime,
						endTime: input.endTime,
						asOf: input.asOf,
						timezone: input.timezone,
						includeToolMessages: input.includeToolMessages,
						limit: input.limit,
						agentId: input.agentId,
						userId: input.userId,
						scope: input.scope,
						scopeRef: input.scopeRef,
					},
					undefined,
					true,
				),
		)
	}

	/** Stored facts, newest first, each with its lifecycle handle. */
	async listFacts(input: MemongoListFactsInput = {}): Promise<{
		items: Extract<MemongoLifecycleItem, { family: "structured" }>[]
	}> {
		return this._listFacts("active", input)
	}

	/**
	 * Facts read in one message only. Nothing recalls them as facts. The list
	 * reads the newest 1,000 messages that hold one.
	 */
	async listUnconfirmedFacts(
		input: MemongoListFactsInput = {},
	): Promise<{ items: MemongoUnconfirmedFact[] }> {
		return this._listFacts("unconfirmed", input)
	}

	private async _listFacts<T>(
		state: "active" | "unconfirmed",
		input: MemongoListFactsInput,
	): Promise<T> {
		return apiPost(
			this._opts,
			"/v1/lifecycle/list",
			{
				agentId: input.agentId,
				userId: input.userId,
				scope: input.scope,
				scopeRef: input.scopeRef,
				state,
				limit: input.limit,
				offset: input.offset,
			},
			undefined,
			true,
		)
	}

	async getLifecycleItem(
		input: MemongoLifecycleGetInput,
	): Promise<MemongoLifecycleItem> {
		return apiPost(
			this._opts,
			"/v1/lifecycle/get",
			{ handle: input.handle, userId: input.userId },
			undefined,
			true,
		)
	}

	async updateLifecycleItem(
		input: MemongoLifecycleUpdateInput,
	): Promise<MemongoLifecycleMutationResult> {
		return apiPost(this._opts, "/v1/lifecycle/update", {
			handle: input.handle,
			userId: input.userId,
			patch: input.patch,
		})
	}

	async deleteLifecycleItem(
		input: MemongoLifecycleDeleteInput,
	): Promise<MemongoLifecycleItem> {
		return apiPost(this._opts, "/v1/lifecycle/delete", {
			handle: input.handle,
			userId: input.userId,
			invalidatedBy: input.invalidatedBy,
		})
	}

	/**
	 * Deletes memories for good, in two calls. Without `token` nothing is
	 * deleted and the answer is a preview; the same ids with its token delete
	 * them. A stale token throws with status 409.
	 */
	async forget(
		input: MemongoMemoryIdsInput & { token?: string },
	): Promise<MemongoForgetResponse> {
		return apiPost(this._opts, "/v1/forget", {
			ids: input.ids,
			token: input.token,
			agentId: input.agentId,
			userId: input.userId,
			scope: input.scope,
			scopeRef: input.scopeRef,
		})
	}

	/** Marks memories as no longer true. Their history stays. */
	async retract(input: MemongoMemoryIdsInput): Promise<MemongoRetractResponse> {
		return apiPost(this._opts, "/v1/retract", {
			ids: input.ids,
			agentId: input.agentId,
			userId: input.userId,
			scope: input.scope,
			scopeRef: input.scopeRef,
		})
	}

	async getLifecycleHistory(
		input: MemongoLifecycleHistoryInput,
	): Promise<MemongoLifecycleHistoryEntry[]> {
		return apiPost(
			this._opts,
			"/v1/lifecycle/history",
			{ handle: input.handle, userId: input.userId, limit: input.limit },
			undefined,
			true,
		)
	}

	async reportProcedureOutcome(
		input: MemongoProcedureOutcomeInput,
	): Promise<MemongoLifecycleItem> {
		return apiPost(this._opts, "/v1/procedures/outcome", {
			handle: input.handle,
			userId: input.userId,
			success: input.success,
			note: input.note,
			actorRole: input.actorRole,
		})
	}

	async applyMemoryFeedback(
		input: MemongoMemoryFeedbackInput,
	): Promise<MemongoLifecycleMutationResult> {
		return apiPost(this._opts, "/v1/memory/feedback", {
			handle: input.handle,
			userId: input.userId,
			signal: input.signal,
			...(input.signal === "correct" ? { patch: input.patch } : {}),
			...(input.signal === "irrelevant" && input.invalidatedBy
				? { invalidatedBy: input.invalidatedBy }
				: {}),
			note: input.note,
			actorRole: input.actorRole,
		})
	}

	async readFile(input: {
		relPath: string
		from?: number
		lines?: number
		agentId?: string
	}): Promise<MemongoReadFileResponse> {
		return this._silently<MemongoReadFileResponse>(
			{ text: "", path: input.relPath },
			() =>
				apiPost(this._opts, "/v1/read-file", {
					relPath: input.relPath,
					from: input.from,
					lines: input.lines,
					agentId: input.agentId,
					userId: passedUserId(input),
				}),
		)
	}

	async writeEvent(input: {
		role: "user" | "assistant" | "system" | "tool"
		body: string
		agentId?: string
		userId?: MemongoUserId
		sessionId?: string
		timestamp?: string
		validAt?: string
		invalidAt?: string
		metadata?: Record<string, unknown>
		scope?: MemongoScope
		scopeRef?: string
		/** Idempotency key; a UUIDv4 is generated when omitted. */
		customId?: string
		/** Absolute expiry instant (ISO 8601, must be future); P4.4.1 TTL. */
		expiresAt?: string
		searchBarrier?: MemongoSearchBarrierRequest
	}): Promise<{
		ok: true
		eventId: string
		chunkCreated: boolean
		searchBarrier?: MemongoSearchBarrierResult
	}> {
		// One key per logical write, stable across this call's retries (P0.1).
		const idempotencyKey = resolveIdempotencyKey(input.customId, true)
		return apiPost(
			this._opts,
			"/v1/write-event",
			{
				role: input.role,
				body: input.body,
				agentId: input.agentId,
				userId: input.userId,
				sessionId: input.sessionId,
				timestamp: input.timestamp,
				validAt: input.validAt,
				invalidAt: input.invalidAt,
				metadata: input.metadata,
				scope: input.scope,
				scopeRef: input.scopeRef,
				customId: idempotencyKey,
				expiresAt: input.expiresAt,
				searchBarrier: input.searchBarrier,
			},
			{ "Idempotency-Key": idempotencyKey },
		)
	}

	/**
	 * P3.9: bulk variant of writeEvent — one POST writes the whole batch
	 * through the server's amortized insertMany/bulkWrite path and returns
	 * per-item receipts mirroring the single-write receipt shape. Each item
	 * gets its own idempotency key (customId, or a generated UUIDv4 stable
	 * across this call's retries); a failed item never fails the batch.
	 */
	async writeEvents(input: {
		events: Array<{
			role: "user" | "assistant" | "system" | "tool"
			body: string
			sessionId?: string
			timestamp?: string
			validAt?: string
			invalidAt?: string
			metadata?: Record<string, unknown>
			scope?: MemongoScope
			scopeRef?: string
			userId?: MemongoUserId
			/** Per-item idempotency key; a UUIDv4 is generated when omitted. */
			customId?: string
			/** Absolute expiry instant (ISO 8601, must be future); P4.4.1 TTL. */
			expiresAt?: string
		}>
		agentId?: string
		userId?: MemongoUserId
	}): Promise<MemongoWriteEventsResponse> {
		return apiPost(
			this._opts,
			"/v1/write-events",
			{
				events: input.events.map((event) => ({
					role: event.role,
					body: event.body,
					sessionId: event.sessionId,
					timestamp: event.timestamp,
					validAt: event.validAt,
					invalidAt: event.invalidAt,
					metadata: event.metadata,
					scope: event.scope,
					scopeRef: event.scopeRef,
					userId: event.userId,
					customId: resolveIdempotencyKey(event.customId),
					expiresAt: event.expiresAt,
				})),
				agentId: input.agentId,
				userId: input.userId,
			},
			undefined,
			// WS-08 / C-011: the batch carries no Idempotency-Key header, but
			// every item carries its own key, and the server turns per-item
			// replays into receipt entries — a retried batch can never
			// double-write, so it stays retry-safe.
			true,
		)
	}

	async writeStructured(input: {
		entry: Record<string, unknown>
		agentId?: string
		userId?: MemongoUserId
		searchBarrier?: MemongoSearchBarrierRequest
	}): Promise<{
		upserted: boolean
		id: string
		/**
		 * True when the value was older than the current one: it is in history and
		 * the current value did not change.
		 */
		historyOnly?: boolean
		/** C-008: true when the write was quarantined pending human review. */
		quarantined?: boolean
		/** C-008: matched injection-pattern ids, present iff quarantined. */
		matchedPatterns?: string[]
		searchBarrier?: MemongoSearchBarrierResult
	}> {
		return apiPost(this._opts, "/v1/write-structured", {
			entry: input.entry,
			agentId: input.agentId,
			userId: input.userId,
			searchBarrier: input.searchBarrier,
		})
	}

	async writeProcedure(input: {
		entry: Record<string, unknown>
		agentId?: string
		userId?: MemongoUserId
		searchBarrier?: MemongoSearchBarrierRequest
	}): Promise<{
		upserted: boolean
		id: string
		/** True when the procedure waits for review; `id` is then the row to review. */
		quarantined?: boolean
		/** INJECTION_PATTERNS ids that matched, present when quarantined. */
		matchedPatterns?: string[]
		searchBarrier?: MemongoSearchBarrierResult
	}> {
		return apiPost(this._opts, "/v1/write-procedure", {
			entry: input.entry,
			agentId: input.agentId,
			userId: input.userId,
			searchBarrier: input.searchBarrier,
		})
	}

	async extract(input: MemongoExtractInput): Promise<MemongoExtractResponse> {
		return apiPost(this._opts, "/v1/extract", {
			eventId: input.eventId,
			agentId: input.agentId,
			userId: input.userId,
			scope: input.scope,
			scopeRef: input.scopeRef,
		})
	}

	async profile(
		input: MemongoProfileInput & {
			agentId?: string
			scopeRef?: string
			maxEntities?: number
			maxEpisodes?: number
			maxPerType?: number
			activityWindowMs?: number
		} = {},
	): Promise<MemongoProfileResponse> {
		return apiPost(
			this._opts,
			"/v1/profile",
			{
				agentId: input.agentId,
				userId: input.userId,
				containerTag: input.containerTag,
				scope: input.scope,
				scopeRef: input.scopeRef ?? input.containerTag,
				maxEntities: input.maxEntities,
				maxEpisodes: input.maxEpisodes,
				maxPerType: input.maxPerType,
				activityWindowMs: input.activityWindowMs,
			},
			undefined,
			true,
		)
	}

	async hydrateActiveSlate(
		input: MemongoActiveSlateInput = {},
	): Promise<MemongoActiveSlateResponse> {
		return apiPost(
			this._opts,
			"/v1/hydrate-active-slate",
			{
				agentId: input.agentId,
				userId: input.userId,
				scope: input.scope,
				scopeRef: input.scopeRef,
				maxItems: input.maxItems,
			},
			undefined,
			true,
		)
	}

	async state(
		input: MemongoActiveSlateInput = {},
	): Promise<MemongoStateResponse> {
		return apiGet(this._opts, "/v1/state", {
			agentId: input.agentId,
			userId: input.userId,
			scope: input.scope,
			scopeRef: input.scopeRef,
		})
	}

	async buildDiscoveryProjection(
		input: MemongoDiscoveryProjectionInput,
	): Promise<MemongoDiscoveryProjectionResponse> {
		return apiPost(this._opts, "/v1/discovery-projection", {
			agentId: input.agentId,
			userId: input.userId,
			kind: input.kind,
			query: input.query,
			scope: input.scope,
			scopeRef: input.scopeRef,
			maxItems: input.maxItems,
			timeRange: input.timeRange,
		})
	}

	async buildContextBundle(
		input: MemongoContextBundleInput = {},
	): Promise<MemongoContextBundleResponse> {
		return this._silently<MemongoContextBundleResponse>(
			emptyContextBundle(input),
			() =>
				apiPost(this._opts, "/v1/context-bundle", {
					agentId: input.agentId,
					userId: input.userId,
					query: input.query,
					scope: input.scope,
					scopeRef: input.scopeRef,
					sessionId: input.sessionId,
					tokenBudget: input.tokenBudget,
					maxActiveItems: input.maxActiveItems,
					maxEvidenceItems: input.maxEvidenceItems,
					maxRecentEvents: input.maxRecentEvents,
					includeDiscoveryProjection: input.includeDiscoveryProjection,
					discoveryKind: input.discoveryKind,
					includeProfile: input.includeProfile,
					timeRange: input.timeRange,
					mode: input.mode,
				}),
		)
	}

	async status(agentId?: string): Promise<MemongoStatusResponse> {
		return apiGet(this._opts, "/v1/status", { agentId })
	}

	async getDetailedStatus(
		agentId?: string,
	): Promise<MemongoDetailedStatusResponse> {
		return apiGet(this._opts, "/v1/status/detailed", { agentId })
	}

	async stats(agentId?: string): Promise<MemongoStatsResponse> {
		return apiGet(this._opts, "/v1/stats", { agentId })
	}

	async sync(input?: {
		agentId?: string
		reason?: string
		force?: boolean
	}): Promise<{ ok: true }> {
		return apiPost(this._opts, "/v1/sync", {
			agentId: input?.agentId,
			userId: passedUserId(input),
			reason: input?.reason,
			force: input?.force,
		})
	}

	/**
	 * C-003: irreversible tenant erasure. The literal `confirm: "erase"` is
	 * required — the API rejects anything else with a 400. `recovery:
	 * "takeover"` deliberately replaces the observed owner of an erasing
	 * gate (possibly still live or paused) and never begins a fresh erase;
	 * it conflicts on an open or absent gate or a raced finalize. Without
	 * it, an ordinary erase starts on an open or absent gate and conflicts
	 * with a typed 409 while an erasure is active; it never takes over.
	 */
	async eraseAgent(input: {
		confirm: "erase"
		agentId?: string
		recovery?: "takeover"
	}): Promise<MemongoEraseAgentResponse> {
		return apiPost(this._opts, "/v1/admin/erase", {
			confirm: input.confirm,
			agentId: input.agentId,
			userId: passedUserId(input),
			...(input.recovery !== undefined ? { recovery: input.recovery } : {}),
		})
	}

	/**
	 * Delete everything the server holds for one user of an agent.
	 * IRREVERSIBLE; the agent's other users keep their data. `userId` names
	 * the user to delete, not the caller, so a client pinned to a user refuses
	 * the call. A "partial" answer is finished by calling again, and
	 * `notReached` says what no erase deletes. Stop the user's writes and
	 * imports first.
	 */
	async eraseUser(input: {
		confirm: "erase-user"
		agentId: string
		userId: MemongoUserId
	}): Promise<MemongoEraseUserResponse> {
		return apiPost(this._opts, "/v1/admin/erase-user", {
			confirm: input.confirm,
			agentId: input.agentId,
			userId: input.userId,
		})
	}

	/**
	 * C-004: list quarantined memories (oldest first). Unset `status` lists
	 * every stage so a review surface can show decided history alongside the
	 * pending queue.
	 */
	async listQuarantined(input: {
		scope?: MemongoScope
		scopeRef?: string
		agentId?: string
		userId?: MemongoUserId
		status?: MemongoQuarantineStatus
		/** Selects one entry, and returns its text in full. */
		quarantineId?: string
		limit?: number
	}): Promise<MemongoQuarantinedMemory[]> {
		return apiGet(this._opts, "/v1/admin/quarantine", {
			agentId: input.agentId,
			userId: input.userId,
			scope: input.scope,
			scopeRef: input.scopeRef,
			status: input.status,
			quarantineId: input.quarantineId,
			limit: input.limit,
		})
	}

	/**
	 * C-004: overrule the injection classifier and store a quarantined fact,
	 * procedure or document. Irreversible for the entry (status flips to
	 * `promoted` and it leaves the TTL expiry index).
	 */
	async promoteQuarantined(input: {
		quarantineId: string
		agentId?: string
		reviewerId?: string
		reviewNotes?: string
	}): Promise<MemongoQuarantineReviewReceipt> {
		return apiPost(this._opts, "/v1/admin/quarantine/promote", {
			quarantineId: input.quarantineId,
			agentId: input.agentId,
			userId: passedUserId(input),
			reviewerId: input.reviewerId,
			reviewNotes: input.reviewNotes,
		})
	}

	/**
	 * C-004: discard a quarantined memory. The row is kept as audit trail;
	 * only unreviewed entries expire via the TTL index.
	 */
	async rejectQuarantined(input: {
		quarantineId: string
		agentId?: string
		reviewerId?: string
		reviewNotes?: string
	}): Promise<MemongoQuarantineReviewReceipt> {
		return apiPost(this._opts, "/v1/admin/quarantine/reject", {
			quarantineId: input.quarantineId,
			agentId: input.agentId,
			userId: passedUserId(input),
			reviewerId: input.reviewerId,
			reviewNotes: input.reviewNotes,
		})
	}

	async probeEmbedding(
		agentId?: string,
	): Promise<MemongoProbeEmbeddingResponse> {
		return apiGet(this._opts, "/v1/probes/embedding", { agentId })
	}

	async probeVector(agentId?: string): Promise<{ ok: boolean }> {
		return apiGet(this._opts, "/v1/probes/vector", { agentId })
	}

	async relevanceExplain(input: {
		query: string
		agentId?: string
		sourceScope?: "all" | "memory" | "kb" | "structured"
		sessionKey?: string
		maxResults?: number
		minScore?: number
		deep?: boolean
	}): Promise<MemongoRelevanceExplainResponse> {
		return apiPost(this._opts, "/v1/admin/relevance/explain", {
			query: input.query,
			agentId: input.agentId,
			userId: passedUserId(input),
			sourceScope: input.sourceScope,
			sessionKey: input.sessionKey,
			maxResults: input.maxResults,
			minScore: input.minScore,
			deep: input.deep,
		})
	}

	async importConversations(
		input: MemongoConversationImportInput,
	): Promise<MemongoConversationImportResponse> {
		return apiPost(this._opts, "/v1/import/conversations", {
			datasetPath: input.datasetPath,
			agentId: input.agentId,
			userId: input.userId,
			scope: input.scope,
			scopeRef: input.scopeRef,
			limitConversations: input.limitConversations,
			limitTurnsPerConversation: input.limitTurnsPerConversation,
		})
	}

	async relevanceReport(
		agentId?: string,
		windowMs?: number,
	): Promise<MemongoRelevanceReportResponse> {
		return apiGet(this._opts, "/v1/admin/relevance/report", {
			agentId,
			windowMs,
		})
	}

	async relevanceSampleRate(
		agentId?: string,
	): Promise<MemongoRelevanceSampleRateResponse> {
		return apiGet(this._opts, "/v1/admin/relevance/sample-rate", { agentId })
	}

	async accessTrends(input?: {
		agentId?: string
		collection?:
			| "events"
			| "structured_mem"
			| "procedures"
			| "episodes"
			| "entities"
			| "relations"
		memoryIds?: string[]
		windowDays?: number
		limit?: number
	}): Promise<MemongoAccessTrendResponse> {
		return apiGet(this._opts, "/v1/admin/access-trends", {
			agentId: input?.agentId,
			userId: passedUserId(input),
			collection: input?.collection,
			memoryIds: input?.memoryIds?.join(","),
			windowDays: input?.windowDays,
			limit: input?.limit,
		})
	}

	async accessSummaries(input: {
		agentId?: string
		collection:
			| "events"
			| "structured_mem"
			| "procedures"
			| "episodes"
			| "entities"
			| "relations"
		memoryIds: string[]
		windowDays?: number
	}): Promise<MemongoAccessSummaryResponse> {
		return apiGet(this._opts, "/v1/admin/access-summaries", {
			agentId: input.agentId,
			userId: passedUserId(input),
			collection: input.collection,
			memoryIds: input.memoryIds.join(","),
			windowDays: input.windowDays,
		})
	}

	async listRecallTraces(input?: {
		agentId?: string
		limit?: number
	}): Promise<MemongoRecallTrace[]> {
		return apiGet(this._opts, "/v1/admin/traces", {
			agentId: input?.agentId,
			userId: passedUserId(input),
			limit: input?.limit,
		})
	}

	async getRecallTrace(input: {
		traceId: string
		agentId?: string
	}): Promise<MemongoRecallTrace | null> {
		try {
			return await apiGet(
				this._opts,
				`/v1/admin/traces/${encodeURIComponent(input.traceId)}`,
				{ agentId: input.agentId, userId: passedUserId(input) },
			)
		} catch (err) {
			// Type says `| null` — honor it: 404 is "absent", not an exception.
			if (err instanceof MemongoClientError && err.status === 404) {
				return null
			}
			throw err
		}
	}

	async listJobs(input?: {
		agentId?: string
		status?: MemongoMemoryJobStatus
		limit?: number
		jobType?: MemongoMemoryJobType
	}): Promise<MemongoMemoryJob[]> {
		return apiGet(this._opts, "/v1/jobs", {
			agentId: input?.agentId,
			userId: passedUserId(input),
			status: input?.status,
			limit: input?.limit,
			jobType: input?.jobType,
		})
	}

	async getJob(input: {
		jobId: string
		agentId?: string
	}): Promise<MemongoMemoryJob | null> {
		try {
			return await apiGet(
				this._opts,
				`/v1/jobs/${encodeURIComponent(input.jobId)}`,
				{ agentId: input.agentId, userId: passedUserId(input) },
			)
		} catch (err) {
			// Type says `| null` — honor it: 404 is "absent", not an exception.
			if (err instanceof MemongoClientError && err.status === 404) {
				return null
			}
			throw err
		}
	}

	async traceChain(
		input: MemongoTraceChainInput,
	): Promise<MemongoTraceChainResponse> {
		return apiPost(this._opts, "/v1/chain-trace", {
			factId: input.factId,
			collection: input.collection,
			scope: input.scope,
			scopeRef: input.scopeRef,
			agentId: input.agentId,
			userId: input.userId,
			maxDepth: input.maxDepth,
		})
	}

	async scanNovelty(
		input?: MemongoScanNoveltyInput,
	): Promise<MemongoNoveltyResponse> {
		return apiPost(this._opts, "/v1/novelty-scan", {
			agentId: input?.agentId,
			userId: input?.userId,
			limit: input?.limit,
			scope: input?.scope,
			scopeRef: input?.scopeRef,
		})
	}

	async consolidate(
		input?: MemongoConsolidateInput,
	): Promise<MemongoConsolidateResponse> {
		return apiPost(this._opts, "/v1/consolidate", {
			agentId: input?.agentId,
			userId: input?.userId,
			maxEvents: input?.maxEvents,
			minCombinedScore: input?.minCombinedScore,
			llmDedup: input?.llmDedup,
			scope: input?.scope,
			scopeRef: input?.scopeRef,
		})
	}

	async selfEdit(
		input: MemongoSelfEditInput,
	): Promise<MemongoSelfEditResponse> {
		return apiPost(this._opts, "/v1/self-edit", {
			block: input.block,
			action: input.action,
			content: input.content,
			agentId: input.agentId,
			userId: passedUserId(input),
		})
	}
}

function normalizeMetadata(
	meta: MemongoAddInput["metadata"],
): Record<string, unknown> | undefined {
	if (!meta) {
		return undefined
	}
	const out: Record<string, unknown> = {}
	for (const [k, v] of Object.entries(meta)) {
		out[k] = v
	}
	return out
}
