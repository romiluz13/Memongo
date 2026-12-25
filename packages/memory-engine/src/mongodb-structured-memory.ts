import { createHash, randomUUID } from "node:crypto"
import type {
	ClientSession,
	Collection,
	Db,
	Document,
	MongoClient,
} from "mongodb"
import { BSON, MongoServerError } from "mongodb"
import {
	type MemoryMongoDBEmbeddingMode,
	type MemoryMongoDBQueryEmbeddingModel,
	type MemoryScope,
	createSubsystemLogger,
} from "@memongo/lib"
import { isDuplicateKeyError } from "./internal.js"
import {
	ErasureGateConflictError,
	withFencedWrite,
	type AdmissionToken,
} from "./mongodb-write-fence.js"
import {
	recordEmbeddingSpend,
	recordEmbeddingSpendInSession,
} from "./mongodb-cost-ledger.js"
import type { EmbeddingStatus } from "./mongodb-embedding-retry.js"
import { classifyInjection } from "./mongodb-injection-classifier.js"
import { bestEffort } from "./best-effort.js"
import { recordMutation, type MutationMeta } from "./mongodb-mutations.js"
import { invalidateQueryCache } from "./mongodb-query-cache.js"
import { summarizeExplain } from "./mongodb-relevance.js"
import type { DetectedCapabilities } from "./mongodb-schema.js"
import {
	memoryQuarantineCollection,
	structuredMemCollection,
	structuredMemRevisionsCollection,
} from "./mongodb-schema.js"
import { resolveScopeRef } from "./mongodb-scope.js"
import {
	atlasSearchClausePath,
	buildVectorSearchStage,
	freshnessRevalidationStages,
	isTextSearchTierAvailable,
	MONGODB_MAX_NUM_CANDIDATES,
	reportExplainFailure,
	runSearchAggregateWithRetry,
	type SearchExplainOptions,
	splitAtlasSearchFilter,
} from "./mongodb-search.js"
import {
	buildCurrentValidityClause,
	buildUnexpiredClause,
	mergeQueryClauses,
	resolveTemporalAsOf,
	resolveWriteExpiresAt,
	type MemoryTtlSettings,
} from "./mongodb-temporal.js"
import {
	MAJORITY_TRANSACTION_OPTIONS,
	typedTransactionError,
} from "./mongodb-transactions.js"
import type {
	MemoryActorRole,
	MemoryFeedbackSignal,
	MemoryLifecycleItem,
	MemorySearchResult,
	MemorySourceAgent,
	MemoryStructuredStableHandle,
} from "./types.js"
import {
	SearchLaneUnavailableError,
	type SearchTierOutcomeSink,
	toTypedSearchError,
} from "./search-outcomes.js"

const log = createSubsystemLogger("memory:mongodb:structured")

// Token-mapped filter paths of the structured_mem_text Search index.
const STRUCTURED_TEXT_FILTER_PATHS = new Set([
	"type",
	"tags",
	"agentId",
	"scope",
	"scopeRef",
	"state",
	"salience",
	"temporalScope",
])

// ---------------------------------------------------------------------------
// Concurrency errors (P2.5)
// ---------------------------------------------------------------------------

/**
 * Compare-and-swap race: another writer bumped the document revision between
 * our read and our update. This is TRANSIENT — retrying against a fresh read
 * converges — so the error carries the driver's TransientTransactionError
 * label, letting `withTransaction` retry the whole callback when the write
 * runs inside a transaction. Sessionless callers retry internally
 * (see persistWithRevisionCasRetry).
 */
export class StructuredMemoryRevisionConflictError extends MongoServerError {
	constructor(message: string) {
		super({ message })
		this.addErrorLabel("TransientTransactionError")
		// MongoServerError exposes `name` via a prototype getter — a plain
		// assignment throws in strict mode, so shadow it with an own property.
		Object.defineProperty(this, "name", {
			value: "StructuredMemoryRevisionConflictError",
			configurable: true,
			writable: true,
		})
	}
}

/**
 * A lifecycle handle is a point-in-time reference: it pins the revision and
 * state the caller last observed. Applying a stale handle (older revision) or
 * any update to an invalidated record is a PERMANENT conflict — retrying
 * cannot help — so this error is deliberately not transaction-retryable.
 */
export class MemoryLifecycleConflictError extends Error {
	readonly reason: "stale-revision" | "invalidated"
	readonly expectedRevision?: number
	readonly actualRevision?: number

	constructor(params: {
		reason: "stale-revision" | "invalidated"
		expectedRevision?: number
		actualRevision?: number
	}) {
		super(
			params.reason === "invalidated"
				? "memory handle targets an invalidated record; refusing to apply the update"
				: `memory handle revision ${params.expectedRevision} is stale; current revision is ${params.actualRevision}`,
		)
		this.name = "MemoryLifecycleConflictError"
		this.reason = params.reason
		if (params.expectedRevision !== undefined) {
			this.expectedRevision = params.expectedRevision
		}
		if (params.actualRevision !== undefined) {
			this.actualRevision = params.actualRevision
		}
	}
}

/**
 * C-008: a lifecycle patch's merged entry tripped the tier-1 injection
 * classifier. The patch content was routed to memory_quarantine for review
 * instead of being applied — callers must treat the patch as NOT applied
 * (the canonical document is unchanged).
 */
export class MemoryQuarantinedWriteError extends Error {
	readonly quarantineId: string
	readonly matchedPatterns: string[]

	constructor(quarantineId: string, matchedPatterns: string[]) {
		super(
			`write quarantined pending review: content matched injection patterns [${matchedPatterns.join(", ")}]`,
		)
		this.name = "MemoryQuarantinedWriteError"
		this.quarantineId = quarantineId
		this.matchedPatterns = matchedPatterns
	}
}

/** A handle revision is enforced only when it is a real observed revision. */
function enforceableHandleRevision(revision: number): boolean {
	return Number.isInteger(revision) && revision >= 1
}

const MAX_REVISION_CAS_ATTEMPTS = 3

/**
 * Revision-CAS retry: a {@link StructuredMemoryRevisionConflictError} means
 * another writer committed between our read and our update; re-running
 * against the fresh document converges. Permanent conflicts
 * ({@link MemoryLifecycleConflictError}, duplicate keys) propagate. Only for
 * sessionless runs — inside a caller transaction the snapshot is fixed for
 * the transaction's lifetime and the conflict error carries
 * TransientTransactionError, letting the driver's withTransaction retry the
 * WHOLE callback against a fresh snapshot.
 */
async function withRevisionCasRetry<T>(
	operation: () => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await operation()
		} catch (err) {
			if (
				err instanceof StructuredMemoryRevisionConflictError &&
				attempt < MAX_REVISION_CAS_ATTEMPTS
			) {
				continue
			}
			throw err
		}
	}
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type StructuredMemoryType =
	| "decision"
	| "preference"
	| "person"
	| "todo"
	| "fact"
	| "project"
	| "architecture"
	| "contact"
	| "milestone"
	| "problem"
	| "emotional"
	| "identity"
	| "instruction"
	| "custom"

export type StructuredMemorySalience = "critical" | "high" | "normal" | "low"
export type StructuredMemoryTemporalScope =
	| "ongoing"
	| "bounded"
	| "permanent"
	| "transient"
export type StructuredMemoryState = "active" | "invalidated" | "conflicted"

export type StructuredMemoryEntry = {
	type: StructuredMemoryType
	key: string
	value: string
	context?: string
	confidence?: number
	source?: "agent" | "user" | "session" | "ingestion"
	sessionId?: string
	agentId: string
	tags?: string[]
	scope?: MemoryScope
	scopeRef?: string
	workspaceDir?: string
	userId?: string
	tenantId?: string
	salience?: StructuredMemorySalience
	temporalScope?: StructuredMemoryTemporalScope
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
	state?: StructuredMemoryState
	/**
	 * Valid-time start (#32): when the assertion became true, distinct from the
	 * ingestion/write clock. Derived from the source event's timestamp or an
	 * LLM-extracted date. When omitted, the write path defaults to `now`.
	 */
	validFrom?: Date
	validTo?: Date
	/**
	 * P4.4.1: optional absolute expiry instant. Set explicitly per write, or
	 * derived from the caller's session-scope TTL default (session writes
	 * only). Backed by a partial TTL index; read paths also filter
	 * `expiresAt > now` because the TTL sweep lags ~60s.
	 */
	expiresAt?: Date
	reviewAt?: Date
	lastConfirmedAt?: Date
	openedAt?: Date
	openedCount?: number
	lastUsedAt?: Date
	reinforcementCount?: number
	sourceReliability?: number
	sourceAgent?: MemorySourceAgent
	/** Code/config stored as first-class memory (Phase 3.6). */
	artifact?: import("./types.js").MemoryArtifact
}

export type StructuredMemoryLifecyclePatch = Partial<
	Pick<
		StructuredMemoryEntry,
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
		| "validTo"
		| "reviewAt"
		| "lastConfirmedAt"
		| "sourceReliability"
		| "sourceAgent"
		| "artifact"
	>
>

type StructuredMemoryRevision = {
	/**
	 * Deterministic `_id` (`identity:g<physical-id-hash>:rN`) makes the revision snapshot insert
	 * idempotent: two writers superseding the same committed revision record
	 * identical history — the loser's insert dedups on E11000 instead of
	 * doubling the revision row.
	 */
	_id: string
	structuredId: unknown
	type: StructuredMemoryType
	key: string
	value: string
	context?: string
	confidence?: number
	source?: "agent" | "user" | "session" | "ingestion"
	sessionId?: string
	agentId: string
	tags?: string[]
	scope: MemoryScope
	scopeRef: string
	revision: number
	state: StructuredMemoryState
	salience: StructuredMemorySalience
	temporalScope: StructuredMemoryTemporalScope
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
	sourceReliability?: number
	reinforcementCount?: number
	validFrom: Date
	validTo: Date
	supersededAt: Date
	reviewAt?: Date
	lastConfirmedAt?: Date
	supersedes?: Record<string, unknown>
	invalidatedBy?: Record<string, unknown>
	conflictsWith?: Record<string, unknown>[]
	createdAt?: Date
	updatedAt: Date
}

function computeChangedFields(oldDoc: Document, newDoc: Document): string[] {
	const fields = new Set<string>()
	const allKeys = new Set([...Object.keys(oldDoc), ...Object.keys(newDoc)])
	for (const key of allKeys) {
		if (key === "_id" || key === "updatedAt" || key === "createdAt") {
			continue
		}
		const oldVal = JSON.stringify(oldDoc[key] ?? null)
		const newVal = JSON.stringify(newDoc[key] ?? null)
		if (oldVal !== newVal) {
			fields.add(key)
		}
	}
	return Array.from(fields)
}

function applyStructuredConfirmationSnapshot(
	doc: Document,
	now: Date,
): Document {
	const updated = structuredClone(doc) as Document
	updated.updatedAt = now
	updated.lastConfirmedAt = now
	updated.reinforcementCount = Number(updated.reinforcementCount ?? 0) + 1
	return updated
}

