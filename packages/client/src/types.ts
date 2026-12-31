/**
 * Request shapes for the Memongo HTTP API.
 * Runtime implementation lives in @memongo/memory-bridge.
 */

export type MemongoContainerTag = string

/** Your application's id for a user; a number must be an exact integer. */
export type MemongoUserId = string | number

/** Tenant-isolation scope understood by the API. */
export type MemongoScope =
	"session" | "user" | "agent" | "workspace" | "tenant" | "global"

/** #101: opt-in search visibility barrier on a write. */
export type MemongoSearchBarrierRequest = {
	/** Lower the 10000 ms default wait; the server clamps it to 1000-10000. */
	timeoutMs?: number
}

/** #101: the barrier outcome of a committed barrier write. */
export type MemongoSearchBarrierResult = {
	committed: true
	status: "searchable" | "not-yet-searchable" | "cancelled"
	reason?:
		| "timeout"
		| "projection-failed"
		| "probe-failed"
		| "cancelled"
		| "quarantined"
	targets: Array<{
		index: string
		status: "confirmed" | "pending" | "failed"
		attempts: number
	}>
}

export type MemongoAddInput = {
	content: string
	/** @deprecated Prefer `sessionId`. */
	containerTag?: MemongoContainerTag
	entityContext?: string
	customId?: string
	metadata?: Record<string, string | number | boolean | null>
	agentId?: string
	userId?: MemongoUserId
	sessionId?: string
	scope?: MemongoScope
	scopeRef?: string
	/** Absolute expiry instant (ISO 8601, must be future); P4.4.1 TTL. */
	expiresAt?: string
	searchBarrier?: MemongoSearchBarrierRequest
}

export type MemongoSearchInput = {
	query: string
	/** @deprecated Prefer `sessionKey`. */
	containerTag?: MemongoContainerTag
	limit?: number
	agentId?: string
	userId?: MemongoUserId
	minScore?: number
	sessionKey?: string
	scope?: MemongoScope
	scopeRef?: string
}

export type SearchConfig = {
	recipe?: "fast" | "hybrid" | "deep" | "temporal" | "chain-of-thought"
	recallProfile?: "latency" | "balanced" | "proof"
	maxResults?: number
	searchMode?: "auto" | "direct" | "agentic"
	maxPasses?: number
	sourcePreference?: Array<
		| "reference"
		| "conversation"
		| "structured"
		| "procedural"
		| "episodic"
		| "graph"
	>
	timeRange?: { preset?: string; start?: string; end?: string }
	needExactEvidence?: boolean
	/**
	 * A demand for a rerank stage. There is no reranker yet: `true` fails with
	 * 400 RERANK_UNSUPPORTED (rerank-unsupported); `false` is accepted. Native
	 * `$rerank` (Atlas only) is not implemented yet.
	 */
	rerank?: boolean
	/**
	 * Opt-in for the executor's constraint-relaxation fallback (RET-01).
	 * Default false: explicit constraints (timeRange, needExactEvidence)
	 * stay hard and an empty constrained answer stays empty.
	 */
	allowConstraintRelaxation?: boolean
	numCandidates?: number
	fusionMethod?: "scoreFusion" | "rankFusion"
	hybridMode?: "hybrid" | "vector-only"
}

export type MemongoConversationRecallInput = {
	scope?: MemongoScope
	scopeRef?: string
	query?: string
	sessionId?: string
	roles?: Array<"user" | "assistant" | "system" | "tool">
	startTime?: string
	endTime?: string
	asOf?: string
	timezone?: string
	includeToolMessages?: boolean
	limit?: number
	agentId?: string
	userId?: MemongoUserId
}

export type MemongoConversationImportInput = {
	datasetPath: string
	scope?: MemongoScope
	scopeRef?: string
	limitConversations?: number
	limitTurnsPerConversation?: number
	agentId?: string
	userId?: MemongoUserId
}

export type MemongoSourceAgent = {
	id: string
	name: string
	runId?: string
}

export type MemongoActorRole = "user" | "assistant" | "system"
export type MemongoMemoryFeedbackSignal = "confirm" | "correct" | "irrelevant"

export type MemongoLifecycleFamily = "structured" | "procedure"
export type MemongoLifecycleState = "active" | "invalidated" | "conflicted"
export type MemongoLifecycleHistoryKind = "revision" | "current"