function arraysEqual(
	left: string[] | undefined,
	right: string[] | undefined,
): boolean {
	const a = left ?? []
	const b = right ?? []
	return a.length === b.length && a.every((value, index) => value === b[index])
}

function hasProcessedSourceEvents(
	existing: Document,
	sourceEventIds: string[] | undefined,
): boolean {
	if (!sourceEventIds || sourceEventIds.length === 0) {
		return false
	}
	const existingIds = new Set(
		Array.isArray(existing.sourceEventIds)
			? existing.sourceEventIds.map((value) => String(value))
			: [],
	)
	return sourceEventIds.every((eventId) => existingIds.has(eventId))
}

// Fleet audit P2-3: the union grows by every re-mention forever and is copied
// whole into every revision snapshot. Keep the most recent N — provenance for
// recent reinforcement, bounded document growth (mirrors the session-chunk cap
// in mongodb-sync.ts).
const MAX_SOURCE_EVENT_IDS = 200

function mergeSourceEventIds(
	existing: Document,
	sourceEventIds: string[],
): string[] {
	const merged = Array.from(
		new Set([
			...(Array.isArray(existing.sourceEventIds)
				? existing.sourceEventIds.map((value) => String(value))
				: []),
			...sourceEventIds,
		]),
	)
	return merged.length > MAX_SOURCE_EVENT_IDS
		? merged.slice(merged.length - MAX_SOURCE_EVENT_IDS)
		: merged
}

/**
 * `provenance.validTimeSource` says where the stored `validFrom` came from.
 * Without it nobody stated the start: it is only the write clock.
 */
function withValidTimeSource(
	provenance: Record<string, unknown> | undefined,
	source: unknown,
): Record<string, unknown> | undefined {
	const { validTimeSource: _, ...rest } = provenance ?? {}
	if (typeof source === "string") {
		return { ...rest, validTimeSource: source }
	}
	return provenance === undefined ? undefined : rest
}

function comparableProvenance(provenance: unknown): string {
	const rest = withValidTimeSource(
		provenance as Record<string, unknown> | undefined,
		undefined,
	)
	return JSON.stringify(rest && Object.keys(rest).length > 0 ? rest : null)
}

function hasStructuredValueChanged(
	existing: Document,
	entry: StructuredMemoryEntry,
): boolean {
	return (
		existing.value !== entry.value ||
		(typeof existing.context === "string" ? existing.context : undefined) !==
			entry.context ||
		(typeof existing.confidence === "number"
			? existing.confidence
			: undefined) !== entry.confidence ||
		(typeof existing.source === "string" ? existing.source : undefined) !==
			entry.source ||
		(typeof existing.sessionId === "string"
			? existing.sessionId
			: undefined) !== entry.sessionId ||
		(typeof existing.salience === "string" ? existing.salience : undefined) !==
			entry.salience ||
		(typeof existing.temporalScope === "string"
			? existing.temporalScope
			: undefined) !== entry.temporalScope ||
		(typeof existing.state === "string" ? existing.state : undefined) !==
			entry.state ||
		(typeof existing.sourceReliability === "number"
			? existing.sourceReliability
			: undefined) !== entry.sourceReliability ||
		comparableProvenance(existing.provenance) !==
			comparableProvenance(entry.provenance) ||
		!arraysEqual(
			Array.isArray(existing.sourceEventIds)
				? existing.sourceEventIds.map((value) => String(value))
				: undefined,
			entry.sourceEventIds,
		) ||
		!arraysEqual(
			Array.isArray(existing.tags)
				? existing.tags.map((tag) => String(tag))
				: undefined,
			entry.tags,
		)
	)
}

function inferSalience(entry: StructuredMemoryEntry): StructuredMemorySalience {
	if (entry.salience) {
		return entry.salience
	}
	const haystack =
		`${entry.value} ${entry.context ?? ""} ${(entry.tags ?? []).join(" ")}`.toLowerCase()
	if (
		/\b(war|crisis|emergency|safety|danger|urgent|critical)\b/.test(haystack)
	) {
		return "critical"
	}
	if (
		/\b(blocker|blocked|constraint|right now|currently|active)\b/.test(haystack)
	) {
		return "high"
	}
	if (entry.type === "preference" || entry.type === "decision") {
		return "high"
	}
	if (entry.type === "todo") {
		return "normal"
	}
	return "normal"
}

function inferTemporalScope(
	entry: StructuredMemoryEntry,
): StructuredMemoryTemporalScope {
	if (entry.temporalScope) {
		return entry.temporalScope
	}
	switch (entry.type) {
		case "preference":
		case "person":
		case "architecture":
		case "decision":
			return "permanent"
		case "project":
		case "todo":
		case "fact":
			return "ongoing"
		default:
			return "transient"
	}
}

function inferSourceReliability(entry: StructuredMemoryEntry): number {
	if (typeof entry.sourceReliability === "number") {
		return entry.sourceReliability
	}
	switch (entry.source) {
		case "user":
			return 0.95
		case "ingestion":
			return 0.85
		case "session":
			return 0.8
		default:
			return 0.75
	}
}

function inferReviewAt(params: {
	entry: StructuredMemoryEntry
	salience: StructuredMemorySalience
	temporalScope: StructuredMemoryTemporalScope
	now: Date
}): Date | undefined {
	if (params.entry.reviewAt) {
		return params.entry.reviewAt
	}
	if (params.entry.validTo) {
		return params.entry.validTo
	}
	if (params.temporalScope === "bounded") {
		return new Date(params.now.getTime() + 7 * 24 * 60 * 60 * 1000)
	}
	if (params.temporalScope === "ongoing" && params.salience === "critical") {
		return new Date(params.now.getTime() + 24 * 60 * 60 * 1000)
	}
	if (params.temporalScope === "ongoing" && params.salience === "high") {
		return new Date(params.now.getTime() + 3 * 24 * 60 * 60 * 1000)
	}
	if (params.temporalScope === "transient") {
		return new Date(params.now.getTime() + 24 * 60 * 60 * 1000)
	}
	return undefined
}

function buildRevisionDoc(params: {
	existing: Document
	scope: MemoryScope
	scopeRef: string
	now: Date
	/** Valid-time start of the value that replaces this one. */
	supersededFrom?: Date
}): StructuredMemoryRevision {
	const revision =
		typeof params.existing.revision === "number" &&
		Number.isFinite(params.existing.revision)
			? params.existing.revision
			: 1
	const validFrom =
		params.existing.validFrom instanceof Date
			? params.existing.validFrom
			: params.existing.createdAt instanceof Date
				? params.existing.createdAt
				: params.existing.updatedAt instanceof Date
					? params.existing.updatedAt
					: params.now

	const closesAt = new Date(
		Math.max(
			validFrom.getTime(),
			(params.supersededFrom ?? params.now).getTime(),
		),
	)
	const endedAt =
		params.existing.validTo instanceof Date
			? params.existing.validTo
			: undefined

	const generation = createHash("sha256")
		.update(BSON.serialize({ _id: params.existing._id }))
		.digest("hex")

	return {
		_id:
			[
				String(params.existing.agentId ?? ""),
				params.scope,
				params.scopeRef,
				String(params.existing.type ?? ""),
				String(params.existing.key ?? ""),
			]
				.map((part) => encodeURIComponent(part))
				.join(":") + `:g${generation}:r${revision}`,
		structuredId: params.existing._id,
		type: params.existing.type as StructuredMemoryType,
		key: String(params.existing.key ?? ""),
		value: String(params.existing.value ?? ""),
		agentId: String(params.existing.agentId ?? ""),
		scope: params.scope,
		scopeRef: params.scopeRef,
		revision,
		state:
			typeof params.existing.state === "string"
				? (params.existing.state as StructuredMemoryState)
				: "active",
		salience:
			typeof params.existing.salience === "string"
				? (params.existing.salience as StructuredMemorySalience)
				: "normal",
		temporalScope:
			typeof params.existing.temporalScope === "string"
				? (params.existing.temporalScope as StructuredMemoryTemporalScope)
				: "permanent",
		validFrom,
		validTo: endedAt && endedAt <= closesAt ? endedAt : closesAt,
		supersededAt: params.now,
		updatedAt:
			params.existing.updatedAt instanceof Date
				? params.existing.updatedAt
				: params.now,
		...(typeof params.existing.context === "string"
			? { context: params.existing.context }
			: {}),
		...(typeof params.existing.confidence === "number"
			? { confidence: params.existing.confidence }
			: {}),
		...(typeof params.existing.source === "string"
			? { source: params.existing.source as StructuredMemoryEntry["source"] }
			: {}),
		...(typeof params.existing.sourceReliability === "number"
			? { sourceReliability: params.existing.sourceReliability }
			: {}),
		...(typeof params.existing.sessionId === "string"
			? { sessionId: params.existing.sessionId }
			: {}),
		...(Array.isArray(params.existing.tags)
			? { tags: params.existing.tags.map((tag) => String(tag)) }
			: {}),
		...(Array.isArray(params.existing.sourceEventIds)
			? {
					sourceEventIds: params.existing.sourceEventIds.map((value) =>
						String(value),
					),
				}
			: {}),
		...(params.existing.provenance &&
		typeof params.existing.provenance === "object"
			? { provenance: params.existing.provenance as Record<string, unknown> }
			: {}),
		...(typeof params.existing.reinforcementCount === "number"
			? { reinforcementCount: params.existing.reinforcementCount }
			: {}),
		...(params.existing.reviewAt instanceof Date
			? { reviewAt: params.existing.reviewAt }
			: {}),
		...(params.existing.lastConfirmedAt instanceof Date
			? { lastConfirmedAt: params.existing.lastConfirmedAt }
			: {}),
		...(params.existing.supersedes &&
		typeof params.existing.supersedes === "object"
			? { supersedes: params.existing.supersedes as Record<string, unknown> }
			: {}),
		...(params.existing.invalidatedBy &&
		typeof params.existing.invalidatedBy === "object"
			? {
					invalidatedBy: params.existing.invalidatedBy as Record<
						string,
						unknown
					>,
				}
			: {}),
		...(Array.isArray(params.existing.conflictsWith)
			? {
					conflictsWith: params.existing.conflictsWith.filter(
						(value): value is Record<string, unknown> =>
							Boolean(value && typeof value === "object"),
					),
				}
			: {}),
		...(params.existing.createdAt instanceof Date
			? { createdAt: params.existing.createdAt }
			: {}),
	}
}

/**
 * Sessionless duplicate snapshots are no-ops. Transaction errors must propagate
 * so the driver can abort or retry the entire transaction.
 */
async function insertRevisionSnapshot(
	revisions: Collection,
	doc: StructuredMemoryRevision,
	session?: ClientSession,
): Promise<void> {
	try {
		await revisions.insertOne(
			doc as unknown as Document,
			session ? { session } : undefined,
		)
	} catch (err) {
		if (session || !isDuplicateKeyError(err)) {
			throw err
		}
	}
}

/**
 * Ends every matched window that runs past `from` there, or empties it when it
 * starts later.
 */
async function closeRevisionWindowsAt(
	revisions: Collection,
	identity: Document,
	from: Date,
	session?: ClientSession,
): Promise<void> {
	await revisions.updateMany(
		{ ...identity, validTo: { $gt: from } },
		[{ $set: { validTo: { $max: ["$validFrom", from] } } }],
		session ? { session } : {},
	)
}

/** A stored document may lack `revision`; `revision: 1` would never match it. */
function revisionCasFilter(filter: Document, existing: Document): Document {
	return {
		...filter,
		revision: Object.hasOwn(existing, "revision")
			? existing.revision
			: { $exists: false },
	}
}

function structuredFilterFromHandle(
	handle: MemoryStructuredStableHandle,
): Document {
	return {
		agentId: handle.agentId,
		scope: handle.scope,
		scopeRef: handle.scopeRef,
		type: handle.structured.type,
		key: handle.structured.key,
	}
}

function structuredRevisionFromDoc(doc: Document): number {
	return typeof doc.revision === "number" && Number.isFinite(doc.revision)
		? doc.revision
		: 1
}

function structuredStateFromDoc(doc: Document): StructuredMemoryState {
	return doc.state === "invalidated" || doc.state === "conflicted"
		? doc.state
		: "active"
}

/**
 * (P2.5 d/f) A lifecycle handle is a point-in-time reference: it pins the
 * revision and state the caller observed. Enforce both against the CURRENT
 * document before a by-handle write:
 * - `rejectInvalidated`: updates/confirmations must never resurrect or mutate
 *   an invalidated record (invalidation itself stays an idempotent no-op).
 * - an enforceable handle revision (a real observed revision, i.e. >= 1 —
 *   internal callers like contradiction detection pass revision 0) that
 *   mismatches the current revision is a permanent stale-handle conflict.
 * Returns the current revision so callers can pin their update filter.
 */
function enforceStructuredHandleFreshness(params: {
	handle: MemoryStructuredStableHandle
	existing: Document
	rejectInvalidated: boolean
}): number {
	const currentRevision = structuredRevisionFromDoc(params.existing)
	if (
		params.rejectInvalidated &&
		structuredStateFromDoc(params.existing) === "invalidated"
	) {
		throw new MemoryLifecycleConflictError({ reason: "invalidated" })
	}
	if (
		enforceableHandleRevision(params.handle.revision) &&
		params.handle.revision !== currentRevision
	) {
		throw new MemoryLifecycleConflictError({
			reason: "stale-revision",
			expectedRevision: params.handle.revision,
			actualRevision: currentRevision,
		})
	}
	return currentRevision
}

function structuredHandleFromDoc(doc: Document): MemoryStructuredStableHandle {
	const type = String(doc.type ?? "")
	const key = String(doc.key ?? "")
	const agentId = String(doc.agentId ?? "")
	const scope =
		typeof doc.scope === "string" ? (doc.scope as MemoryScope) : "agent"
	const scopeRef = String(doc.scopeRef ?? doc.agentId ?? "")
	return {
		family: "structured",
		id: ["structured", agentId, scope, scopeRef, type, key]
			.map((value) => encodeURIComponent(value))
			.join(":"),
		agentId,
		scope,
		scopeRef,
		revision: structuredRevisionFromDoc(doc),
		state: structuredStateFromDoc(doc),
		structured: { type, key },
		...(doc.validFrom instanceof Date ? { validFrom: doc.validFrom } : {}),
		...(doc.validTo instanceof Date ? { validTo: doc.validTo } : {}),
		...(doc.updatedAt instanceof Date ? { updatedAt: doc.updatedAt } : {}),
	}
}

function structuredLifecycleItemFromDoc(
	doc: Document,
): Extract<MemoryLifecycleItem, { family: "structured" }> {
	return {
		family: "structured",
		handle: structuredHandleFromDoc(doc),
		data: {
			type: String(doc.type ?? ""),
			key: String(doc.key ?? ""),
			value: String(doc.value ?? ""),
			...(typeof doc.context === "string" ? { context: doc.context } : {}),
			...(typeof doc.confidence === "number"
				? { confidence: doc.confidence }
				: {}),
			...(typeof doc.source === "string" ? { source: doc.source } : {}),
			...(typeof doc.sessionId === "string"
				? { sessionId: doc.sessionId }
				: {}),
			...(Array.isArray(doc.tags)
				? { tags: doc.tags.map((tag) => String(tag)) }
				: {}),
			...(typeof doc.salience === "string" ? { salience: doc.salience } : {}),
			...(typeof doc.temporalScope === "string"
				? { temporalScope: doc.temporalScope }
				: {}),
			...(doc.provenance && typeof doc.provenance === "object"
				? { provenance: doc.provenance as Record<string, unknown> }
				: {}),
			...(Array.isArray(doc.sourceEventIds)
				? { sourceEventIds: doc.sourceEventIds.map((value) => String(value)) }
				: {}),
			...(typeof doc.sourceReliability === "number"
				? { sourceReliability: doc.sourceReliability }
				: {}),
			...(typeof doc.reinforcementCount === "number"
				? { reinforcementCount: doc.reinforcementCount }
				: {}),
			...(doc.reviewAt instanceof Date ? { reviewAt: doc.reviewAt } : {}),
			...(doc.lastConfirmedAt instanceof Date
				? { lastConfirmedAt: doc.lastConfirmedAt }
				: {}),
			...(doc.sourceAgent && typeof doc.sourceAgent === "object"
				? { sourceAgent: doc.sourceAgent as MemorySourceAgent }
				: {}),
			...(doc.artifact && typeof doc.artifact === "object"
				? {
						artifact: doc.artifact as import("./types.js").MemoryArtifact,
					}
				: {}),
		},
		...(doc.createdAt instanceof Date ? { createdAt: doc.createdAt } : {}),
		...(doc.updatedAt instanceof Date ? { updatedAt: doc.updatedAt } : {}),
	}
}

export function structuredEntryFromDoc(
	doc: Document,
	patch: StructuredMemoryLifecyclePatch,
): StructuredMemoryEntry {
	const entry: StructuredMemoryEntry = {
		type: String(doc.type ?? "custom") as StructuredMemoryType,
		key: String(doc.key ?? ""),
		value: String(doc.value ?? ""),
		agentId: String(doc.agentId ?? ""),
		scope: typeof doc.scope === "string" ? (doc.scope as MemoryScope) : "agent",
		scopeRef: String(doc.scopeRef ?? doc.agentId ?? ""),
		...(typeof doc.context === "string" ? { context: doc.context } : {}),
		...(typeof doc.confidence === "number"
			? { confidence: doc.confidence }
			: {}),
		...(typeof doc.source === "string"
			? { source: doc.source as StructuredMemoryEntry["source"] }
			: {}),
		...(typeof doc.sessionId === "string" ? { sessionId: doc.sessionId } : {}),
		...(Array.isArray(doc.tags)
			? { tags: doc.tags.map((tag) => String(tag)) }
			: {}),
		...(typeof doc.salience === "string"
			? { salience: doc.salience as StructuredMemorySalience }
			: {}),
		...(typeof doc.temporalScope === "string"
			? { temporalScope: doc.temporalScope as StructuredMemoryTemporalScope }
			: {}),
		...(doc.provenance && typeof doc.provenance === "object"
			? { provenance: doc.provenance as Record<string, unknown> }
			: {}),
		...(Array.isArray(doc.sourceEventIds)
			? { sourceEventIds: doc.sourceEventIds.map((value) => String(value)) }
			: {}),
		...(typeof doc.sourceReliability === "number"
			? { sourceReliability: doc.sourceReliability }
			: {}),
		...(doc.reviewAt instanceof Date ? { reviewAt: doc.reviewAt } : {}),
		...(doc.validTo instanceof Date ? { validTo: doc.validTo } : {}),
		...(doc.lastConfirmedAt instanceof Date
			? { lastConfirmedAt: doc.lastConfirmedAt }
			: {}),
		...(doc.sourceAgent && typeof doc.sourceAgent === "object"
			? { sourceAgent: doc.sourceAgent as MemorySourceAgent }
			: {}),
		...(doc.artifact && typeof doc.artifact === "object"
			? { artifact: doc.artifact as import("./types.js").MemoryArtifact }
			: {}),
	}
	return { ...entry, ...patch }
}

// ---------------------------------------------------------------------------
// Write (upsert)
// ---------------------------------------------------------------------------

/**
 * C-008: the entry free text the tier-1 injection classifier inspects —
 * key, value, and context joined. The key is included because structured
 * search results render the key back to the model, so an injection-shaped
 * key must trip the same gate the value does.
 */
export function structuredEntryInjectionText(
	entry: StructuredMemoryEntry,
): string {
	return [entry.key, entry.value, entry.context]
		.filter((part) => typeof part === "string" && part.trim() !== "")
		.join("\n\n")
}