type MemongoStableHandleBase = {
	family: MemongoLifecycleFamily
	id: string
	agentId: string
	scope: MemongoScope
	scopeRef: string
	revision: number
	state: MemongoLifecycleState
	validFrom?: string
	validTo?: string
	updatedAt?: string
}

export type MemongoStructuredStableHandle = MemongoStableHandleBase & {
	family: "structured"
	structured: {
		type: string
		key: string
	}
}

export type MemongoProcedureStableHandle = MemongoStableHandleBase & {
	family: "procedure"
	procedure: {
		procedureId: string
	}
}

export type MemongoStableHandle =
	MemongoStructuredStableHandle | MemongoProcedureStableHandle

export type MemongoLifecycleStructuredData = {
	type: string
	key: string
	value: string
	context?: string
	confidence?: number
	source?: string
	sessionId?: string
	tags?: string[]
	salience?: string
	temporalScope?: string
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
	sourceReliability?: number
	reinforcementCount?: number
	reviewAt?: string
	lastConfirmedAt?: string
	sourceAgent?: MemongoSourceAgent
	artifact?: Record<string, unknown>
}

export type MemongoLifecycleProcedureData = {
	procedureId: string
	name: string
	intentTags?: string[]
	triggerQueries?: string[]
	steps: string[]
	successSignals?: string[]
	confidence?: number
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
	successCount?: number
	failCount?: number
	lastSuccessAt?: string
	lastFailureAt?: string
	sourceAgent?: MemongoSourceAgent
}

export type MemongoLifecycleItem =
	| {
			family: "structured"
			handle: MemongoStructuredStableHandle
			data: MemongoLifecycleStructuredData
			createdAt?: string
			updatedAt?: string
	  }
	| {
			family: "procedure"
			handle: MemongoProcedureStableHandle
			data: MemongoLifecycleProcedureData
			createdAt?: string
			updatedAt?: string
	  }

export type MemongoLifecycleHistoryEntry = MemongoLifecycleItem & {
	historyKind: MemongoLifecycleHistoryKind
	supersededAt?: string
}

export type MemongoStructuredLifecyclePatch = Partial<
	Pick<
		MemongoLifecycleStructuredData,
		| "value"
		| "context"
		| "confidence"
		| "source"
		| "sessionId"
		| "tags"
		| "salience"
		| "temporalScope"
		| "provenance"
		| "sourceEventIds"
		| "sourceReliability"
		| "reviewAt"
		| "lastConfirmedAt"
		| "sourceAgent"
		| "artifact"
	> & { validTo: string }
>

export type MemongoProcedureLifecyclePatch = Partial<
	Pick<
		MemongoLifecycleProcedureData,
		| "name"
		| "intentTags"
		| "triggerQueries"
		| "steps"
		| "successSignals"
		| "confidence"
		| "provenance"
		| "sourceEventIds"
		| "sourceAgent"
	>
>

export type MemongoListFactsInput = {
	agentId?: string
	userId?: MemongoUserId
	scope?: MemongoScope
	scopeRef?: string
	/** 1 to 100; 50 when omitted. */
	limit?: number
	offset?: number
}

/**
 * A fact read in one user message that nothing has repeated or confirmed. Pass
 * it to `writeStructured` to keep it, with another value to correct it, or
 * with `state: "invalidated"` to reject it.
 */
export type MemongoUnconfirmedFact = {
	agentId: string
	scope: MemongoScope
	scopeRef: string
	type: "fact"
	key: string
	value: string
	validFrom: string
	/** The instant the statement stops holding, when the message gave one. */
	validTo?: string
	sourceEventIds: string[]
}

export type MemongoLifecycleGetInput = {
	handle: MemongoStableHandle
	userId?: MemongoUserId
}

export type MemongoLifecycleUpdateInput =
	| {
			handle: MemongoStructuredStableHandle
			userId?: MemongoUserId
			patch: MemongoStructuredLifecyclePatch
	  }
	| {
			handle: MemongoProcedureStableHandle
			userId?: MemongoUserId
			patch: MemongoProcedureLifecyclePatch
	  }

export type MemongoLifecycleDeleteInput = {
	handle: MemongoStableHandle
	userId?: MemongoUserId
	invalidatedBy?: Record<string, unknown>
}

export type MemongoLifecycleHistoryInput = {
	handle: MemongoStableHandle
	userId?: MemongoUserId
	limit?: number
}