export async function writeStructuredMemory(params: {
	db: Db
	prefix: string
	entry: StructuredMemoryEntry
	embeddingMode: MemoryMongoDBEmbeddingMode
	client?: MongoClient
	admission?: AdmissionToken
	session?: ClientSession
	transactionalSideEffects?: "defer" | "inline"
	actorRole?: MemoryActorRole
	mutationMeta?: MutationMeta
	eventReceiptIds?: string[]
	/**
	 * Compare-and-swap precondition (P2.5): when set, the write applies only if
	 * the current document is still at this revision. A mismatch throws
	 * {@link MemoryLifecycleConflictError} — permanent, not retried. By-handle
	 * lifecycle paths pass the revision they read so a concurrent writer
	 * between the by-handle read and this write surfaces as a conflict instead
	 * of a silent overwrite.
	 */
	expectedRevision?: number
	expectedId?: unknown
	/**
	 * P4.4.1: resolved session-scope TTL settings (memory.mongodb.ttl). When
	 * enabled and the entry carries a sessionId, the write derives
	 * `expiresAt = now + sessionDays` unless the entry sets an explicit
	 * expiresAt (which always wins).
	 */
	ttl?: MemoryTtlSettings
	/**
	 * C-008 injection classification mode. "enforce" (default) runs the
	 * tier-1 classifier on the entry free text and routes injection-likely
	 * entries to memory_quarantine instead of canonical memory. "skip" is
	 * the quarantine-review overrule: promoteQuarantined re-enters here
	 * AFTER a human reviewed the flagged content, so the classifier verdict
	 * is intentionally superseded.
	 */
	injectionClassification?: "enforce" | "skip"
	/**
	 * #101: opt-in search barrier witness. Stamped in the same update as the
	 * content on every persisting path; a write that changes no content
	 * re-stamps it with a token-only $set.
	 */
	searchWriteToken?: string
}): Promise<{
	upserted: boolean
	id: string
	/**
	 * C-008: true when the entry was routed to memory_quarantine instead of
	 * canonical memory (injection-likely verdict). `id` is then the
	 * quarantine id, not a structured-mem document id.
	 */
	quarantined?: boolean
	/**
	 * C-008: INJECTION_PATTERNS ids that matched, present iff quarantined.
	 */
	matchedPatterns?: string[]
	/**
	 * When a `session` is provided, side effects (query-cache invalidation,
	 * mutation audit) are deferred and returned here so the caller can run
	 * them AFTER the caller's transaction commits. Running them inside the
	 * live transaction would record an audit for a write that may never commit.
	 */
	pendingSideEffects?: () => Promise<void>
	/**
	 * C-017: true when the persist actually rewrote the document (upsert,
	 * value change, or reinforcement). A pure event-receipt short-circuit
	 * returns false. Callers and the cost ledger use this to know whether
	 * the write triggered a server-side re-embed of the value field.
	 */
	changed?: boolean
	/** True when the value went to history and the current value stayed. */
	historyOnly?: boolean
}> {
	const { db, prefix, entry } = params
	const { admission, ...rest } = params
	if (admission) {
		if (params.session)
			throw new Error(
				"admitted structured writes cannot use an external session",
			)
		if (admission.kind !== "admission" || admission.agentId !== entry.agentId)
			throw new ErasureGateConflictError(entry.agentId)
		return withFencedWrite({
			db,
			prefix,
			token: admission,
			fn: (session) =>
				writeStructuredMemory({
					...rest,
					session,
					transactionalSideEffects: "inline",
				}),
		})
	}

	const scope = entry.scope ?? "agent"
	const scopeRef = resolveScopeRef({
		scope,
		scopeRef: entry.scopeRef,
		agentId: entry.agentId,
		sessionId: entry.sessionId,
		workspaceDir: entry.workspaceDir,
		userId: entry.userId,
		tenantId: entry.tenantId,
	})

	// C-008 injection-safety: write-structured is a direct write surface (API,
	// bridge, SDK tools, pi save) — unlike consolidation candidates, these
	// entries would otherwise reach the canonical collection with no review.
	// The same tier-1 classifier the consolidator applies to candidate bodies
	// runs here; injection-shaped content is routed to memory_quarantine
	// (status "pending-review") so it never surfaces in search results until
	// a human promotes it. A promoteQuarantined re-entry passes
	// injectionClassification "skip" — a completed review is the only
	// overrule.
	if (params.injectionClassification !== "skip") {
		const verdict = classifyInjection({
			content: structuredEntryInjectionText(entry),
		})
		if (verdict.classification === "injection-likely") {
			const content = structuredEntryInjectionText(entry)
			// Resolved identity keeps review and dedup in the canonical partition.
			const existing = await memoryQuarantineCollection(db, prefix).findOne(
				{
					agentId: entry.agentId,
					content,
					status: "pending-review",
					scope,
					scopeRef,
				},
				{
					projection: { quarantineId: 1 },
					...(params.session ? { session: params.session } : {}),
				},
			)
			// Review reads this field as the date of the source event, so a date the
			// caller stated is not written here.
			const eventDate =
				entry.validFrom && entry.provenance?.validTimeSource === "event"
					? { validFrom: entry.validFrom }
					: {}
			// A reused row takes the date and the event it came from together.
			const datedSource = eventDate.validFrom
				? { ...eventDate, sourceEventIds: entry.sourceEventIds ?? [] }
				: {}
			const quarantineId =
				existing && typeof existing.quarantineId === "string"
					? existing.quarantineId
					: randomUUID()
			if (!existing) {
				await memoryQuarantineCollection(db, prefix).insertOne(
					{
						quarantineId,
						agentId: entry.agentId,
						scope,
						scopeRef,
						content,
						// W12: persist the FULL candidate shape at ingress. The
						// quarantine row is the only durable record of the original
						// structured intent — without it, promotion must re-derive
						// type/key/value from the rendered text (matchPatterns) and
						// can fail or alter identity. Promotion rebuilds this entry
						// verbatim (see promoteQuarantined's restoredCandidate path).
						structuredCandidate: {
							type: entry.type,
							key: entry.key,
							value: entry.value,
							...(entry.sessionId !== undefined
								? { sessionId: entry.sessionId }
								: {}),
							...(typeof entry.confidence === "number"
								? { confidence: entry.confidence }
								: {}),
							...(entry.sourceAgent ? { sourceAgent: entry.sourceAgent } : {}),
							...(Array.isArray(entry.tags) ? { tags: entry.tags } : {}),
							...(typeof entry.context === "string"
								? { context: entry.context }
								: {}),
						},
						classification: "injection-likely",
						tier: verdict.tier,
						matchedPatterns: verdict.matchedPatterns,
						status: "pending-review",
						createdAt: new Date(),
						...eventDate,
						...(entry.sourceEventIds
							? { sourceEventIds: entry.sourceEventIds }
							: {}),
					},
					params.session ? { session: params.session } : undefined,
				)
			} else {
				// Dedup hit: the row is reused for the re-run, so refresh the
				// stored candidate to the latest attempt's shape (a re-run with
				// a different shape must not promote the first attempt's).
				await memoryQuarantineCollection(db, prefix).updateOne(
					{ quarantineId },
					{
						$set: {
							scope,
							scopeRef,
							...datedSource,
							structuredCandidate: {
								type: entry.type,
								key: entry.key,
								value: entry.value,
								...(entry.sessionId !== undefined
									? { sessionId: entry.sessionId }
									: {}),
								...(typeof entry.confidence === "number"
									? { confidence: entry.confidence }
									: {}),
								...(entry.sourceAgent
									? { sourceAgent: entry.sourceAgent }
									: {}),
								...(Array.isArray(entry.tags) ? { tags: entry.tags } : {}),
								...(typeof entry.context === "string"
									? { context: entry.context }
									: {}),
							},
						},
					},
					params.session ? { session: params.session } : undefined,
				)
			}
			log.warn(
				`quarantined structured write type=${entry.type} key=${entry.key}: injection patterns=${verdict.matchedPatterns.join(",")}`,
			)
			return {
				upserted: false,
				id: quarantineId,
				quarantined: true,
				matchedPatterns: verdict.matchedPatterns,
			}
		}
	}

	const collection = structuredMemCollection(db, prefix)
	const revisions = structuredMemRevisionsCollection(db, prefix)

	// Memongo stores structured memory as text and relies on MongoDB automatic
	// embeddings during vector search instead of precomputing vectors here.
	const embeddingStatus: EmbeddingStatus = "pending"

	const now = new Date()
	const salience = inferSalience(entry)
	const temporalScope = inferTemporalScope(entry)
	const sourceReliability = inferSourceReliability(entry)
	const state = entry.state ?? "active"
	const reviewAt = inferReviewAt({ entry, salience, temporalScope, now })
	const lastConfirmedAt = entry.lastConfirmedAt ?? now
	// P4.4.1: explicit expiresAt wins over the session-scope TTL default;
	// when neither applies the field is omitted entirely so a TTL-disabled
	// deployment writes byte-identical documents.
	const expiresAt = resolveWriteExpiresAt({
		explicit: entry.expiresAt,
		sessionId: entry.sessionId,
		ttl: params.ttl,
		now,
	})
	const setDoc: Document = {
		type: entry.type,
		key: entry.key,
		value: entry.value,
		agentId: entry.agentId,
		scope,
		scopeRef,
		embeddingStatus,
		state,
		salience,
		temporalScope,
		sourceReliability,
		lastConfirmedAt,
		// Valid-time is the event/extracted time when supplied (#32); only a
		// direct write with no temporal signal falls back to the write clock.
		validFrom: entry.validFrom ?? now,
		updatedAt: now,
	}
	if (entry.context !== undefined) {
		setDoc.context = entry.context
	}
	if (entry.confidence !== undefined) {
		setDoc.confidence = entry.confidence
	}
	if (entry.source !== undefined) {
		setDoc.source = entry.source
	}
	if (entry.sessionId !== undefined) {
		setDoc.sessionId = entry.sessionId
	}
	if (entry.tags !== undefined) {
		setDoc.tags = entry.tags
	}
	const incomingTimeSource =
		entry.validFrom === undefined
			? undefined
			: typeof entry.provenance?.validTimeSource === "string"
				? entry.provenance.validTimeSource
				: "stated"
	const provenance = withValidTimeSource(entry.provenance, incomingTimeSource)
	if (provenance !== undefined) {
		setDoc.provenance = provenance
	}
	if (entry.sourceEventIds !== undefined) {
		setDoc.sourceEventIds = entry.sourceEventIds
	}
	if (reviewAt !== undefined) {
		setDoc.reviewAt = reviewAt
	}
	if (entry.validTo !== undefined) {
		setDoc.validTo = entry.validTo
	}
	if (expiresAt !== undefined) {
		setDoc.expiresAt = expiresAt
	}
	if (entry.openedAt !== undefined) {
		setDoc.openedAt = entry.openedAt
	}
	if (entry.lastUsedAt !== undefined) {
		setDoc.lastUsedAt = entry.lastUsedAt
	}
	if (entry.openedCount !== undefined) {
		setDoc.openedCount = entry.openedCount
	}
	if (entry.reinforcementCount !== undefined) {
		setDoc.reinforcementCount = entry.reinforcementCount
	}
	if (entry.sourceAgent !== undefined) {
		setDoc.sourceAgent = entry.sourceAgent
	}
	if (entry.artifact !== undefined) {
		setDoc.artifact = entry.artifact
	}
	if (params.searchWriteToken !== undefined) {
		setDoc.searchWriteToken = params.searchWriteToken
	}

	const identityFilter: Document = {
		...(params.expectedId !== undefined ? { _id: params.expectedId } : {}),
		agentId: entry.agentId,
		scope,
		scopeRef,
		type: entry.type,
		key: entry.key,
	}

	// Captured for fire-and-forget audit after persist completes
	let existingBeforeWrite: Document | null = null
	let persistedSetDoc = setDoc

	const persistOnce = async (
		session?: ClientSession,
	): Promise<{
		upserted: boolean
		id: string
		revision: number
		changed: boolean
		historyOnly?: boolean
	}> => {
		persistedSetDoc = setDoc
		const existing = await collection.findOne(
			identityFilter,
			session ? { session } : undefined,
		)
		existingBeforeWrite = existing
		if (!existing) {
			if (params.expectedRevision !== undefined)
				throw new MemoryLifecycleConflictError({
					reason: "stale-revision",
					expectedRevision: params.expectedRevision,
					actualRevision: 0,
				})
			const result = await collection.updateOne(
				identityFilter,
				{
					$setOnInsert: {
						...setDoc,
						revision: 1,
						reinforcementCount: entry.reinforcementCount ?? 1,
						createdAt: now,
						openedCount: entry.openedCount ?? 0,
					},
				},
				{ upsert: true, ...(session ? { session } : {}) },
			)
			if (result.upsertedCount === 0) {
				throw new StructuredMemoryRevisionConflictError(
					`structured memory create raced on ${entry.type}:${entry.key}`,
				)
			}
			return {
				upserted: result.upsertedCount > 0,
				id: result.upsertedId ? String(result.upsertedId) : entry.key,
				revision: 1,
				changed: true,
			}
		}
		const restampUnchanged = async () => {
			if (params.searchWriteToken === undefined) return
			await collection.updateOne(
				identityFilter,
				{ $set: { searchWriteToken: params.searchWriteToken } },
				session ? { session } : {},
			)
		}
		if (hasProcessedSourceEvents(existing, params.eventReceiptIds)) {
			await restampUnchanged()
			return {
				upserted: false,
				id: entry.key,
				revision: typeof existing.revision === "number" ? existing.revision : 1,
				changed: false,
			}
		}
		persistedSetDoc = entry.sourceEventIds
			? {
					...setDoc,
					sourceEventIds: mergeSourceEventIds(existing, entry.sourceEventIds),
				}
			: setDoc

		const currentRevision =
			typeof existing.revision === "number" &&
			Number.isFinite(existing.revision)
				? existing.revision
				: 1
		// (P2.5 d/f) expected-revision precondition: a by-handle write pins the
		// revision the caller read. A mismatch means a concurrent writer landed
		// between the by-handle read and this write — permanent conflict.
		if (
			params.expectedRevision !== undefined &&
			currentRevision !== params.expectedRevision
		) {
			throw new MemoryLifecycleConflictError({
				reason: "stale-revision",
				expectedRevision: params.expectedRevision,
				actualRevision: currentRevision,
			})
		}
		const currentValidFrom =
			existing.validFrom instanceof Date
				? existing.validFrom
				: existing.createdAt instanceof Date
					? existing.createdAt
					: existing.updatedAt instanceof Date
						? existing.updatedAt
						: now

		if (
			entry.type === "fact" &&
			entry.provenance?.origin === "llm-inference" &&
			existing.provenance?.origin === "llm-inference" &&
			existing.state === "active" &&
			state === "active" &&
			entry.reinforcementCount === 0 &&
			entry.validFrom === undefined &&
			entry.validTo === undefined &&
			entry.reviewAt === undefined &&
			entry.lastConfirmedAt === undefined &&
			entry.openedAt === undefined &&
			entry.openedCount === undefined &&
			entry.lastUsedAt === undefined &&
			entry.artifact === undefined &&
			((existing.expiresAt === undefined && expiresAt === undefined) ||
				(existing.expiresAt instanceof Date &&
					expiresAt instanceof Date &&
					existing.expiresAt.getTime() === expiresAt.getTime() &&
					expiresAt.getTime() > now.getTime()))
		) {
			const previousProvenance = { ...existing.provenance }
			const incomingProvenance = { ...entry.provenance }
			delete previousProvenance.runId
			delete incomingProvenance.runId
			const previousSourceAgent = { ...existing.sourceAgent }
			const incomingSourceAgent = { ...entry.sourceAgent }
			delete previousSourceAgent.runId
			delete incomingSourceAgent.runId
			if (
				JSON.stringify(previousSourceAgent) ===
					JSON.stringify(incomingSourceAgent) &&
				!hasStructuredValueChanged(
					{ ...existing, provenance: previousProvenance },
					{
						...entry,
						provenance: incomingProvenance,
						state,
						salience,
						temporalScope,
						sourceReliability,
					},
				)
			) {
				await restampUnchanged()
				return {
					upserted: false,
					id: entry.key,
					revision: currentRevision,
					changed: false,
				}
			}
		}

		// One rule places every write: before the current value on the timeline,
		// or onto it.
		const from = entry.validFrom ?? now
		const until = entry.validTo
		const valueChanged =
			String(existing.value ?? "") !== String(entry.value ?? "")
		const isEdit = params.expectedRevision !== undefined
		const currentEnd =
			existing.validTo instanceof Date ? existing.validTo : undefined
		// Neither a retracted value nor one whose end has passed is current. A
		// lifecycle edit still changes the record it names.
		const live =
			existing.state !== "invalidated" &&
			(isEdit || currentEnd === undefined || currentEnd > now)
		const reactivating = !live && state === "active"
		const startSource = existing.provenance?.validTimeSource
		const historyIdentity: Document = {
			agentId: entry.agentId,
			scope,
			scopeRef,
			type: entry.type,
			key: entry.key,
			structuredId: { $eq: existing._id },
		}
		// A recorded window that held at all, not one a later write emptied.
		const held = { $expr: { $gt: ["$validTo", "$validFrom"] } }

		// A direct write yields only to a start somebody stated, or when it ended
		// before the current value began. An event's date yields to any start.
		const beforeCurrent =
			entry.validFrom !== undefined &&
			from < currentValidFrom &&
			(incomingTimeSource === "event" ||
				incomingTimeSource === "extracted" ||
				(live &&
					(startSource === "stated" ||
						startSource === "extracted" ||
						(until !== undefined && until <= currentValidFrom))))
		// The current value said again, with no other value in between, is not
		// history: it moves the current start back.
		const goesToHistory =
			beforeCurrent &&
			(valueChanged ||
				!live ||
				(until !== undefined && until < currentValidFrom) ||
				(await revisions.findOne(
					{
						...historyIdentity,
						...held,
						value: { $ne: entry.value },
						validFrom: { $gt: from, $lt: currentValidFrom },
					},
					session ? { session } : undefined,
				)) !== null)

		if (goesToHistory) {
			const next = await revisions.findOne(
				{ ...historyIdentity, ...held, validFrom: { $gt: from } },
				{ sort: { validFrom: 1 }, ...(session ? { session } : {}) },
			)
			const windowEnd = new Date(
				Math.min(
					currentValidFrom.getTime(),
					next?.validFrom.getTime() ?? Number.POSITIVE_INFINITY,
					until?.getTime() ?? Number.POSITIVE_INFINITY,
				),
			)
			const recorded = await revisions.findOne(
				{
					...historyIdentity,
					value: entry.value,
					validFrom: { $lte: from },
					validTo: { $gte: windowEnd },
				},
				session ? { session } : undefined,
			)
			if (recorded) {
				await restampUnchanged()
				return {
					upserted: false,
					id: entry.key,
					revision: currentRevision,
					changed: false,
					historyOnly: true,
				}
			}
			// The current value stays. Bumping its revision reserves `rN` for the
			// late row, and the receipt on it makes an event replay a no-op.
			const claim: Document = {
				revision: currentRevision + 1,
				...(entry.sourceEventIds
					? {
							sourceEventIds: mergeSourceEventIds(
								existing,
								entry.sourceEventIds,
							),
						}
					: {}),
				...(params.searchWriteToken !== undefined
					? { searchWriteToken: params.searchWriteToken }
					: {}),
			}
			const claimed = await collection.updateOne(
				revisionCasFilter(identityFilter, existing),
				{ $set: claim },
				session ? { session } : {},
			)
			if (claimed.matchedCount === 0) {
				throw new StructuredMemoryRevisionConflictError(
					`structured memory late write raced on ${entry.type}:${entry.key} at revision ${currentRevision}`,
				)
			}
			await closeRevisionWindowsAt(
				revisions,
				{ ...historyIdentity, validFrom: { $lte: from } },
				from,
				session,
			)
			const lateRevision = buildRevisionDoc({
				existing: {
					...setDoc,
					_id: existing._id,
					revision: currentRevision,
					createdAt: now,
				},
				scope,
				scopeRef,
				now,
				supersededFrom: windowEnd,
			})
			// Replace, not insert: a sessionless writer that lost the swap may have
			// left its snapshot of the current value under this `_id`.
			await revisions.replaceOne(
				{ _id: lateRevision._id } as unknown as Document,
				lateRevision as unknown as Document,
				{ upsert: true, ...(session ? { session } : {}) },
			)
			persistedSetDoc = { ...existing, ...claim }
			return {
				upserted: false,
				id: entry.key,
				revision: currentRevision + 1,
				changed: true,
				historyOnly: true,
			}
		}

		// The same live value continues its window: it may start earlier or end
		// later, never the reverse. Anything else opens a new window. A lifecycle
		// edit changes the current record itself.
		const continues =
			!valueChanged &&
			!reactivating &&
			(!live || isEdit || currentEnd === undefined || currentEnd > from)
		const nextValidFrom =
			continues && (isEdit || currentValidFrom <= from)
				? currentValidFrom
				: from
		const nextValidTo = !continues
			? until
			: isEdit
				? (until ?? currentEnd)
				: currentEnd && until && until > currentEnd
					? until
					: currentEnd

		const keepsWindow =
			continues &&
			nextValidFrom === currentValidFrom &&
			nextValidTo?.getTime() === currentEnd?.getTime()

		if (
			keepsWindow &&
			!hasStructuredValueChanged(existing, {
				...entry,
				state,
				salience,
				temporalScope,
				sourceReliability,
			})
		) {
			const reinforcementSetDoc = { ...persistedSetDoc }
			delete reinforcementSetDoc.reinforcementCount
			delete reinforcementSetDoc.validTo
			const keptProvenance = withValidTimeSource(
				reinforcementSetDoc.provenance ?? existing.provenance,
				startSource,
			)
			if (keptProvenance !== undefined) {
				reinforcementSetDoc.provenance = keptProvenance
			}
			// (P2.5 a) compare-and-swap: the update applies only if the document is
			// still at the revision we read. A concurrent writer between our
			// findOne and this update makes the filter match nothing.
			const reinforceResult = await collection.findOneAndUpdate(
				revisionCasFilter(identityFilter, existing),
				{
					$set: {
						...reinforcementSetDoc,
						revision: currentRevision,
						validFrom: currentValidFrom,
						lastConfirmedAt: now,
					},
					$inc: {
						reinforcementCount: 1,
					},
				},
				{
					returnDocument: "after",
					projection: { reinforcementCount: 1, _id: 0 },
					includeResultMetadata: false,
					...(session ? { session } : {}),
				},
			)
			if (reinforceResult === null) {
				throw new StructuredMemoryRevisionConflictError(
					`structured memory reinforcement raced on ${entry.type}:${entry.key} at revision ${currentRevision}`,
				)
			}
			persistedSetDoc = {
				...reinforcementSetDoc,
				reinforcementCount: reinforceResult.reinforcementCount,
			}
			return {
				upserted: false,
				id: entry.key,
				revision: currentRevision,
				changed: true,
			}
		}

		// A new window ends the old one where it starts, unless it closed before
		// the old one ever began.
		await insertRevisionSnapshot(
			revisions,
			buildRevisionDoc({
				existing,
				scope,
				scopeRef,
				now,
				...(!continues && !(until && until <= currentValidFrom)
					? { supersededFrom: from }
					: {}),
			}),
			session,
		)
		const nextProvenance = withValidTimeSource(
			persistedSetDoc.provenance ?? existing.provenance,
			continues && nextValidFrom === currentValidFrom
				? startSource
				: incomingTimeSource,
		)
		const { validTo: _, ...unbounded } = persistedSetDoc
		const nextSetDoc: Document = {
			...unbounded,
			...(nextValidTo ? { validTo: nextValidTo } : {}),
			...(nextProvenance !== undefined ? { provenance: nextProvenance } : {}),
			revision: currentRevision + 1,
			validFrom: nextValidFrom,
			supersedes: {
				revision: currentRevision,
				type: String(existing.type ?? entry.type),
				key: String(existing.key ?? entry.key),
			},
		}
		if (state === "conflicted") {
			nextSetDoc.conflictsWith = [
				{
					revision: currentRevision,
					type: String(existing.type ?? entry.type),
					key: String(existing.key ?? entry.key),
				},
			]
		}

		// A new open-ended window must not inherit the old end; $set never removes
		// an unspecified field. (#32 F2)
		const nextUnset: Document = {}
		if (!nextValidTo && existing.validTo != null) {
			nextUnset.validTo = ""
		}
		if (reactivating) {
			nextUnset.invalidatedBy = ""
		}

		// (P2.5 a) compare-and-swap: no upsert here — the document existed at
		// findOne time, so a match failure means the revision moved under us
		// (concurrent writer) or the document was deleted; both are resolved by
		// the retry loop re-reading, not by resurrecting from a stale snapshot.
		const updateResult = await collection.updateOne(
			revisionCasFilter(identityFilter, existing),
			{
				$set: nextSetDoc,
				$setOnInsert: {
					createdAt:
						existing.createdAt instanceof Date ? existing.createdAt : now,
					openedCount:
						typeof existing.openedCount === "number" ? existing.openedCount : 0,
				},
				...(Object.keys(nextUnset).length > 0 ? { $unset: nextUnset } : {}),
			},
			session ? { session } : {},
		)
		if (updateResult.matchedCount === 0) {
			throw new StructuredMemoryRevisionConflictError(
				`structured memory update raced on ${entry.type}:${entry.key} at revision ${currentRevision}`,
			)
		}
		// After the swap, so a losing writer never rewrites history. New metadata
		// on the same window moves nothing, so older windows stay as they are.
		if (!keepsWindow) {
			await closeRevisionWindowsAt(
				revisions,
				{
					...historyIdentity,
					...(nextValidTo ? { validFrom: { $lt: nextValidTo } } : {}),
				},
				nextValidFrom,
				session,
			)
		}
		return {
			upserted: false,
			id: entry.key,
			revision: currentRevision + 1,
			changed: true,
		}
	}

	// (P2.5 a) revision-CAS retry: see withRevisionCasRetry. Exactly one writer
	// lands revision N+1 — the loser re-reads and either lands N+2 or
	// short-circuits on the event receipt.
	const persist = async (
		session?: ClientSession,
	): Promise<Awaited<ReturnType<typeof persistOnce>>> => {
		if (session) {
			return persistOnce(session)
		}
		return withRevisionCasRetry(() => persistOnce())
	}

	// Fleet audit P1-2: the committed-loser race. A concurrent writer that
	// commits between our findOne and our upsert makes the unique identity
	// index reject the insert with E11000; re-running once finds the winner's
	// document and applies this write as an update. Only for sessionless runs —
	// inside a caller transaction, aborting is correct.
	const persistWithDuplicateKeyRetry = async (): Promise<
		Awaited<ReturnType<typeof persist>>
	> => {
		try {
			return await persist()
		} catch (err) {
			if (!isDuplicateKeyError(err)) {
				throw err
			}
			return await persist()
		}
	}

	const client = params.client
	const outcome = params.session
		? await persist(params.session)
		: client
			? await (async () => {
					const session = client.startSession()
					try {
						let result:
							| {
									upserted: boolean
									id: string
									revision: number
									changed: boolean
									historyOnly?: boolean
							  }
							| undefined
						await session.withTransaction(async () => {
							result = await persist(session)
						}, MAJORITY_TRANSACTION_OPTIONS)
						return (
							result ?? {
								upserted: false,
								id: entry.key,
								revision: 1,
								changed: false,
							}
						)
					} catch (err) {
						throw typedTransactionError(err)
					} finally {
						await session.endSession()
					}
				})()
			: await persistWithDuplicateKeyRetry()
	const historyOnly = outcome.historyOnly ? { historyOnly: true } : {}
	if (!outcome.changed) {
		return {
			upserted: false,
			id: outcome.id,
			changed: false,
			...historyOnly,
		}
	}

	log.info(
		`structured memory ${outcome.upserted ? "created" : "updated"}: type=${entry.type} key=${entry.key} revision=${outcome.revision}`,
	)

	// Side effects: query-cache invalidation + mutation audit trail.
	// When a `session` is provided, the caller's transaction is still open —
	// defer the side effects so they run AFTER the transaction commits (an
	// audit for a write that never commits is a correctness bug). Otherwise
	// run them immediately.
	const runSideEffects = async (session?: ClientSession): Promise<void> => {
		await invalidateQueryCache({
			db,
			prefix,
			agentId: entry.agentId,
			scope,
			scopeRef,
			...(session ? { session, throwOnError: true } : {}),
		})

		// C-017: an automated-mode persist re-embeds the value field
		// server-side — an upsert, a value change, and even a same-value
		// reinforcement all rewrite it, so each changed persist bills one
		// indexing embedding unit. Runs with the other side effects, i.e.
		// after the caller's transaction commits in the session path.
		if (params.embeddingMode === "automated" && !outcome.historyOnly) {
			if (session) {
				await recordEmbeddingSpendInSession({
					db,
					prefix,
					agentId: entry.agentId,
					kind: "indexing",
					units: 1,
					session,
				})
			} else {
				recordEmbeddingSpend(db, prefix, entry.agentId, "indexing", 1)
			}
		}

		const oldSnapshot = existingBeforeWrite
		const changedFields =
			oldSnapshot != null
				? computeChangedFields(oldSnapshot, persistedSetDoc)
				: undefined
		const audit = recordMutation({
			db,
			prefix,
			...(session ? { session } : {}),
			mutation: {
				collectionName: "structured_mem",
				documentId: entry.key,
				operation: oldSnapshot == null ? "create" : "update",
				agentId: entry.agentId,
				oldValue: oldSnapshot ?? null,
				newValue: persistedSetDoc,
				changedFields,
				actorRole: params.actorRole ?? "system",
				...(params.mutationMeta ? { meta: params.mutationMeta } : {}),
			},
		})
		if (session) {
			await audit
		} else {
			void bestEffort("structured-memory-audit", () => audit)
		}
	}

	if (params.session) {
		if (params.transactionalSideEffects === "inline") {
			await runSideEffects(params.session)
			return {
				upserted: outcome.upserted,
				id: outcome.id,
				changed: outcome.changed,
				...historyOnly,
			}
		}
		// Caller's transaction is still open — defer side effects.
		return {
			upserted: outcome.upserted,
			id: outcome.id,
			changed: outcome.changed,
			...historyOnly,
			pendingSideEffects: runSideEffects,
		}
	}

	await runSideEffects()
	return {
		upserted: outcome.upserted,
		id: outcome.id,
		changed: outcome.changed,
		...historyOnly,
	}
}