export type MemongoProcedureOutcomeInput = {
	handle: MemongoProcedureStableHandle
	userId?: MemongoUserId
	success: boolean
	note?: string
	actorRole?: MemongoActorRole
}

export type MemongoMemoryFeedbackInput =
	| {
			handle: MemongoStructuredStableHandle
			userId?: MemongoUserId
			signal: "confirm"
			note?: string
			actorRole?: MemongoActorRole
	  }
	| {
			handle: MemongoStructuredStableHandle
			userId?: MemongoUserId
			signal: "correct"
			patch: MemongoStructuredLifecyclePatch
			note?: string
			actorRole?: MemongoActorRole
	  }
	| {
			handle: MemongoStructuredStableHandle
			userId?: MemongoUserId
			signal: "irrelevant"
			note?: string
			actorRole?: MemongoActorRole
			invalidatedBy?: Record<string, unknown>
	  }

export type MemongoProfileInput = {
	/** @deprecated Prefer `scopeRef`. */
	containerTag?: MemongoContainerTag
	agentId?: string
	userId?: MemongoUserId
	scope?: MemongoScope
	scopeRef?: string
	maxEntities?: number
	maxEpisodes?: number
}

export type MemongoActiveSlateInput = {
	agentId?: string
	userId?: MemongoUserId
	scope?: MemongoScope
	scopeRef?: string
	maxItems?: number
}

export type MemongoDiscoveryProjectionInput = {
	agentId?: string
	userId?: MemongoUserId
	kind: "entity-brief" | "topic-brief" | "what-changed" | "contradiction-report"
	query?: string
	scope?: MemongoScope
	scopeRef?: string
	maxItems?: number
	timeRange?: { preset?: string; start?: string; end?: string }
}

export type MemongoTraceChainInput = {
	factId: string
	collection: string
	scope?: MemongoScope
	scopeRef?: string
	agentId?: string
	userId?: MemongoUserId
	maxDepth?: number
}

export type MemongoScanNoveltyInput = {
	agentId?: string
	userId?: MemongoUserId
	limit?: number
	scope?: MemongoScope
	scopeRef?: string
}

export type MemongoConsolidateInput = {
	agentId?: string
	userId?: MemongoUserId
	maxEvents?: number
	minCombinedScore?: number
	llmDedup?: boolean
	scope?: MemongoScope
	scopeRef?: string
}

export type MemongoSelfEditInput = {
	block: "user" | "persona" | "instructions"
	action: "append" | "replace" | "prepend"
	content: string
	agentId?: string
}

export type MemongoSelfEditResponse = {
	upserted: boolean
	id: string
	/** C-008: true when the merged content was routed to memory_quarantine (202). */
	quarantined?: boolean
	matchedPatterns?: string[]
}

/** Quarantine disposition fields; a held lifecycle write has no updated item. */
export type MemongoQuarantineDisposition = {
	/** True when the write was held in memory_quarantine for review. */
	quarantined?: boolean
	/** Quarantine row id, when supplied by the server. */
	quarantineId?: string
	/** INJECTION_PATTERNS ids that matched, present when quarantined. */
	matchedPatterns?: string[]
}

export type MemongoLifecycleMutationResult =
	| (MemongoLifecycleItem & { quarantined?: false })
	| (MemongoQuarantineDisposition & {
			quarantined: true
			matchedPatterns: string[]
	  })

export type MemongoExtractInput = {
	eventId: string
	agentId?: string
	userId?: MemongoUserId
	scope?: MemongoScope
	scopeRef?: string
}

export type MemongoExtractResponse = {
	ok: true
	jobId: string
	scheduled: boolean
}

/**
 * P3.9 per-item receipt from /v1/write-events, mirroring the single-write
 * receipt shape. A failed item carries a stable code
 * (VALIDATION_ERROR | IDEMPOTENCY_CONFLICT | WRITE_ERROR) and never fails
 * its siblings.
 */
export type MemongoWriteEventReceipt =
	| { ok: true; eventId: string; chunkCreated: boolean; replayed?: boolean }
	| { ok: false; code: string; message: string }

export type MemongoWriteEventsResponse = {
	ok: true
	receipts: MemongoWriteEventReceipt[]
}

// ---------------------------------------------------------------------------
// Response types for typed client methods (JSON wire format — dates as strings)
// ---------------------------------------------------------------------------