// ---------------------------------------------------------------------------
// Lifecycle ergonomics
// ---------------------------------------------------------------------------

export async function getStructuredMemoryByHandle(params: {
	db: Db
	prefix: string
	handle: MemoryStructuredStableHandle
}): Promise<Extract<MemoryLifecycleItem, { family: "structured" }> | null> {
	const doc = await structuredMemCollection(params.db, params.prefix).findOne(
		// P4.4.1: an expired record reads as gone even before the TTL sweep
		// removes it.
		mergeQueryClauses(
			structuredFilterFromHandle(params.handle),
			buildUnexpiredClause(),
		),
	)
	return doc ? structuredLifecycleItemFromDoc(doc) : null
}

export async function updateStructuredMemoryByHandle(params: {
	db: Db
	prefix: string
	handle: MemoryStructuredStableHandle
	patch: StructuredMemoryLifecyclePatch
	embeddingMode: MemoryMongoDBEmbeddingMode
	client?: MongoClient
	actorRole?: MemoryActorRole
	mutationMeta?: MutationMeta
	admission?: AdmissionToken
}): Promise<Extract<MemoryLifecycleItem, { family: "structured" }> | null> {
	if (
		params.admission &&
		(params.admission.kind !== "admission" ||
			params.admission.agentId !== params.handle.agentId)
	)
		throw new ErasureGateConflictError(params.handle.agentId)
	const collection = structuredMemCollection(params.db, params.prefix)
	const existing = await collection.findOne(
		structuredFilterFromHandle(params.handle),
	)
	if (!existing) {
		return null
	}
	// (P2.5 d/f) enforce the handle's pinned state and revision, then carry
	// the observed revision into the write as a compare-and-swap precondition:
	// a concurrent writer between this read and the write surfaces as a
	// permanent MemoryLifecycleConflictError instead of a silent overwrite.
	const currentRevision = enforceStructuredHandleFreshness({
		handle: params.handle,
		existing,
		rejectInvalidated: true,
	})
	const write = await writeStructuredMemory({
		db: params.db,
		prefix: params.prefix,
		entry: structuredEntryFromDoc(existing, params.patch),
		embeddingMode: params.embeddingMode,
		client: params.client,
		actorRole: params.actorRole,
		mutationMeta: params.mutationMeta,
		expectedRevision: currentRevision,
		admission: params.admission,
	})
	if (write.quarantined) {
		// C-008: the merged entry tripped the tier-1 classifier and the patch
		// content is held in memory_quarantine for review. Throwing keeps the
		// patch honest — without it the caller would read back the unpatched
		// document and mistake a held patch for an applied one.
		throw new MemoryQuarantinedWriteError(write.id, write.matchedPatterns ?? [])
	}
	return getStructuredMemoryByHandle(params)
}

export async function invalidateStructuredMemoryByHandle(params: {
	db: Db
	prefix: string
	handle: MemoryStructuredStableHandle
	expectedId?: unknown
	invalidatedBy?: Record<string, unknown>
	client?: MongoClient
	session?: ClientSession
	transactionalSideEffects?: "defer" | "inline"
	actorRole?: MemoryActorRole
	mutationMeta?: MutationMeta
	admission?: AdmissionToken
}): Promise<Extract<MemoryLifecycleItem, { family: "structured" }> | null> {
	const { admission, ...rest } = params
	if (admission) {
		if (params.session)
			throw new Error(
				"admitted structured invalidation cannot use an external session",
			)
		if (
			admission.kind !== "admission" ||
			admission.agentId !== params.handle.agentId
		)
			throw new ErasureGateConflictError(params.handle.agentId)
		return withFencedWrite({
			db: params.db,
			prefix: params.prefix,
			token: admission,
			fn: (session) =>
				invalidateStructuredMemoryByHandle({
					...rest,
					session,
					transactionalSideEffects: "inline",
				}),
		})
	}
	const collection = structuredMemCollection(params.db, params.prefix)
	const revisions = structuredMemRevisionsCollection(params.db, params.prefix)
	const filter: Document = {
		...structuredFilterFromHandle(params.handle),
		...(params.expectedId !== undefined ? { _id: params.expectedId } : {}),
	}
	const now = new Date()
	let oldSnapshot: Document | null = null
	let newSnapshot: Document | null = null
	let changed = false

	const persist = async (session?: ClientSession) => {
		const existing = await collection.findOne(
			filter,
			session ? { session } : undefined,
		)
		if (!existing) {
			return
		}
		oldSnapshot = existing
		// (P2.5 f) a stale handle must not invalidate a record that has moved
		// on. Re-invalidating an already-invalidated record stays an idempotent
		// no-op, but only for a handle that still pins the current revision.
		const currentRevision = enforceStructuredHandleFreshness({
			handle: params.handle,
			existing,
			rejectInvalidated: false,
		})
		if (structuredStateFromDoc(existing) === "invalidated") {
			newSnapshot = existing
			return
		}
		const scope =
			typeof existing.scope === "string"
				? (existing.scope as MemoryScope)
				: params.handle.scope
		const scopeRef = String(existing.scopeRef ?? params.handle.scopeRef)
		// E11000-tolerant: a retried CAS attempt already recorded this exact
		// revision snapshot.
		await insertRevisionSnapshot(
			revisions,
			buildRevisionDoc({ existing, scope, scopeRef, now }),
			session,
		)
		// (P2.5 f) compare-and-swap: the invalidation applies only if the
		// document is still at the revision we read; a concurrent writer
		// between our read and this update makes the filter match nothing and
		// the retry loop (or withTransaction) re-reads.
		const invalidateResult = await collection.updateOne(
			revisionCasFilter(filter, existing),
			{
				$set: {
					state: "invalidated",
					validTo:
						existing.validTo instanceof Date && existing.validTo <= now
							? existing.validTo
							: now,
					updatedAt: now,
					revision: currentRevision + 1,
					invalidatedBy: params.invalidatedBy ?? { reason: "lifecycle" },
				},
			},
			session ? { session } : {},
		)
		if (invalidateResult.matchedCount === 0) {
			throw new StructuredMemoryRevisionConflictError(
				`structured memory invalidation raced on ${params.handle.structured.type}:${params.handle.structured.key} at revision ${currentRevision}`,
			)
		}
		newSnapshot = await collection.findOne(
			filter,
			session ? { session } : undefined,
		)
		changed = true
	}

	if (params.session) {
		await persist(params.session)
	} else if (params.client) {
		const session = params.client.startSession()
		try {
			await session.withTransaction(async () => {
				await persist(session)
			}, MAJORITY_TRANSACTION_OPTIONS)
		} catch (err) {
			throw typedTransactionError(err)
		} finally {
			await session.endSession()
		}
	} else {
		await withRevisionCasRetry(() => persist())
	}

	if (!newSnapshot) {
		return null
	}
	const persistedSnapshot = newSnapshot
	if (changed) {
		const runSideEffects = async (session?: ClientSession): Promise<void> => {
			await invalidateQueryCache({
				db: params.db,
				prefix: params.prefix,
				agentId: params.handle.agentId,
				scope: params.handle.scope,
				scopeRef: params.handle.scopeRef,
				...(session ? { session, throwOnError: true } : {}),
			})
			const audit = recordMutation({
				db: params.db,
				prefix: params.prefix,
				...(session ? { session } : {}),
				mutation: {
					collectionName: "structured_mem",
					documentId: structuredHandleFromDoc(persistedSnapshot).id,
					operation: "invalidate",
					agentId: params.handle.agentId,
					oldValue: oldSnapshot,
					newValue: persistedSnapshot,
					changedFields: ["state", "validTo", "revision", "invalidatedBy"],
					actorRole: params.actorRole ?? "system",
					severity: "warning",
					...(params.mutationMeta ? { meta: params.mutationMeta } : {}),
				},
			})
			if (session) {
				await audit
			} else {
				void bestEffort("structured-memory-invalidate-audit", () => audit)
			}
		}
		if (params.session && params.transactionalSideEffects === "inline") {
			await runSideEffects(params.session)
		} else if (!params.session) {
			await runSideEffects()
		}
	}
	return structuredLifecycleItemFromDoc(persistedSnapshot)
}