export type MemongoReadFileResponse = {
	text: string
	path: string
	locator?: string
	source?: string
	sourceType?: string
	title?: string
	key?: string
	type?: string
	error?: string
	disabled?: boolean
	/** Present in silent mode when the call was swallowed (auth/throttle/unavailable). */
	degradation?: MemongoDegradation
}

export type MemongoStatusResponse = {
	/** Memongo release version of the responding server. */
	version?: string
	backend: "mongodb"
	provider: string
	model?: string
	requestedProvider?: string
	files?: number
	chunks?: number
	dirty?: boolean
	workspaceDir?: string
	sources?: string[]
	sourceCounts?: Array<{ source: string; files: number; chunks: number }>
	/** @deprecated Persisted search-result serving is disabled. */
	cache?: { enabled: boolean; entries?: number; maxEntries?: number }
	fts?: { enabled: boolean; available: boolean; error?: string }
	vector?: {
		enabled: boolean
		available?: boolean
		loadError?: string
		dims?: number
	}
	batch?: {
		enabled: boolean
		failures: number
		limit: number
		wait: boolean
		concurrency: number
		pollIntervalMs: number
		timeoutMs: number
		lastError?: string
		lastProvider?: string
	}
	custom?: Record<string, unknown> & { rerank?: MemongoRerankStatus }
}

/**
 * Rerank support reported by status. There is no reranker: the engine does not
 * implement native `$rerank` (Atlas only) yet and the server is not probed.
 */
export type MemongoRerankStatus = {
	nativeRerank: { engineSupport: boolean; serverSupport: boolean | "unknown" }
	lane: {
		outcome: MemongoSearchLaneOutcomeStatus
		reason: MemongoSearchOutcomeReason
	}
}

export type MemongoConversationRecallCitation = {
	eventId: string
	sessionId?: string
	role: "user" | "assistant" | "system" | "tool"
	timestamp: string
	sourceRef?: string
	preview: string
}

export type MemongoConversationRecallResult = {
	citation: MemongoConversationRecallCitation
	score?: number
	matchType: "filter" | "hybrid"
}

export type MemongoConversationRecallResponse = {
	results: MemongoConversationRecallResult[]
	metadata: {
		totalMatched: number
		queryUsed?: string
		filtersApplied: string[]
		searchMethod: "standard" | "hybrid"
		durationMs: number
	}
	/** Present in silent mode when the call was swallowed (auth/throttle/unavailable). */
	degradation?: MemongoDegradation
}

export type MemongoDetailedStatusResponse = {
	events: { count: number; latestTimestamp?: string }
	entities: { count: number }
	relations: { count: number }
	episodes: { count: number; latestTimestamp?: string }
	procedures: { count: number; latestTimestamp?: string }
	projectionLag: Record<string, number | null>
	projectionHealth: Record<
		string,
		| "ok"
		| "projection-behind"
		| "derived-product-unavailable"
		| "health-uncertain"
	>
	laneCoverage: Record<
		string,
		{ hasData: boolean; count: number; lastUpdated: string | null }
	>
	health: {
		overall: "ok" | "degraded" | "health-uncertain"
		retrieval: "ok" | "retrieval-degraded" | "health-uncertain"
		recentNoRelevantResults: boolean
		canonicalIngest: "ok" | "canonical-ingest-failed" | "health-uncertain"
		/** Whether every query used to assemble the status response succeeded. */
		dataCompleteness?: "complete" | "partial"
		/** Query labels whose values were replaced with safe fallbacks. */
		failedChecks?: string[]
		derivedProducts: Record<
			string,
			| "ok"
			| "projection-behind"
			| "derived-product-unavailable"
			| "health-uncertain"
		>
		diagnostics: string[]
	}
}

export type MemongoStatsResponse = {
	sources: Array<{
		source: string
		fileCount: number
		chunkCount: number
		lastSync: string | null
	}>
	totalFiles: number
	totalChunks: number
	embeddingCoverage: {
		withEmbedding: number
		withoutEmbedding: number
		unknown: number
		total: number
		coveragePercent: number | null
		basis: "stored-vector" | "search-index"
	}
	embeddingStatusCoverage: {
		total: number
		success: number
		failed: number
		pending: number
		unknown: number
		basis: "stored-vector" | "search-index"
	}
	staleFiles: string[]
	collectionSizes: { files: number; chunks: number }
	indexStats: Array<{
		collection: string
		name: string
		accesses: number
		since: string | null
	}>
}

export type MemongoProbeEmbeddingResponse = {
	ok: boolean
	error?: string
}

export type MemongoProfileResponse = {
	agentId: string
	scope: string
	scopeRef: string
	preferences: Array<{
		key: string
		value: string
		salience: string
		updatedAt: string
		validFrom?: string
	}>
	decisions: Array<{
		key: string
		value: string
		salience: string
		updatedAt: string
		validFrom?: string
	}>
	facts: Array<{
		key: string
		value: string
		salience: string
		updatedAt: string
		validFrom?: string
	}>
	todos: Array<{
		key: string
		value: string
		salience: string
		updatedAt: string
		validFrom?: string
	}>
	topEntities: Array<{ name: string; type: string; relationCount: number }>
	recentEpisodes: Array<{
		title: string
		summary: string
		type: string
		timeRange: { start: string; end: string }
	}>
	activityPatterns: {
		roleDistribution: Record<string, number>
		totalEvents: number
		lastActive: string | null
	}
	synthesizedAt: string
}

export type MemongoRelevanceExplainResponse = {
	runId?: string
	latencyMs: number
	sourceScope: string
	health: "ok" | "degraded" | "insufficient-data"
	fallbackPath?: string
	sampleRate: number
	artifacts: Array<{
		artifactType: string
		summary: Record<string, unknown>
		rawExplain?: unknown
		compression?: "none"
	}>
	results: Array<Record<string, unknown>>
}

export type MemongoRelevanceReportResponse = {
	health: "ok" | "degraded" | "insufficient-data"
	runs: number
	sampledRuns: number
	emptyRate: number
	avgTopScore: number
	fallbackRate: number
	lastRegressionAt?: string
	profileCapabilities: {
		textExplain: boolean
		vectorExplain: boolean
		fusionExplain: boolean
	}
}

export type MemongoRelevanceSampleRateResponse = {
	enabled: boolean
	current: number
	base: number
	max: number
	windowSize: number
	degradedSignals: number
}

export type MemongoConversationImportResponse = {
	datasetPath: string
	datasetName?: string
	datasetKind?: "generic"
	conversationsImported: number
	turnsImported: number
	skippedConversations: number
	failedLines: number
	failedTurns: number
	/** Servers before 2.2.4 omit the three rejection diagnostics. */
	rejectedTurns?: number
	rejectedConversations?: number
	rejections?: MemongoConversationImportRejection[]
	startedAt: string
	completedAt: string
}

/** Value-free pointer to a record the server's loader rejected; it was not written. */
export type MemongoConversationImportRejection = {
	/** 1-based physical line for JSONL input; null for a JSON document. */
	line: number | null
	conversationIndex: number
	/** null for a conversation-level rejection. */
	turnIndex: number | null
	reason:
		| "conversation-not-object"
		| "turns-not-array"
		| "no-valid-turns"
		| "turn-not-object"
		| "invalid-role"
		| "empty-body"
		| "invalid-timestamp"
}

export type MemongoEraseAgentResponse = {
	agentId: string
	status: "complete" | "partial"
	receipts: Array<{
		collection: string
		deleted: number
		error?: string
	}>
	mutationId?: string
	/** Set when the proof-of-erasure audit write failed (status is "partial"). */
	auditError?: string
	/**
	 * Id of this erasure run. Present whenever the attempt entered the
	 * erasure gate (begin or takeover succeeded); omitted on gate-entry
	 * failure, when nothing ran.
	 */
	runId?: string
	/**
	 * The gate state this attempt itself established: "open" after its own
	 * finalize reopened admission, "erasing" when an acknowledged fenced
	 * partial audit re-validated ownership. Omitted on ownership loss,
	 * finalize-indeterminate outcomes, gate-entry failure, and partials
	 * whose audit errored without confirming ownership — the receipt never
	 * asserts a gate state the attempt did not itself establish.
	 */
	gateState?: "open" | "erasing"
	/**
	 * Set when a fenced batch or the finalize owner validation observed a
	 * successor takeover; the attempt aborted terminally with no further
	 * deletes.
	 */
	ownershipLost?: true
	/**
	 * Set when the finalize transaction ended commit-ambiguous (the commit
	 * may have landed); no compensating reopen/reclose was attempted.
	 */
	finalizeIndeterminate?: true
	/** Echoes "takeover" when this request recovered a stuck erasure. */
	recovery?: "takeover"
	completedAt: string
}