export async function applyStructuredMemoryFeedbackByHandle(params: {
	db: Db
	prefix: string
	handle: MemoryStructuredStableHandle
	signal: MemoryFeedbackSignal
	patch?: StructuredMemoryLifecyclePatch
	invalidatedBy?: Record<string, unknown>
	note?: string
	embeddingMode: MemoryMongoDBEmbeddingMode
	client?: MongoClient
	actorRole?: MemoryActorRole
	admission?: AdmissionToken
}): Promise<Extract<MemoryLifecycleItem, { family: "structured" }> | null> {
	const { admission } = params
	if (
		admission &&
		(admission.kind !== "admission" ||
			admission.agentId !== params.handle.agentId)
	)
		throw new ErasureGateConflictError(params.handle.agentId)
	const actorRole = params.actorRole ?? "user"
	const mutationMeta: MutationMeta = {
		source: "memory-feedback",
		signal: params.signal,
		...(typeof params.note === "string" && params.note.trim()
			? { note: params.note }
			: {}),
	}

	if (params.signal === "correct") {
		if (!params.patch || Object.keys(params.patch).length === 0) {
			throw new Error("correct feedback requires a structured patch")
		}
		return updateStructuredMemoryByHandle({
			db: params.db,
			prefix: params.prefix,
			handle: params.handle,
			patch: params.patch,
			embeddingMode: params.embeddingMode,
			client: params.client,
			actorRole,
			mutationMeta,
			admission,
		})
	}

	if (params.signal === "irrelevant") {
		return invalidateStructuredMemoryByHandle({
			db: params.db,
			prefix: params.prefix,
			handle: params.handle,
			invalidatedBy:
				params.invalidatedBy ??
				({
					reason: "feedback",
					signal: "irrelevant",
					...(typeof params.note === "string" && params.note.trim()
						? { note: params.note }
						: {}),
				} as Record<string, unknown>),
			client: params.client,
			actorRole,
			mutationMeta,
			admission,
		})
	}

	const confirmFeedback = async (session?: ClientSession) => {
		const collection = structuredMemCollection(params.db, params.prefix)
		const filter = structuredFilterFromHandle(params.handle)
		const now = new Date()
		// (P2.5 f) enforce the handle's pinned state and revision BEFORE the
		// confirmation $inc, and pin the update filter to the observed revision:
		// a stale handle must never reinforce a record that has moved on (or been
		// invalidated) since the handle was issued.
		const confirm = async (): Promise<Document | null> => {
			const existing = await collection.findOne(
				filter,
				session ? { session } : undefined,
			)
			if (!existing) {
				return null
			}
			const currentRevision = enforceStructuredHandleFreshness({
				handle: params.handle,
				existing,
				rejectInvalidated: true,
			})
			const oldSnapshot = await collection.findOneAndUpdate(
				revisionCasFilter(filter, existing),
				{
					$set: {
						lastConfirmedAt: now,
						updatedAt: now,
					},
					$inc: {
						reinforcementCount: 1,
					},
				},
				{ returnDocument: "before", ...(session ? { session } : {}) },
			)
			if (!oldSnapshot) {
				throw new StructuredMemoryRevisionConflictError(
					`structured memory confirmation raced on ${params.handle.structured.type}:${params.handle.structured.key} at revision ${currentRevision}`,
				)
			}
			return oldSnapshot
		}
		const oldSnapshot = session
			? await confirm()
			: await withRevisionCasRetry(confirm)
		if (!oldSnapshot) {
			return null
		}
		const updated = applyStructuredConfirmationSnapshot(oldSnapshot, now)
		if (session) {
			await invalidateQueryCache({
				db: params.db,
				prefix: params.prefix,
				agentId: params.handle.agentId,
				scope: params.handle.scope,
				scopeRef: params.handle.scopeRef,
				session,
				throwOnError: true,
			})
		}
		const audit = recordMutation({
			db: params.db,
			prefix: params.prefix,
			...(session ? { session } : {}),
			mutation: {
				collectionName: "structured_mem",
				documentId: structuredHandleFromDoc(updated).id,
				operation: "update",
				agentId: params.handle.agentId,
				oldValue: oldSnapshot,
				newValue: updated,
				changedFields: ["reinforcementCount", "lastConfirmedAt"],
				actorRole,
				meta: mutationMeta,
			},
		})
		if (session) {
			await audit
		} else {
			void bestEffort("structured-memory-feedback-audit", () => audit)
		}
		return structuredLifecycleItemFromDoc(updated)
	}
	return admission
		? withFencedWrite({
				db: params.db,
				prefix: params.prefix,
				token: admission,
				fn: confirmFeedback,
			})
		: confirmFeedback()
}

export async function getStructuredMemoryHistoryByHandle(params: {
	db: Db
	prefix: string
	handle: MemoryStructuredStableHandle
	limit?: number
}): Promise<
	Array<
		Extract<MemoryLifecycleItem, { family: "structured" }> & {
			historyKind: "revision" | "current"
			supersededAt?: Date
		}
	>