export type MemongoEraseUserResponse = {
	agentId: string
	userId: string
	/** "partial" means call it again; only "complete" is finished. */
	status: "complete" | "partial"
	receipts: Array<{
		collection: string
		deleted: number
		error?: string
	}>
	/** Rows still there when they kept arriving through every pass. */
	remaining?: Array<{ collection: string; count: number }>
	/** The audit record; absent when the erase could not finish. */
	mutationId?: string
	/** What this erase cannot delete, in plain words. */
	notReached: string[]
	completedAt: string
}

// ---------------------------------------------------------------------------
// C-004 quarantine review (JSON wire format — dates as strings)
// ---------------------------------------------------------------------------

export type MemongoQuarantineStatus =
	"pending-review" | "promoting" | "promoted" | "rejected"

/** One memory_quarantine row as surfaced to a reviewer. */
export type MemongoQuarantinedMemory = {
	quarantineId: string
	agentId: string
	/** What the entry holds; absent means a fact. */
	kind?: "procedure" | "kb-document"
	scope?: string
	scopeRef?: string
	/** Every field a reviewer has to read. */
	content: string
	/** A long document was cut; list its quarantineId to read all of it. */
	truncated?: true
	/** Length of a held document's text. */
	contentLength?: number
	classification: string
	tier?: "pattern" | "llm"
	matchedPatterns: string[]
	status: MemongoQuarantineStatus
	createdAt: string
	reviewedAt?: string
	reviewerId?: string
	reviewNotes?: string
	sourceEventIds?: string[]
}

/** Receipt for a promote/reject decision. */
export type MemongoQuarantineReviewReceipt = {
	quarantineId: string
	agentId: string
	status: "promoted" | "rejected"
	reviewedAt: string
	reviewerId?: string
	reviewNotes?: string
	/** Id of the stored fact, procedure or document; promote only. */
	memoryId?: string
	/** The statement was filed in history; the current value did not change. */
	historyOnly?: true
	/** Rejection recovered a promotion claim; structured memory may remain. */
	memoryMayRemain?: true
	/** Audit record id in memory_mutations; absent when the audit write failed. */
	mutationId?: string
	/** Memory was written, but the quarantine row could not be finalized. */
	finalizeError?: string
	/** Audit write failed; the decision is durable on the row but unaudited. */
	auditError?: string
}

export type MemongoAccessTrendResponse = Array<{
	collection: string
	memoryId: string
	day: string
	count: number
	rolling7dCount: number
	lastAccessedAt?: string
}>

export type MemongoAccessSummaryResponse = Array<{
	collection: string
	memoryId: string
	accessCount: number
	lastAccessedAt?: string
}>

export type MemongoTraceChainResponse = {
	factId: string
	collection: string
	nodes: Array<{
		type: "event" | "fact" | "gap"
		id: string
		collection: string
		body?: string
		role?: string
		timestamp?: string
		depth: number
		reason?: string
	}>
	chainComplete: boolean
	maxDepthReached: boolean
	agentId: string
}

export type MemongoNoveltyResponse = {
	events: Array<{
		eventId: string
		body: string
		noveltyScore: number
		timestamp: string
		role: string
		nearestNeighborDistance: number
	}>
	scannedCount: number
	agentId: string
}

export type MemongoConsolidateResponse = {
	runId: string
	agentId: string
	eventsProcessed: number
	factsPromoted: number
	factsPruned: number
	conflictsResolved: number
	durationMs: number
	candidates: Array<{
		eventId: string
		body: string
		timestamp: string
		noveltyScore: number
		importanceDecay: number
		accessCount: number
		combinedScore: number
	}>
	orientStats?: {
		unprocessedCount: number
		byRole: Array<{ role: string; count: number }>
		topScopes: Array<{ scope: string; lastActivity: string }>
	}
	prunedCount?: number
}

export type MemongoRecallTrace = {
	traceId: string
	agentId: string
	/**
	 * RET-21: present only when the deployment's diagnostic privacy mode
	 * stores query text ("raw" verbatim, "redacted-hash" shape-preserving
	 * redaction); absent in "none" mode. Pre-policy traces keep the raw
	 * query they were written with.
	 */
	query?: string
	/** sha256 of the normalized query; present whenever query text is stored. */
	queryHash?: string
	/** RET-21: tenant-retention fields carried on every new trace. */
	scope?: "session" | "user" | "agent" | "workspace" | "tenant" | "global"
	scopeRef?: string
	timestamp: string
	lanesUsed?: string[]
	lanesSkipped?: string[]
	totalHits?: number
	latencyMs?: number
	hitsByLane?: Record<string, number>
	topHitIds?: string[]
	tokenBudgetUsed?: number
	bundleMode?: "full" | "wake-up"
}

export type MemongoMemoryJobStatus =
	"pending" | "running" | "completed" | "failed" | "cancelled"

export type MemongoMemoryJobType =
	"consolidation" | "extraction" | "import" | "materialization" | "enrichment"

export type MemongoMemoryJob = {
	jobId: string
	jobType: MemongoMemoryJobType
	agentId: string
	status: MemongoMemoryJobStatus
	createdAt: string
	startedAt?: string
	completedAt?: string
	error?: string
	inputCount?: number
	outputCount?: number
	durationMs?: number
	metadata?: Record<string, unknown>
}

/**
 * Why a response degraded instead of carrying real results (C-019).
 *
 * Two sources:
 * - server-sent markers on 200 responses (`kind: "throttled"` with the
 *   engine's `scope` and `retryAfterMs`) — budget exhaustion surfaced as a
 *   distinguishable outcome instead of empty results;
 * - client-classified markers in silent mode (`status` set) — a swallowed
 *   401/403/429/network failure is now distinguishable from "no memories".
 */
export type MemongoDegradation = {
	kind: "auth" | "throttled" | "unavailable"
	/** HTTP status when the client classified a failed call; absent on server-sent markers. */
	status?: number
	/** API error code of a swallowed failure (e.g. "SEARCH_LANES_UNAVAILABLE"), silent mode only. */
	code?: string
	/** Outcome summary of a swallowed failed search (#101), silent mode only. */
	outcomes?: MemongoSearchOutcomes
	/** Engine lane or pass that was skipped, for server-sent throttling markers. */
	scope?: string
	/** Milliseconds to wait before retrying, for server-sent throttling markers. */
	retryAfterMs?: number
}

/** #101: per-row search outcome; `failed` and `budget-denied` rows name a bounded reason. */
export type MemongoSearchLaneOutcomeStatus =
	"ok" | "ok-empty" | "not-applicable" | "failed" | "budget-denied"

/** #101: the bounded reason vocabulary. Values never carry query, body or provider text. */
export type MemongoSearchOutcomeReason =
	| "zero-hits"
	| "not-planned"
	| "capability-absent"
	| "query-shape"
	| "no-candidates"
	| "mode-disabled"
	| "source-disabled"
	| "empty-query"
	| "lane-unavailable"
	| "index-missing"
	| "index-not-ready"
	| "index-stale"
	| "index-unavailable"
	| "query-timeout"
	| "dependency-unavailable"
	| "query-error"
	| "internal-error"
	| "rerank-unsupported"
	| "budget-aggregations"
	| "budget-embeds"
	| "budget-deadline"
	| "budget-reservation"

/** #101: one value-free row per search lane, tier or phase. */
export type MemongoSearchLaneOutcome = {
	lane: string
	stage: string
	outcome: MemongoSearchLaneOutcomeStatus
	reason?: MemongoSearchOutcomeReason
	resultCount?: number
	/** Retrieval pass index, on searchDetailed rows. */
	pass?: number
}

/** #101: complete (no failure), partial (some lanes failed) or failed (non-2xx). */
export type MemongoSearchOutcomeStatus = "complete" | "partial" | "failed"

/**
 * M2 T8 (#117): one typed row per failed section of an active slate, a
 * discovery projection or a context bundle. Enum values only. A section that
 * failed is a row here, never an empty section; nested rows read `parent:child`.
 */
export type MemongoSectionFailure = {
	section: string
	stage: string
	outcome: "failed" | "budget-denied"
	reason: MemongoSearchOutcomeReason
}

/** #101: a search call's outcome summary. */
export type MemongoSearchOutcomes = {
	status: MemongoSearchOutcomeStatus
	lanes: MemongoSearchLaneOutcome[]
}