> {
	const requested =
		typeof params.limit === "number" && Number.isFinite(params.limit)
			? params.limit
			: 50
	const maxItems = Math.max(1, Math.min(requested, 200))
	const filter = structuredFilterFromHandle(params.handle)
	const current = await structuredMemCollection(
		params.db,
		params.prefix,
	).findOne(filter)
	if (!current) {
		return []
	}
	const revisionLimit = Math.max(0, maxItems - 1)
	const revisionDocs =
		revisionLimit > 0
			? await structuredMemRevisionsCollection(params.db, params.prefix)
					.find(
						{ ...filter, structuredId: { $eq: current._id } },
						{ sort: { revision: -1 }, limit: revisionLimit },
					)
					.toArray()
			: []

	const entries: Array<
		Extract<MemoryLifecycleItem, { family: "structured" }> & {
			historyKind: "revision" | "current"
			supersededAt?: Date
		}
	> = revisionDocs
		.toSorted(
			(a, b) => structuredRevisionFromDoc(a) - structuredRevisionFromDoc(b),
		)
		.map((doc) => ({
			...structuredLifecycleItemFromDoc(doc),
			historyKind: "revision" as const,
			...(doc.supersededAt instanceof Date
				? { supersededAt: doc.supersededAt }
				: {}),
		}))
	if (current) {
		entries.push({
			...structuredLifecycleItemFromDoc(current),
			historyKind: "current" as const,
		})
	}
	return entries
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function toStructuredResult(doc: Document): MemorySearchResult {
	const params = new URLSearchParams()
	if (typeof doc.scope === "string") {
		params.set("scope", doc.scope)
	}
	if (typeof doc.scopeRef === "string") {
		params.set("scopeRef", doc.scopeRef)
	}
	const locator = `structured:${doc.type ?? "unknown"}:${doc.key ?? ""}${
		params.size > 0 ? `?${params.toString()}` : ""
	}`
	return {
		path: locator,
		// W01: the canonicalId (no scope suffix — scope/scopeRef ride as
		// result fields, matching the discovery-projections convention) lets
		// recordSearchAccess derive the full owning identity instead of
		// skipping structured results entirely.
		canonicalId: `structured:${doc.type ?? "unknown"}:${doc.key ?? ""}`,
		startLine: 0,
		endLine: 0,
		score: typeof doc.score === "number" ? Number(doc.score.toFixed(6)) : 0,
		snippet: typeof doc.value === "string" ? doc.value.slice(0, 700) : "",
		source: "structured",
		sourceType: "structured",
		// RET-09: structured records are agent-curated observations; the
		// store writes no user/agent attribution field, so the conservative
		// derivation applies (never user-authored without evidence).
		derivation: "derived",
		...(typeof doc.sessionId === "string" ? { sessionId: doc.sessionId } : {}),
		...(doc.updatedAt instanceof Date ? { timestamp: doc.updatedAt } : {}),
		...(typeof doc.scope === "string"
			? { scope: doc.scope as MemoryScope }
			: {}),
		...(typeof doc.scopeRef === "string" ? { scopeRef: doc.scopeRef } : {}),
		...(typeof doc.state === "string" ? { state: doc.state } : {}),
		...(doc.provenance && typeof doc.provenance === "object"
			? {
					provenance: {
						...(doc.provenance as Record<string, unknown>),
						...(doc.artifact && typeof doc.artifact === "object"
							? { artifact: doc.artifact }
							: {}),
					},
				}
			: doc.artifact && typeof doc.artifact === "object"
				? { provenance: { artifact: doc.artifact } }
				: {}),
		...(Array.isArray(doc.sourceEventIds)
			? {
					sourceEventIds: doc.sourceEventIds.filter(
						(value): value is string => typeof value === "string",
					),
				}
			: Array.isArray(
						(doc.provenance as { sourceEventIds?: unknown[] } | undefined)
							?.sourceEventIds,
					)
				? {
						sourceEventIds: (
							doc.provenance as { sourceEventIds: unknown[] }
						).sourceEventIds.filter(
							(value): value is string => typeof value === "string",
						),
					}
				: {}),
		...(typeof doc.sourceReliability === "number"
			? { sourceReliability: doc.sourceReliability }
			: {}),
		...(typeof doc.reinforcementCount === "number"
			? { reinforcementCount: doc.reinforcementCount }
			: {}),
		...(doc.validFrom instanceof Date ? { validFrom: doc.validFrom } : {}),
		...(doc.validTo instanceof Date ? { validTo: doc.validTo } : {}),
		...(doc.reviewAt instanceof Date ? { reviewAt: doc.reviewAt } : {}),
		...(doc.lastConfirmedAt instanceof Date
			? { lastConfirmedAt: doc.lastConfirmedAt }
			: {}),
		...(typeof doc.confidence === "number"
			? { confidence: doc.confidence }
			: {}),
	}
}

export async function searchStructuredMemory(
	collection: Collection,
	query: string,
	queryVector: number[] | null,
	opts: {
		maxResults: number
		minScore?: number
		filter?: {
			type?: string
			tags?: string[]
			agentId?: string
			scope?: MemoryScope
			scopeRef?: string
			state?: StructuredMemoryState | StructuredMemoryState[]
			salience?: StructuredMemorySalience[]
			temporalScope?: StructuredMemoryTemporalScope[]
			currentOnly?: boolean
			asOf?: Date
		}
		capabilities: DetectedCapabilities
		vectorIndexName: string
		/** The structured_mem_text Search index name for the text tier. */
		textIndexName?: string
		embeddingMode: MemoryMongoDBEmbeddingMode
		queryEmbeddingModel?: MemoryMongoDBQueryEmbeddingModel
		numCandidates?: number
		explain?: SearchExplainOptions
		onTierOutcome?: SearchTierOutcomeSink
	},
): Promise<MemorySearchResult[]> {
	const minScore = opts.minScore ?? 0.1
	const canVector = opts.capabilities.vectorSearch

	const numCandidates = Math.min(
		opts.numCandidates ?? Math.max(opts.maxResults * 20, 100),
		MONGODB_MAX_NUM_CANDIDATES,
	)
	const currentAsOf = opts.filter?.currentOnly
		? resolveTemporalAsOf(opts.filter.asOf)
		: undefined
	const buildSearchFilter = (): Document => {
		const filter: Document = {}
		if (opts.filter?.type) {
			filter.type = opts.filter.type
		}
		if (opts.filter?.tags?.length) {
			filter.tags = { $in: opts.filter.tags }
		}
		if (opts.filter?.agentId) {
			filter.agentId = opts.filter.agentId
		}
		if (opts.filter?.scope) {
			filter.scope = opts.filter.scope
		}
		if (opts.filter?.scopeRef) {
			filter.scopeRef = opts.filter.scopeRef
		}
		if (!opts.filter?.currentOnly && opts.filter?.state) {
			filter.state = Array.isArray(opts.filter.state)
				? { $in: opts.filter.state }
				: opts.filter.state
		}
		if (opts.filter?.salience?.length) {
			filter.salience = { $in: opts.filter.salience }
		}
		if (opts.filter?.temporalScope?.length) {
			filter.temporalScope = { $in: opts.filter.temporalScope }
		}
		if (!opts.filter?.currentOnly) {
			return filter
		}
		const requestedState = opts.filter.state
		const currentStateClause =
			Array.isArray(requestedState) && requestedState.length > 0
				? { state: { $in: requestedState } }
				: typeof requestedState === "string" && requestedState
					? { state: requestedState }
					: { state: "active" }
		return mergeQueryClauses(
			filter,
			currentStateClause,
			buildCurrentValidityClause({ asOf: currentAsOf }),
		)
	}

	// #101 / matrix 1d: the vector tier, then — only after a SUCCESSFUL zero
	// hit — the structured_mem_text $search tier. Classic $text is gone (its
	// BSON index is never created where Search exists). An error or a budget
	// denial is a typed throw at its tier; a lane with neither tier available
	// is a typed lane-unavailable failure, never a silent [].
	const canText = isTextSearchTierAvailable(
		opts.capabilities,
		opts.textIndexName,
	)
	if (!canVector && !canText) {
		throw new SearchLaneUnavailableError()
	}
	const report = (stage: "vector" | "atlas-search", count: number): void => {
		opts.onTierOutcome?.({
			stage,
			outcome: count > 0 ? "ok" : "ok-empty",
			...(count > 0 ? {} : { reason: "zero-hits" as const }),
			resultCount: count,
		})
	}
	const projection = {
		_id: 0,
		type: 1,
		key: 1,
		value: 1,
		context: 1,
		confidence: 1,
		tags: 1,
		scope: 1,
		scopeRef: 1,
		state: 1,
		salience: 1,
		temporalScope: 1,
		sessionId: 1,
		updatedAt: 1,
		provenance: 1,
		sourceEventIds: 1,
		sourceReliability: 1,
		reinforcementCount: 1,
		validFrom: 1,
		validTo: 1,
		reviewAt: 1,
		lastConfirmedAt: 1,
		artifact: 1,
	}

	if (!canVector) {
		opts.onTierOutcome?.({
			stage: "vector",
			outcome: "not-applicable",
			reason: "capability-absent",
		})
	} else {
		const filter = buildSearchFilter()
		// F5: shared stage builder; a refused embed throws budget-denied.
		const vsStage = buildVectorSearchStage({
			queryVector,
			queryText: query,
			embeddingMode: opts.embeddingMode,
			model: opts.queryEmbeddingModel,
			indexName: opts.vectorIndexName,
			numCandidates,
			limit: opts.maxResults,
			filter: Object.keys(filter).length > 0 ? filter : undefined,
			textFieldPath: "value", // structured memory stores text in "value" field
			// Authoritative serving hydrates the full current document from
			// mongod (the documented default); storedSource may return stale
			// data and would defeat the post-stage freshness $match below.
			returnStoredSource: false,
			stage: "vector",
		})

		if (!vsStage) {
			opts.onTierOutcome?.({
				stage: "vector",
				outcome: "not-applicable",
				reason: "empty-query",
			})
		} else {
			const pipeline: Document[] = [
				{ $vectorSearch: vsStage },
				// Re-validate the full filter against the hydrated document —
				// the ANN prefilter runs against the indexed copy, which can
				// lag the latest write.
				...freshnessRevalidationStages(filter),
				// P4.4.1: exclude expired docs AFTER $vectorSearch — the serving
				// vector index does not declare expiresAt as a filter field, so
				// the exclusion cannot live in the ANN prefilter. The TTL sweep
				// deletes these docs within ~60s, bounding the starvation risk.
				{ $match: buildUnexpiredClause() },
				{ $limit: opts.maxResults },
				{
					$project: {
						...projection,
						score: { $meta: "vectorSearchScore" },
					},
				},
			]

			if (opts.explain?.enabled) {
				try {
					const cursor = collection.aggregate(pipeline) as unknown as {
						explain?: (verbosity?: string) => Promise<unknown>
					}
					if (typeof cursor.explain === "function") {
						const explained = await cursor.explain("executionStats")
						opts.explain.onArtifact?.({
							artifactType: "vectorExplain",
							summary: {
								source: "structured",
								...summarizeExplain(explained),
							},
							...(opts.explain.deep ? { rawExplain: explained } : {}),
						})
					}
				} catch (err) {
					reportExplainFailure(err, opts.onTierOutcome)
				}
			}

			let docs: Document[]
			try {
				docs = await runSearchAggregateWithRetry(collection, pipeline, {
					stage: "vector",
				})
			} catch (err) {
				throw toTypedSearchError(err, "vector")
			}
			const results = docs
				.map(toStructuredResult)
				.filter((r) => r.score >= minScore)
			report("vector", results.length)
			if (results.length > 0 || !canText) {
				if (!canText) {
					opts.onTierOutcome?.({
						stage: "atlas-search",
						outcome: "not-applicable",
						reason: "capability-absent",
					})
				}
				return results
			}
		}
		if (!canText) {
			opts.onTierOutcome?.({
				stage: "atlas-search",
				outcome: "not-applicable",
				reason: "capability-absent",
			})
			return []
		}
	}

	// R2: the structured_mem_text tier, modeled on the procedures tier. Its
	// compound filter carries only the token-mapped paths; everything else
	// (the validity clauses) is enforced by the post-stage revalidation, so
	// an unmapped path can never silently match nothing.
	if (!query.trim()) {
		opts.onTierOutcome?.({
			stage: "atlas-search",
			outcome: "not-applicable",
			reason: "empty-query",
		})
		return []
	}
	const textFilter = buildSearchFilter()
	const { compoundFilter } = splitAtlasSearchFilter(textFilter)
	const mappedFilter = compoundFilter?.filter((clause) =>
		STRUCTURED_TEXT_FILTER_PATHS.has(atlasSearchClausePath(clause) ?? ""),
	)
	const textPipeline: Document[] = [
		{
			$search: {
				index: opts.textIndexName,
				compound: {
					must: [{ text: { query, path: ["value", "context"] } }],
					...(mappedFilter?.length ? { filter: mappedFilter } : {}),
				},
			},
		},
		...freshnessRevalidationStages(textFilter),
		// P4.4.1: hide expired docs until the TTL sweep removes them.
		{ $match: buildUnexpiredClause() },
		{ $limit: opts.maxResults },
		{ $project: { ...projection, score: { $meta: "searchScore" } } },
	]
	if (opts.explain?.enabled) {
		opts.explain.onArtifact?.({
			artifactType: "searchExplain",
			summary: { source: "structured", method: "atlas-search" },
		})
	}
	let textDocs: Document[]
	try {
		textDocs = await runSearchAggregateWithRetry(collection, textPipeline, {
			stage: "atlas-search",
		})
	} catch (err) {
		throw toTypedSearchError(err, "atlas-search")
	}
	const textResults = textDocs
		.map(toStructuredResult)
		.filter((r) => r.score >= minScore)
	report("atlas-search", textResults.length)
	return textResults
}