/**
 * M2 review D3: what a failed operation had already committed.
 * - `none`: the operation knows none of its data writes committed. A
 *   consolidation run's own run-record row is not counted; `commit.runId` names it.
 * - `committed`: known committed effects, listed in the detail; the operation
 *   as a whole did not complete.
 * - `unknown`: an uncertain commit outcome. Neither committed nor rolled back
 *   is claimed, and the detail lists only what is known to be committed.
 * An error without a state makes no claim; it is not a statement that nothing
 * committed.
 */
export type MemongoCommitState = "none" | "committed" | "unknown"

/** A failed `sync` whose file-sync phase ran to the end before the KB refresh failed. */
export type MemongoSyncCommit = {
	operation: "sync"
	/** What the file-sync phase left undone: failed files, an incomplete enumeration. */
	fileSync: { filesFailed: number; enumerationComplete: boolean }
	/**
	 * The KB import's acknowledged counts. Present only when the import
	 * produced them; absent means not known, never zero.
	 */
	kbImport?: {
		documentsProcessed: number
		chunksCreated: number
		skipped: number
	}
}

/** A failed consolidation run: its identity and the work it acknowledged before it failed. */
export type MemongoConsolidateCommit = {
	operation: "consolidate"
	runId: string
	eventsProcessed: number
	factsPromoted: number
	factsInferred: number
	factsMerged: number
	factsPruned: number
}

export type MemongoCommitDetail = MemongoSyncCommit | MemongoConsolidateCommit

export type MemongoSearchKBResponse = {
	results: Array<{
		path: string
		startLine: number
		endLine: number
		score: number
		snippet: string
		source: string
		canonicalId?: string
		timestamp?: string
		scope?: string
		scopeRef?: string
		/** Knowledge-base hits are reference material, so they carry no role. */
		derivation?: "reference"
	}>
	/** Present when the vector lane was skipped (throttling), not when results are genuinely empty. */
	degradation?: MemongoDegradation
	/** #101: this call's outcome summary (complete or partial on a 200). */
	outcomes?: MemongoSearchOutcomes
}

export type MemongoSearchResponse = {
	results: Array<{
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
	}>
	/**
	 * Present when the call degraded: server-sent throttling marker, or
	 * (silent mode) a swallowed auth/throttle/unavailable failure. Absent on
	 * genuine empty results.
	 */
	degradation?: MemongoDegradation
	/** #101: this call's outcome summary (complete or partial on a 200). */
	outcomes?: MemongoSearchOutcomes
}

export type MemongoContextBundleInput = {
	agentId?: string
	userId?: MemongoUserId
	query?: string
	scope?: MemongoScope
	scopeRef?: string
	sessionId?: string
	/** Estimated tokens for the rendered bundle, at most 16,000. Default: 4,000 with a query, 450 without one, 250 in wake-up mode. */
	tokenBudget?: number
	maxActiveItems?: number
	/** Search hits to show, at most 50. Default: as many as the budget holds. */
	maxEvidenceItems?: number
	maxRecentEvents?: number
	includeDiscoveryProjection?: boolean
	discoveryKind?:
		| "entity-brief"
		| "topic-brief"
		| "what-changed"
		| "contradiction-report"
	includeProfile?: boolean
	timeRange?: { preset?: string; start?: string; end?: string }
	/** "wake-up" returns a compact 250-token projection for session start. Default: "full". */
	mode?: "full" | "wake-up"
}

/** What `forget` and `retract` take: ids as search results and context show them. */
export type MemongoMemoryIdsInput = {
	ids: string[]
	agentId?: string
	userId?: MemongoUserId
	scope?: MemongoScope
	scopeRef?: string
}

export type MemongoForgetItem = {
	id: string
	kind: "message" | "fact" | "procedure" | "quarantine" | "episode" | "derived"
	text: string
	reason: string
}

/** A copy of a forgotten text that no id names, or a row left in place. */
export type MemongoForgetUnverified = {
	collection: string
	id?: string
	reason: string
}

export type MemongoForgetResponse =
	| {
			/** Nothing was deleted. Send the same ids with `token` to delete. */
			kind: "preview"
			items: MemongoForgetItem[]
			related: MemongoForgetItem[]
			moreRelated: boolean
			unverified: MemongoForgetUnverified[]
			missing: string[]
			token: string
	  }
	| {
			kind: "forgotten"
			forgotten: string[]
			missing: string[]
			related: MemongoForgetItem[]
			moreRelated: boolean
			unverified: MemongoForgetUnverified[]
	  }

export type MemongoRetractResponse = {
	retracted: string[]
	missing: string[]
}
