import { randomUUID } from "node:crypto"
import type { OperationRunContext } from "./mongodb-operation-accounting.js"
import { isDuplicateKeyError } from "./internal.js"
import { settledFailureMeta } from "./query-diagnostics.js"
import { recordEmbeddingSpendInSession } from "./mongodb-cost-ledger.js"
import { extractStructuredCandidatesFromEvent } from "./mongodb-derived-memory.js"
import {
	buildCanonicalEventDocument,
	sessionPlaces,
	classifyBulkInsertError,
	EVENT_IDEMPOTENCY_REPLAY_PROJECTION,
	eventReplayMatches,
	type EventReplayDocument,
	type EventWriteInput,
	findExistingEventsForReplay,
	isStoredEventReplayDocument,
	projectEventChunk,
	projectEventChunksBatch,
	writeEvent,
	IdempotencyConflictError,
	pruneIdempotencyFingerprints,
	resolveIdempotencyRetentionDays,
	IDEMPOTENCY_FINGERPRINT_PRUNE_INTERVAL_MS,
} from "./mongodb-events.js"
import {
	ForgottenMessageError,
	forgottenKeys,
} from "./mongodb-forgotten-keys.js"
import {
	EVENT_IDENTITY_READ_OPTIONS,
	type EventMetadataWriteOptions,
	eventMetadataMatchesPersistedForm,
} from "./mongodb-event-metadata-identity.js"
import { computeIdempotencyFingerprint } from "./mongodb-idempotency-fingerprint.js"
import type { CanonicalEvent } from "./mongodb-events.js"
import { updateLaneCoverage } from "./mongodb-lane-coverage.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { recordIngestRun, recordProjectionRun } from "./mongodb-ops.js"
import {
	createMemoryJob,
	createMemoryJobsBatch,
	type MemoryJobBatchInput,
} from "./mongodb-memory-jobs.js"
import { QueryCacheInvalidationCoalescer } from "./mongodb-query-cache-invalidation.js"
import { invalidateQueryCache } from "./mongodb-query-cache.js"
import { emitTelemetry } from "./mongodb-telemetry.js"
import { chunksCollection, eventsCollection } from "./mongodb-schema.js"
import {
	annotateUncertainCommit,
	assertSearchBarrierTargets,
	awaitSearchBarrier,
	mintSearchWriteToken,
	type SearchBarrierRequest,
	type SearchBarrierResult,
} from "./mongodb-search-barrier.js"
import { resolveScopeIdentity } from "./mongodb-scope.js"
import {
	buildEventLifecycleClause,
	resolveWriteExpiresAt,
} from "./mongodb-temporal.js"
import { resolveDefaultScope } from "./backend-config.js"
import {
	type AdmissionToken,
	captureAdmissionToken,
	ErasureGateConflictError,
	withFencedWrite,
} from "./mongodb-write-fence.js"
import type { MemoryScope } from "@memongo/lib"
import { ObjectId } from "mongodb"
import type { ClientSession, Document } from "mongodb"
import { createSubsystemLogger } from "@memongo/lib"

const log = createSubsystemLogger("memory:mongodb")

type BatchEventWriteReceipt =
	| {
			ok: true
			eventId: string
			chunkCreated: boolean
			replayed?: boolean
	  }
	| {
			ok: false
			code: "IDEMPOTENCY_CONFLICT" | "WRITE_ERROR"
			message: string
	  }

type PreparedBatchItem = {
	index: number
	input: EventWriteInput
	event: CanonicalEvent
	job?: MemoryJobBatchInput
}

type PreparedBatchGroup = {
	idempotencyKey?: string
	members: PreparedBatchItem[]
}

type BatchRoundDraft = {
	receipts: Map<number, BatchEventWriteReceipt>
	inserted: PreparedBatchItem[]
	chunksCreated: number
}

type AttributableEventIssue = {
	kind: "validation" | "idempotency-duplicate"
	originalIndex: number
	message: string
}

class AttributableEventBatchAbort extends Error {
	readonly issues: AttributableEventIssue[]
	readonly attemptedIndexes: number[]

	constructor(
		issues: AttributableEventIssue[],
		attemptedIndexes: number[],
		cause: unknown,
	) {
		super("transactional event insert had attributable item errors", {
			cause,
		})
		this.name = "AttributableEventBatchAbort"
		this.issues = issues
		this.attemptedIndexes = attemptedIndexes
	}
}

class BatchBodyAbort extends Error {
	readonly attemptedIndexes: number[]

	constructor(cause: unknown, attemptedIndexes: number[] = []) {
		super(cause instanceof Error ? cause.message : String(cause), { cause })
		this.name = "BatchBodyAbort"
		this.attemptedIndexes = attemptedIndexes
	}
}

/** Claimable as soon as it commits: it commits with the event it reads. */
function extractionJob(
	event: Pick<CanonicalEvent, "eventId" | "agentId" | "scope" | "scopeRef">,
	admissionEpoch: number,
): MemoryJobBatchInput {
	return {
		jobId: `extraction-${event.eventId}`,
		jobType: "extraction",
		agentId: event.agentId,
		admissionEpoch,
		status: "pending",
		metadata: { eventId: event.eventId },
		payload: {
			eventId: event.eventId,
			scope: event.scope,
			scopeRef: event.scopeRef,
		},
	}
}

function hasMongoErrorLabel(err: unknown, label: string): boolean {
	const hasErrorLabel = (err as { hasErrorLabel?: (value: string) => boolean })
		?.hasErrorLabel
	return (
		typeof hasErrorLabel === "function" &&
		hasErrorLabel.call(err, label) === true
	)
}

function isIdempotencyIndexWriteError(writeError: {
	errmsg?: string
	errInfo?: Document
}): boolean {
	const keyPattern = writeError.errInfo?.keyPattern
	if (keyPattern && typeof keyPattern === "object") {
		const keys = Object.keys(keyPattern)
		if (
			keys.length === 2 &&
			keys.includes("agentId") &&
			keys.includes("idempotencyKey")
		) {
			return true
		}
	}
	return (
		writeError.errmsg?.includes("index: uq_events_agent_idempotency_key ") ===
		true
	)
}

function classifyAttributableEventBatchAbort(
	err: unknown,
	leaders: PreparedBatchItem[],
): AttributableEventIssue[] | undefined {
	const outcome = classifyBulkInsertError(err)
	const rawWriteErrors = (
		err as {
			writeErrors?: unknown
		}
	)?.writeErrors
	if (
		outcome.kind !== "item-errors" ||
		outcome.writeConcernError ||
		outcome.writeErrors.length === 0 ||
		!Array.isArray(rawWriteErrors) ||
		rawWriteErrors.length !== outcome.writeErrors.length
	) {
		return undefined
	}
	const seen = new Set<number>()
	const issues: AttributableEventIssue[] = []
	for (const writeError of outcome.writeErrors) {
		if (
			!Number.isInteger(writeError.index) ||
			writeError.index < 0 ||
			writeError.index >= leaders.length ||
			seen.has(writeError.index)
		) {
			return undefined
		}
		seen.add(writeError.index)
		const leader = leaders[writeError.index]
		if (writeError.code === 121) {
			issues.push({
				kind: "validation",
				originalIndex: leader.index,
				message: writeError.errmsg ?? "event validation failed",
			})
			continue
		}
		if (
			writeError.code === 11000 &&
			leader.event.idempotencyKey &&
			isIdempotencyIndexWriteError(writeError)
		) {
			issues.push({
				kind: "idempotency-duplicate",
				originalIndex: leader.index,
				message: writeError.errmsg ?? "event insert failed",
			})
			continue
		}
		return undefined
	}
	return issues
}

function batchWriteError(message: string): BatchEventWriteReceipt {
	return { ok: false, code: "WRITE_ERROR", message }
}

function replayMatches(
	stored: EventReplayDocument,
	item: PreparedBatchItem,
	writeOptions: EventMetadataWriteOptions,
): boolean {
	const fingerprintOrLegacyFieldsMatch = stored.idempotencyFingerprint
		? stored.idempotencyFingerprint === item.event.idempotencyFingerprint
		: stored.role === item.event.role &&
			stored.body === item.event.body &&
			(stored.sessionId ?? undefined) === item.event.sessionId &&
			stored.scope === item.event.scope &&
			stored.scopeRef === item.event.scopeRef
	if (!fingerprintOrLegacyFieldsMatch) {
		return false
	}
	return eventMetadataMatchesPersistedForm(
		stored.metadata ?? {},
		item.input.metadata ?? {},
		writeOptions,
	)
}

function mintedAttemptMatches(
	stored: EventReplayDocument,
	item: PreparedBatchItem,
	writeOptions: EventMetadataWriteOptions,
): boolean {
	if (stored.eventId !== item.event.eventId) {
		return false
	}
	for (const field of ["invalidAt", "expiresAt"] as const) {
		if (Object.hasOwn(stored, field) !== Object.hasOwn(item.event, field)) {
			return false
		}
	}
	return eventReplayMatches(
		stored,
		item.event,
		{
			...item.input,
			timestamp: item.event.timestamp,
			validAt: item.event.validAt,
		},
		writeOptions,
	)
}

function draftGroupAgainstWinner(params: {
	group: PreparedBatchGroup
	stored: Document
	writeOptions: EventMetadataWriteOptions
}): Map<number, BatchEventWriteReceipt> {
	const receipts = new Map<number, BatchEventWriteReceipt>()
	if (!isStoredEventReplayDocument(params.stored)) {
		for (const member of params.group.members) {
			receipts.set(
				member.index,
				batchWriteError(
					"idempotency replay identity unconfirmed; stored event was malformed",
				),
			)
		}
		return receipts
	}
	for (const member of params.group.members) {
		try {
			if (replayMatches(params.stored, member, params.writeOptions)) {
				receipts.set(member.index, {
					ok: true,
					eventId: params.stored.eventId,
					chunkCreated: false,
					replayed: true,
				})
			} else {
				receipts.set(member.index, {
					ok: false,
					code: "IDEMPOTENCY_CONFLICT",
					message: "idempotency key was reused with a different payload",
				})
			}
		} catch {
			receipts.set(
				member.index,
				batchWriteError(
					"idempotency payload comparison could not be completed",
				),
			)
		}
	}
	return receipts
}

function draftInsertedGroup(params: {
	group: PreparedBatchGroup
	writeOptions: EventMetadataWriteOptions
	chunkCreated: boolean
}): Map<number, BatchEventWriteReceipt> {
	const [leader, ...followers] = params.group.members
	const receipts = new Map<number, BatchEventWriteReceipt>([
		[
			leader.index,
			{
				ok: true,
				eventId: leader.event.eventId,
				chunkCreated: params.chunkCreated,
			},
		],
	])
	for (const follower of followers) {
		try {
			if (replayMatches(leader.event, follower, params.writeOptions)) {
				receipts.set(follower.index, {
					ok: true,
					eventId: leader.event.eventId,
					chunkCreated: params.chunkCreated,
					replayed: true,
				})
			} else {
				receipts.set(follower.index, {
					ok: false,
					code: "IDEMPOTENCY_CONFLICT",
					message: "idempotency key was reused with a different payload",
				})
			}
		} catch {
			receipts.set(
				follower.index,
				batchWriteError(
					"idempotency payload comparison could not be completed",
				),
			)
		}
	}
	return receipts
}

// ---------------------------------------------------------------------------
// WS-11 change 4 (09-report R7/B5): bounded per-agent writeQueue.
//
// The queue used to be an unbounded promise chain: a burst of 10k writes
// created 10k pending closures in RAM with no depth cap, no rejection
// signal, and silently growing client latency — nothing could tell "slow"
// from "stuck". It is now depth-capped with a FAST-FAIL policy: a write
// arriving at a saturated queue throws WriteQueueFullError immediately (the
// caller can back off, buffer, or surface it) and a write-queue-saturation
// telemetry doc records the depth at denial. Fast-fail was chosen over
// oldest-drop because dropping accepted work silently discards data the
// caller believes is durable; a typed, immediate rejection keeps the
// failure observable and the decision with the caller.
// ---------------------------------------------------------------------------

/** Saturation cap for the per-agent write queue (MEMONGO_WRITE_QUEUE_MAX_DEPTH). */
const WRITE_QUEUE_MAX_DEPTH_DEFAULT = 256

export function resolveWriteQueueMaxDepth(
	env: { MEMONGO_WRITE_QUEUE_MAX_DEPTH?: string } = process.env,
): number {
	const raw = env.MEMONGO_WRITE_QUEUE_MAX_DEPTH?.trim()
	if (raw !== undefined && raw !== "") {
		const parsed = Number(raw)
		if (Number.isFinite(parsed) && parsed >= 1) {
			return Math.floor(parsed)
		}
	}
	return WRITE_QUEUE_MAX_DEPTH_DEFAULT
}

/** Typed fast-fail thrown when the per-agent write queue is saturated. */
export class WriteQueueFullError extends Error {
	readonly code = "WRITE_QUEUE_FULL"
	readonly queueDepth: number
	readonly maxDepth: number
	constructor(queueDepth: number, maxDepth: number) {
		super(
			`per-agent write queue saturated (depth ${queueDepth} >= cap ${maxDepth}); fast-failing this write instead of queuing without bound`,
		)
		this.name = "WriteQueueFullError"
		this.queueDepth = queueDepth
		this.maxDepth = maxDepth
	}
}

/**
 * Enqueue one write slot on the per-agent write queue with a depth cap.
 * Depth counts enqueued-but-unfinished writes (the strict serial chain means
 * at most one is executing; the rest wait). The counter increments before
 * chaining and decrements when THIS write settles, so the cap bounds both
 * RAM (pending closures) and tail latency (queue depth x per-write RTT).
 * Exported so the bound itself is unit-testable without a MongoDB manager.
 */
export function enqueueBoundedWrite<T>(
	host: Pick<
		MongoDBManagerHost,
		"db" | "prefix" | "agentId" | "writeQueue" | "writeQueueDepth"
	>,
	execute: () => Promise<T>,
): Promise<T> {
	const maxDepth = resolveWriteQueueMaxDepth()
	if (host.writeQueueDepth >= maxDepth) {
		emitTelemetry(host.db, host.prefix, {
			meta: { agentId: host.agentId, operation: "write-queue-saturation" },
			durationMs: 0,
			ok: false,
			itemCount: host.writeQueueDepth,
			depth: host.writeQueueDepth,
			threshold: maxDepth,
		})
		throw new WriteQueueFullError(host.writeQueueDepth, maxDepth)
	}
	host.writeQueueDepth += 1
	const next = host.writeQueue.then(execute, execute)
	host.writeQueue = next.then(
		() => undefined,
		() => undefined,
	)
	const releaseDepth = () => {
		host.writeQueueDepth -= 1
	}
	next.then(releaseDepth, releaseDepth)
	return next
}

/** Input shape shared by writeConversationEvent and its batch variant. */
export type WriteConversationEventInput = {
	role: "user" | "assistant" | "system" | "tool"
	body: string
	sessionId?: string
	timestamp?: Date
	validAt?: Date
	invalidAt?: Date
	metadata?: Record<string, unknown>
	scope?: MemoryScope
	scopeRef?: string
	/**
	 * P4.4.1: explicit per-write expiry instant. Wins over the
	 * `memory.mongodb.ttl` session-scope default; when neither applies the
	 * event is written without an expiresAt and never expires.
	 */
	expiresAt?: Date
	/**
	 * Optional idempotency key: retries with the same key replay the
	 * original receipt (no duplicate event); reuse with a different
	 * payload is rejected with IdempotencyConflictError (422 upstream).
	 */
	idempotencyKey?: string
	/**
	 * Place among the session's turns as the caller sent them, set when the
	 * caller refused some of them before this call. Read by the batch write.
	 */
	batchAt?: number
	/** Shared by calls that store one sequence. A call is its own by default. */
	batchId?: string
}

/**
 * P3.9 per-item batch receipt, mirroring the single-write receipt shape.
 * A replayed receipt reports chunkCreated:false (the chunk from the accepted
 * write already exists). A failed item never fails its siblings.
 */
export type WriteConversationEventReceipt =
	| { ok: true; eventId: string; chunkCreated: boolean; replayed?: boolean }
	| {
			ok: false
			code: "IDEMPOTENCY_CONFLICT" | "WRITE_ERROR"
			message: string
	  }

export class MongoDBManagerWriteOps {
	constructor(private readonly host: MongoDBManagerHost) {}

	/**
	 * In-process gate for the C-006 prune sweep: at most one prune per hour
	 * per manager instance, so the worker drain loop (which wakes on every
	 * write) pays a Date.now() comparison and nothing else. 0 = never run.
	 */
	private lastFingerprintPruneAt = 0

	/**
	 * C-006: retention enforcement for idempotency fingerprint state. $Unsets
	 * idempotencyKey/idempotencyFingerprint from completed writes older than
	 * the retention window (default 90 days, MEMONGO_IDEMPOTENCY_RETENTION_DAYS
	 * override). The memory-job worker sweep calls this on every drain; the
	 * hourly gate keeps it off the write hot path. `force` bypasses the gate
	 * for explicit operator/test invocation.
	 */
	async pruneIdempotencyFingerprints(params?: {
		olderThanDays?: number
		force?: boolean
		admission?: AdmissionToken
	}): Promise<{ pruned: number }> {
		try {
			const now = Date.now()
			if (
				!params?.force &&
				this.lastFingerprintPruneAt !== 0 &&
				now - this.lastFingerprintPruneAt <
					IDEMPOTENCY_FINGERPRINT_PRUNE_INTERVAL_MS
			)
				return { pruned: 0 }
			const admission =
				params?.admission ??
				(await captureAdmissionToken({
					db: this.host.db,
					prefix: this.host.prefix,
					agentId: this.host.agentId,
				}))
			if (admission.agentId !== this.host.agentId)
				throw new ErasureGateConflictError(this.host.agentId)
			const at = new Date(now)
			const olderThanDays =
				params?.olderThanDays ?? resolveIdempotencyRetentionDays()
			const result = await withFencedWrite({
				db: this.host.db,
				prefix: this.host.prefix,
				token: admission,
				fn: (session) =>
					pruneIdempotencyFingerprints({
						db: this.host.db,
						prefix: this.host.prefix,
						agentId: this.host.agentId,
						now: at,
						session,
						olderThanDays,
					}),
			})
			this.lastFingerprintPruneAt = now
			return result
		} catch (err) {
			if (params?.admission) throw err
			log.warn("pruneIdempotencyFingerprints failed", settledFailureMeta(err))
			return { pruned: 0 }
		}
	}

	scheduleQueryCacheInvalidation(params: {
		agentId: string
		scope: MemoryScope
		scopeRef: string
		admission?: AdmissionToken
	}): void {
		const { admission, agentId, scope, scopeRef } = params
		if (
			admission &&
			(admission.kind !== "admission" ||
				admission.agentId !== agentId ||
				agentId !== this.host.agentId)
		) {
			log.warn("query cache invalidation admission mismatch")
			return
		}
		if (!this.host.queryCacheInvalidationCoalescer) {
			this.host.queryCacheInvalidationCoalescer =
				new QueryCacheInvalidationCoalescer()
		}
		const namespace = {
			db: this.host.db,
			prefix: this.host.prefix,
			agentId,
			scope,
			scopeRef,
		}
		const coalescer = this.host.queryCacheInvalidationCoalescer
		coalescer.schedule(
			admission
				? JSON.stringify([agentId, scope, scopeRef, admission.epoch])
				: `${agentId}|${scope}|${scopeRef}`,
			() => {
				if (admission) {
					void withFencedWrite({
						db: namespace.db,
						prefix: namespace.prefix,
						token: admission,
						fn: (session) =>
							invalidateQueryCache({
								...namespace,
								session,
								throwOnError: true,
							}),
					}).catch((err) =>
						log.warn(
							"query cache invalidation failed",
							settledFailureMeta(err),
						),
					)
				} else {
					void invalidateQueryCache(namespace)
				}
			},
		)
	}

	/**
	 * Fingerprint used to detect key-reuse-with-different-payload (IETF §2.7).
	 * scope/scopeRef are compared AFTER resolution so an explicit scopeRef and
	 * the equivalent resolved one count as the same payload.
	 */
	resolveIdempotencyFingerprint(event: {
		role: "user" | "assistant" | "system" | "tool"
		body: string
		sessionId?: string
		scope?: MemoryScope
		scopeRef?: string
	}): {
		role: string
		body: string
		sessionId?: string
		scope: MemoryScope
		scopeRef: string
	} {
		// P2.3: the fingerprint must resolve scope with the SAME rule the write
		// itself uses, or a retried implicit-session write would mismatch the
		// stored document and surface as a false 422 conflict. W06: that
		// includes the workspaceDir, so a workspace-scope payload compares
		// against the partition the write actually landed in.
		const { scope, scopeRef } = resolveScopeIdentity({
			scope: event.scope,
			scopeRef: event.scopeRef,
			agentId: this.host.agentId,
			sessionId: event.sessionId,
			workspaceDir: this.host.workspaceDir,
		})
		return {
			role: event.role,
			body: event.body,
			sessionId: event.sessionId,
			scope,
			scopeRef,
		}
	}

	/**
	 * D1/B3: the write-path fallback scope — unified MEMONGO_DEFAULT_SCOPE;
	 * the legacy search-only name does not move writes. Resolved per call
	 * (env-backed, like the read path) so tests and per-process config stay
	 * authoritative.
	 */
	private resolveWriteDefaultScope(): MemoryScope {
		return resolveDefaultScope({
			value: process.env.MEMONGO_DEFAULT_SCOPE,
			legacyValue: process.env.MEMONGO_SEARCH_DEFAULT_SCOPE,
			applyTo: "write",
			warn: (message) => log.warn(message),
		})
	}

	/**
	 * B4: does this request payload match the event previously persisted
	 * under its idempotency key? Both write paths (single + batch) share this
	 * one comparison. Docs written with a stored fingerprint (B4 onward)
	 * first compare the unchanged canonical fingerprint. Pre-B4 docs carry no
	 * fingerprint and fall back to the legacy five-field compare so in-flight
	 * retries across the upgrade still replay instead of false-conflicting.
	 * After that gate passes, both variants compare metadata by its BSON-
	 * persisted meaning because the historical JSON fingerprint can alias
	 * values with different BSON types.
	 */
	idempotencyPayloadMatches(
		existing: CanonicalEvent,
		event: {
			role: "user" | "assistant" | "system" | "tool"
			body: string
			sessionId?: string
			scope?: MemoryScope
			scopeRef?: string
			timestamp?: Date
			validAt?: Date
			invalidAt?: Date
			metadata?: Record<string, unknown>
			expiresAt?: Date
		},
		writeOptions: EventMetadataWriteOptions,
	): boolean {
		let fingerprintOrLegacyFieldsMatch: boolean
		if (existing.idempotencyFingerprint) {
			fingerprintOrLegacyFieldsMatch =
				existing.idempotencyFingerprint ===
				computeIdempotencyFingerprint(
					event,
					this.host.agentId,
					this.resolveWriteDefaultScope(),
					this.host.workspaceDir,
				)
		} else {
			const incoming = this.host.resolveIdempotencyFingerprint(event)
			fingerprintOrLegacyFieldsMatch =
				existing.role === incoming.role &&
				existing.body === incoming.body &&
				(existing.sessionId ?? undefined) === incoming.sessionId &&
				existing.scope === incoming.scope &&
				existing.scopeRef === incoming.scopeRef
		}
		if (!fingerprintOrLegacyFieldsMatch) {
			return false
		}
		return eventMetadataMatchesPersistedForm(
			existing.metadata ?? {},
			event.metadata ?? {},
			writeOptions,
		)
	}

	/**
	 * Idempotency replay (IETF Idempotency-Key / Stripe): a retry carrying a
	 * known key returns the original write's receipt instead of duplicating
	 * the event. chunkCreated reports false because the chunk projection from
	 * the accepted write already exists (replaying the request does not create
	 * a second one). Key reuse with a different payload is a 422 conflict.
	 */
	async replayIdempotentEventWrite(params: {
		idempotencyKey: string
		event: {
			role: "user" | "assistant" | "system" | "tool"
			body: string
			sessionId?: string
			scope?: MemoryScope
			scopeRef?: string
			timestamp?: Date
			validAt?: Date
			invalidAt?: Date
			metadata?: Record<string, unknown>
			expiresAt?: Date
		}
		session?: ClientSession
	}): Promise<{ eventId: string; chunkCreated: boolean } | null> {
		const filter = {
			agentId: this.host.agentId,
			idempotencyKey: params.idempotencyKey,
		}
		const collection = eventsCollection(this.host.db, this.host.prefix)
		const existing = (await (params.session
			? collection.findOne(filter, {
					...EVENT_IDENTITY_READ_OPTIONS,
					session: params.session,
				})
			: collection.findOne(filter, {
					...EVENT_IDENTITY_READ_OPTIONS,
					readConcern: { level: "majority" },
				}))) as CanonicalEvent | null
		if (!existing) {
			const forgotten = await forgottenKeys({
				db: this.host.db,
				prefix: this.host.prefix,
				agentId: this.host.agentId,
				keys: [params.idempotencyKey],
				session: params.session,
			})
			if (forgotten.size > 0)
				throw new ForgottenMessageError(params.idempotencyKey)
			return null
		}
		if (
			!this.idempotencyPayloadMatches(
				existing,
				params.event,
				collection.bsonOptions,
			)
		) {
			throw new IdempotencyConflictError(params.idempotencyKey)
		}
		return { eventId: existing.eventId, chunkCreated: false }
	}

	/**
	 * #101: a barrier replay re-stamps the stored event and its chunk with a
	 * fresh token (token-only $set), inside the replay's fenced transaction.
	 * A stored token is never reused: a non-barrier writer may have changed
	 * the document since it was stamped.
	 */
	private async restampReplayedEvent(params: {
		eventId: string
		searchWriteToken: string
		session: ClientSession
	}): Promise<{ missingChunkEvent?: CanonicalEvent }> {
		const stored = (await eventsCollection(
			this.host.db,
			this.host.prefix,
		).findOneAndUpdate(
			{ eventId: params.eventId, agentId: this.host.agentId },
			{ $set: { searchWriteToken: params.searchWriteToken } },
			{
				session: params.session,
				returnDocument: "after",
				includeResultMetadata: false,
			},
		)) as CanonicalEvent | null
		const chunk = await chunksCollection(
			this.host.db,
			this.host.prefix,
		).updateOne(
			{ path: `events/${params.eventId}` },
			{ $set: { searchWriteToken: params.searchWriteToken } },
			{ session: params.session },
		)
		return chunk.matchedCount === 0 && stored
			? { missingChunkEvent: stored }
			: {}
	}

	/**
	 * The chunks projection run, lane counts and indexing cost of newly
	 * inserted events, in the transaction that inserts them.
	 */
	private async recordWrittenEvents(params: {
		session: ClientSession
		events: CanonicalEvent[]
		chunksCreated: number
		jobsEnabled: boolean
		startedAt: number
	}): Promise<void> {
		const { session, events, chunksCreated } = params
		const { db, prefix, agentId } = this.host
		await recordProjectionRun({
			db,
			prefix,
			session,
			run: {
				agentId,
				projectionType: "chunks",
				status: "ok",
				itemsProjected: chunksCreated,
				durationMs: Date.now() - params.startedAt,
			},
		})
		// Regex-only on purpose: the counts only feed planner hints, so the
		// write path neither calls an LLM (issue #30) nor checks each
		// candidate against the store (P3.9). Episodic coverage is counted
		// when an episode materializes.
		const structured = params.jobsEnabled
			? events.reduce(
					(count, event) =>
						count +
						(event.injectionPatterns
							? []
							: extractStructuredCandidatesFromEvent({
									eventId: event.eventId,
									agentId,
									role: event.role,
									body: event.body,
									timestamp: event.timestamp,
									sessionId: event.sessionId,
									scope: event.scope,
									scopeRef: event.scopeRef,
								})
						).length,
					0,
				)
			: 0
		await updateLaneCoverage({
			db,
			prefix,
			agentId,
			session,
			increments: {
				"raw-window": events.length,
				hybrid: chunksCreated,
				...(structured > 0 ? { structured } : {}),
			},
		})
		// C-017: each new chunk is embedded server-side (autoEmbed) in
		// automated mode, one indexing unit each; replays create none.
		if (this.host.config.mongodb?.embeddingMode === "automated") {
			await recordEmbeddingSpendInSession({
				db,
				prefix,
				agentId,
				kind: "indexing",
				units: chunksCreated,
				session,
			})
		}
	}

	/**
	 * What follows a committed write. It stays outside the transaction body,
	 * which the driver may run again.
	 */
	private async afterEventsWritten(params: {
		events: CanonicalEvent[]
		chunksCreated: number
		jobsEnabled: boolean
		admission: AdmissionToken
		generation: number
		runContext?: OperationRunContext
	}): Promise<void> {
		const { events, chunksCreated, admission, generation } = params
		if (events.length === 0) return
		this.host.chunkCount += chunksCreated
		if (params.jobsEnabled) {
			// W8: the wake reuses the write's admission token, so the drain does
			// not capture a second one against the same erasure gate.
			if (this.host.memoryJobWorkerStopped) {
				this.host.startMemoryJobWorker(admission, generation)
			} else {
				this.host.wakeMemoryJobWorker(admission, generation)
			}
		}
		// Episode triggers read the whole unconsolidated scope backlog, so one
		// evaluation per scope identity is enough.
		const derivedScopes = new Set<string>()
		for (const event of events) {
			const scopeIdentity = `${event.scope}\u0000${event.scopeRef}`
			if (!derivedScopes.has(scopeIdentity)) {
				derivedScopes.add(scopeIdentity)
				await this.host.schedulePostWriteDerivations({
					eventId: event.eventId,
					role: event.role,
					body: event.body,
					sessionId: event.sessionId,
					timestamp: event.timestamp,
					scope: event.scope,
					scopeRef: event.scopeRef,
					runContext: params.runContext,
					admission,
				})
			}
			// P2.4: invalidation is coalesced, so a burst of writes does not
			// delete the scope's cache once per write.
			this.host.scheduleQueryCacheInvalidation({
				agentId: this.host.agentId,
				scope: event.scope,
				scopeRef: event.scopeRef,
				admission,
			})
		}
	}

	async writeConversationEvent(
		event: WriteConversationEventInput,
		operationRunContext?: OperationRunContext,
		options?: { searchBarrier?: SearchBarrierRequest },
	): Promise<{
		eventId: string
		chunkCreated: boolean
		searchBarrier?: SearchBarrierResult
	}> {
		// (P2.5 e) shutdown intake stop: once close() begins, no new writes
		// enter the queue — a write queued during shutdown would schedule
		// extraction jobs and derivations on workers that are stopping.
		if (this.host.closed) {
			throw new Error(
				"MongoDBMemoryManager is closed; refusing to queue a new write",
			)
		}
		const searchBarrier = options?.searchBarrier
		if (searchBarrier) {
			await assertSearchBarrierTargets({
				db: this.host.db,
				prefix: this.host.prefix,
				family: "event",
			})
		}
		const searchWriteToken = searchBarrier ? mintSearchWriteToken() : undefined
		let barrierProjectionFailed = false
		let replayMissingChunkEvent: CanonicalEvent | undefined
		// Capture admission at the public call boundary, before queue delay can
		// make this write appear newer than an intervening erasure. Convert the
		// promise to a settled result immediately so a queue fast-fail cannot
		// leave a rejected admission read orphaned.
		const generation = this.host.memoryJobWorkerGeneration ?? 0
		const admission = captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		}).then(
			(token) => ({ ok: true as const, token }),
			(error: unknown) => ({ ok: false as const, error }),
		)
		const execute = async () => {
			const admitted = await admission
			if (!admitted.ok) {
				throw admitted.error
			}
			const eventId = randomUUID()
			// D1/B3: the write side of the canonical identity rule — an implicit
			// sessionId lands the event in the SAME session scope a sessionKey
			// search reads from, and an unscoped write falls back to the SAME
			// unified MEMONGO_DEFAULT_SCOPE an unscoped search queries (the
			// legacy search-only name does not move writes).
			// W06: the COMPLETE identity (scope + scopeRef) resolves once here,
			// with the manager's workspaceDir — a workspace-scope write without
			// an explicit scopeRef lands in the SAME hashed workspace partition
			// a workspace-default search reads from, instead of the
			// workspace:<agentId> fallback the low-level re-resolution would
			// produce. The resolved scopeRef is what flows downstream.
			const writeDefaultScope = this.resolveWriteDefaultScope()
			const { scope, scopeRef } = resolveScopeIdentity({
				scope: event.scope,
				scopeRef: event.scopeRef,
				agentId: this.host.agentId,
				sessionId: event.sessionId,
				workspaceDir: this.host.workspaceDir,
				defaultScope: writeDefaultScope,
			})
			const jobsEnabled = this.host.shouldRunPostWriteDerivedWork()
			// P4.4.1: explicit per-write expiresAt wins; otherwise the
			// session-scope TTL default applies to session writes only. When
			// neither applies the key is omitted entirely (byte-identical writes
			// with TTL disabled).
			const expiresAt = resolveWriteExpiresAt({
				explicit: event.expiresAt,
				sessionId: event.sessionId,
				ttl: this.host.config.mongodb?.ttl,
			})
			// B4: persist the canonical fingerprint whenever the write carries a
			// key. It fingerprints REQUEST-level inputs (explicit expiresAt
			// only — the TTL-resolved value is time-dependent); keyless writes
			// stay byte-identical. D1/B3: the fingerprint resolves scope with
			// the same unified default the write used, so an unscoped write and
			// the equivalent explicit-scope write fingerprint equal. W06: the
			// workspaceDir rides along so the fingerprint keys to the same
			// partition the write lands in.
			const idempotencyFingerprint = event.idempotencyKey
				? computeIdempotencyFingerprint(
						event,
						this.host.agentId,
						writeDefaultScope,
						this.host.workspaceDir,
					)
				: undefined
			// #101: a barrier replay whose chunk is missing re-projects it with
			// the fresh token, which also heals it. A failed heal is a committed
			// projection-failed outcome, never a rejection.
			const healReplayChunk = async () => {
				const missing = replayMissingChunkEvent
				if (!missing || !searchWriteToken) return
				try {
					await withFencedWrite({
						db: this.host.db,
						prefix: this.host.prefix,
						token: admitted.token,
						fn: (session) =>
							projectEventChunk({
								db: this.host.db,
								prefix: this.host.prefix,
								event: missing,
								session,
								recordRun: false,
								searchWriteToken,
							}),
					})
				} catch {
					barrierProjectionFailed = true
					log.warn("search barrier replay chunk re-projection failed")
				}
			}
			const insertEvent = async (
				session: ClientSession,
			): Promise<CanonicalEvent> => {
				const written = await writeEvent({
					db: this.host.db,
					prefix: this.host.prefix,
					session,
					event: {
						eventId,
						agentId: this.host.agentId,
						sessionId: event.sessionId,
						role: event.role,
						body: event.body,
						scope,
						// W06: the manager-resolved scopeRef (complete identity
						// resolved once at the boundary), not the raw request
						// field — buildCanonicalEventDocument consumes this
						// instead of re-resolving without the workspaceDir.
						scopeRef,
						timestamp: event.timestamp,
						validAt: event.validAt,
						invalidAt: event.invalidAt,
						metadata: event.metadata,
						idempotencyKey: event.idempotencyKey,
						...(idempotencyFingerprint ? { idempotencyFingerprint } : {}),
						projectedAt: new Date(),
						...(expiresAt ? { expiresAt } : {}),
						...(searchWriteToken ? { searchWriteToken } : {}),
					},
				})
				return {
					eventId: written.eventId,
					agentId: this.host.agentId,
					role: event.role,
					body: event.body,
					scope,
					scopeRef: written.scopeRef,
					timestamp: written.timestamp,
					validAt: event.validAt ?? written.timestamp,
					...(written.injectionPatterns
						? { injectionPatterns: written.injectionPatterns }
						: {}),
					...(event.invalidAt ? { invalidAt: event.invalidAt } : {}),
					...(expiresAt ? { expiresAt } : {}),
					...(event.sessionId ? { sessionId: event.sessionId } : {}),
					...(event.metadata ? { metadata: event.metadata } : {}),
				}
			}

			let contextJobId: string | undefined
			const forgetRunContext = () => {
				if (contextJobId) {
					this.host.memoryJobOperationContexts.delete(contextJobId)
				}
			}
			const startedAt = Date.now()
			let written: CanonicalEvent
			let chunkCreated: boolean
			try {
				const outcome = await withFencedWrite({
					db: this.host.db,
					prefix: this.host.prefix,
					token: admitted.token,
					fn: async (session) => {
						if (event.idempotencyKey) {
							const replay = await this.host.replayIdempotentEventWrite({
								idempotencyKey: event.idempotencyKey,
								event,
								session,
							})
							if (replay) {
								if (searchWriteToken) {
									replayMissingChunkEvent = (
										await this.restampReplayedEvent({
											eventId: replay.eventId,
											searchWriteToken,
											session,
										})
									).missingChunkEvent
								}
								return { kind: "replay" as const, receipt: replay }
							}
						}
						const inserted = await insertEvent(session)
						const chunk = await projectEventChunk({
							db: this.host.db,
							prefix: this.host.prefix,
							event: inserted,
							session,
							recordRun: false,
							newEvent: true,
							...(searchWriteToken ? { searchWriteToken } : {}),
						})
						if (jobsEnabled) {
							const job = extractionJob(inserted, admitted.token.epoch)
							await createMemoryJob({
								db: this.host.db,
								prefix: this.host.prefix,
								session,
								job,
							})
							// Set before the commit: a running drain can claim the job
							// as soon as it is visible.
							if (operationRunContext) {
								contextJobId = job.jobId
								this.host.memoryJobOperationContexts.set(
									job.jobId,
									operationRunContext,
								)
							}
						}
						await this.recordWrittenEvents({
							session,
							events: [inserted],
							chunksCreated: chunk.chunkCreated ? 1 : 0,
							jobsEnabled,
							startedAt,
						})
						// W16: the canonicalIngest health lane reads these rows.
						await recordIngestRun({
							db: this.host.db,
							prefix: this.host.prefix,
							session,
							run: {
								agentId: this.host.agentId,
								source: "event-write",
								status: "ok",
								itemsProcessed: 1,
								itemsFailed: 0,
								durationMs: Date.now() - startedAt,
							},
						})
						return {
							kind: "written" as const,
							event: inserted,
							chunkCreated: chunk.chunkCreated,
						}
					},
				})
				if (outcome.kind === "replay") {
					forgetRunContext()
					await healReplayChunk()
					return outcome.receipt
				}
				written = outcome.event
				chunkCreated = outcome.chunkCreated
			} catch (err) {
				forgetRunContext()
				if (event.idempotencyKey && isDuplicateKeyError(err)) {
					// A duplicate-key error aborts its transaction, so replay in a
					// new fenced transaction with the original admission token.
					// An erasure that advanced the epoch wins this retry boundary.
					let replay: { eventId: string; chunkCreated: boolean } | null
					try {
						replay = await withFencedWrite({
							db: this.host.db,
							prefix: this.host.prefix,
							token: admitted.token,
							fn: async (session) => {
								const found = await this.host.replayIdempotentEventWrite({
									idempotencyKey: event.idempotencyKey as string,
									event,
									session,
								})
								if (found && searchWriteToken) {
									replayMissingChunkEvent = (
										await this.restampReplayedEvent({
											eventId: found.eventId,
											searchWriteToken,
											session,
										})
									).missingChunkEvent
								}
								return found
							},
						})
					} catch (replayErr) {
						throw annotateUncertainCommit(replayErr)
					}
					if (replay) {
						await healReplayChunk()
						return replay
					}
				}
				throw annotateUncertainCommit(err)
			}
			await this.afterEventsWritten({
				events: [written],
				chunksCreated: chunkCreated ? 1 : 0,
				jobsEnabled,
				admission: admitted.token,
				generation,
				runContext: operationRunContext,
			})

			this.host.dirty = false
			return { eventId: written.eventId, chunkCreated }
		}

		// WS-11 change 4: bounded enqueue (fast-fail at cap + saturation
		// telemetry) replaces the unbounded promise chain.
		if (!searchBarrier || !searchWriteToken) {
			return enqueueBoundedWrite(this.host, execute)
		}
		// The barrier waits after the write leaves the per-agent queue, so
		// writes queued behind it gain no wait.
		const receipt = await enqueueBoundedWrite(this.host, execute)
		return {
			...receipt,
			searchBarrier: await awaitSearchBarrier({
				db: this.host.db,
				prefix: this.host.prefix,
				family: "event",
				token: searchWriteToken,
				request: searchBarrier,
				projectionFailed: barrierProjectionFailed,
			}),
		}
	}

	/**
	 * Fenced batch variant of writeConversationEvent. The whole batch occupies
	 * one slot in the per-agent write queue and prepares stable IDs and clocks
	 * once. Known-aborted event rounds may shrink and retry, but exactly one
	 * fenced round commits: event leaders with their chunks, extraction jobs,
	 * projection run and lane counts. The ingest run, which summarizes every
	 * round, follows.
	 */
	async writeConversationEventsBatch(
		events: WriteConversationEventInput[],
		operationRunContext?: OperationRunContext,
	): Promise<WriteConversationEventReceipt[]> {
		// (P2.5 e) shutdown intake stop: same contract as the single write.
		if (this.host.closed) {
			throw new Error(
				"MongoDBMemoryManager is closed; refusing to queue a new write",
			)
		}
		const generation = this.host.memoryJobWorkerGeneration ?? 0
		const admission = captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		}).then(
			(token) => ({ ok: true as const, token }),
			(error: unknown) => ({ ok: false as const, error }),
		)
		const execute = async (): Promise<WriteConversationEventReceipt[]> => {
			const admitted = await admission
			if (!admitted.ok) {
				throw admitted.error
			}
			// W16: ingest-run clock for the batch boundary (one run per call).
			const ingestStartMs = Date.now()
			const receipts: Array<WriteConversationEventReceipt | undefined> =
				events.map(() => undefined)
			const jobsEnabled = this.host.shouldRunPostWriteDerivedWork()
			const writeDefaultScope = this.resolveWriteDefaultScope()
			const prepared: PreparedBatchItem[] = []
			const batchId = randomUUID()
			const placeInSession = sessionPlaces()
			for (const [index, input] of events.entries()) {
				const at = placeInSession(input.sessionId)
				try {
					const { scope, scopeRef } = resolveScopeIdentity({
						scope: input.scope,
						scopeRef: input.scopeRef,
						agentId: this.host.agentId,
						sessionId: input.sessionId,
						workspaceDir: this.host.workspaceDir,
						defaultScope: writeDefaultScope,
					})
					const expiresAt = resolveWriteExpiresAt({
						explicit: input.expiresAt,
						sessionId: input.sessionId,
						ttl: this.host.config.mongodb?.ttl,
					})
					const eventInput: EventWriteInput = {
						eventId: randomUUID(),
						agentId: this.host.agentId,
						role: input.role,
						body: input.body,
						scope,
						scopeRef,
						...(input.sessionId ? { sessionId: input.sessionId } : {}),
						...(input.timestamp ? { timestamp: input.timestamp } : {}),
						...(input.validAt ? { validAt: input.validAt } : {}),
						...(input.invalidAt ? { invalidAt: input.invalidAt } : {}),
						...(input.metadata ? { metadata: input.metadata } : {}),
						...(input.idempotencyKey
							? {
									idempotencyKey: input.idempotencyKey,
									idempotencyFingerprint: computeIdempotencyFingerprint(
										input,
										this.host.agentId,
										writeDefaultScope,
										this.host.workspaceDir,
									),
								}
							: {}),
						projectedAt: new Date(),
						...(expiresAt ? { expiresAt } : {}),
						batch: {
							id: input.batchId ?? batchId,
							at: input.batchAt ?? at,
						},
					}
					// Assigned here, not by the driver: a later round may insert
					// an earlier turn, and `_id` has to ascend as sent.
					const event = {
						...buildCanonicalEventDocument(eventInput),
						_id: new ObjectId(),
					}
					prepared.push({
						index,
						input: eventInput,
						event,
						...(jobsEnabled
							? {
									job: {
										...extractionJob(event, admitted.token.epoch),
										createdAt: event.recordedAt,
									},
								}
							: {}),
					})
				} catch (err) {
					receipts[index] = batchWriteError(
						err instanceof Error ? err.message : String(err),
					)
				}
			}

			const groups: PreparedBatchGroup[] = []
			const keyedGroups = new Map<string, PreparedBatchGroup>()
			for (const item of prepared) {
				const key = item.event.idempotencyKey
				if (!key) {
					groups.push({ members: [item] })
					continue
				}
				const group = keyedGroups.get(key)
				if (group) {
					group.members.push(item)
				} else {
					const created = { idempotencyKey: key, members: [item] }
					keyedGroups.set(key, created)
					groups.push(created)
				}
			}

			let insertGroups = groups
			let resolveGroups: PreparedBatchGroup[] = []
			let needsResolutionFence = false
			const writtenPrepared: PreparedBatchItem[] = []
			let chunksCreated = 0
			const attemptedIndexes = new Set<number>()
			const collection = eventsCollection(this.host.db, this.host.prefix)
			const startedAt = Date.now()
			// Set before the commit: a running drain can claim a job as soon as
			// it is visible.
			const runContext = jobsEnabled ? operationRunContext : undefined
			const forgetRunContexts = (written: ReadonlySet<PreparedBatchItem>) => {
				if (!runContext) return
				for (const item of prepared) {
					if (!written.has(item)) {
						this.host.memoryJobOperationContexts.delete(
							`extraction-${item.event.eventId}`,
						)
					}
				}
			}
			if (runContext) {
				for (const item of prepared) {
					this.host.memoryJobOperationContexts.set(
						`extraction-${item.event.eventId}`,
						runContext,
					)
				}
			}

			while (
				insertGroups.length > 0 ||
				resolveGroups.length > 0 ||
				needsResolutionFence
			) {
				const insertSnapshot = insertGroups.map((group) => ({
					...group,
					members: [...group.members],
				}))
				const resolveSnapshot = resolveGroups.map((group) => ({
					...group,
					members: [...group.members],
				}))
				try {
					const draft = await withFencedWrite({
						db: this.host.db,
						prefix: this.host.prefix,
						token: admitted.token,
						fn: async (session: ClientSession): Promise<BatchRoundDraft> => {
							const roundReceipts = new Map<number, BatchEventWriteReceipt>()
							const localInsertGroups: PreparedBatchGroup[] = []
							const keys = [
								...new Set(
									[...insertSnapshot, ...resolveSnapshot]
										.map((group) => group.idempotencyKey)
										.filter((key): key is string => Boolean(key)),
								),
							]
							const storedByKey = new Map<string, Document>()
							if (keys.length > 0) {
								let storedRows: Document[]
								try {
									storedRows = await collection
										.find(
											{
												agentId: this.host.agentId,
												idempotencyKey: { $in: keys },
											},
											{
												projection: EVENT_IDEMPOTENCY_REPLAY_PROJECTION,
												...EVENT_IDENTITY_READ_OPTIONS,
												session,
											},
										)
										.toArray()
								} catch (err) {
									if (hasMongoErrorLabel(err, "TransientTransactionError")) {
										throw err
									}
									throw new BatchBodyAbort(err)
								}
								for (const row of storedRows) {
									if (typeof row.idempotencyKey === "string") {
										storedByKey.set(row.idempotencyKey, row)
									}
								}
							}

							let forgotten: Set<string>
							try {
								forgotten = await forgottenKeys({
									db: this.host.db,
									prefix: this.host.prefix,
									agentId: this.host.agentId,
									keys: keys.filter((key) => !storedByKey.has(key)),
									session,
								})
							} catch (err) {
								if (hasMongoErrorLabel(err, "TransientTransactionError")) {
									throw err
								}
								throw new BatchBodyAbort(err)
							}
							const refuseForgotten = (group: PreparedBatchGroup) => {
								const key = group.idempotencyKey
								if (!key || !forgotten.has(key)) return false
								for (const member of group.members) {
									roundReceipts.set(
										member.index,
										batchWriteError(new ForgottenMessageError(key).message),
									)
								}
								return true
							}

							for (const group of insertSnapshot) {
								if (refuseForgotten(group)) continue
								const stored = group.idempotencyKey
									? storedByKey.get(group.idempotencyKey)
									: undefined
								if (stored) {
									for (const [index, receipt] of draftGroupAgainstWinner({
										group,
										stored,
										writeOptions: collection.bsonOptions,
									})) {
										roundReceipts.set(index, receipt)
									}
								} else {
									localInsertGroups.push(group)
								}
							}
							for (const group of resolveSnapshot) {
								if (refuseForgotten(group)) continue
								const stored = group.idempotencyKey
									? storedByKey.get(group.idempotencyKey)
									: undefined
								if (stored) {
									for (const [index, receipt] of draftGroupAgainstWinner({
										group,
										stored,
										writeOptions: collection.bsonOptions,
									})) {
										roundReceipts.set(index, receipt)
									}
								} else {
									for (const member of group.members) {
										roundReceipts.set(
											member.index,
											batchWriteError(
												"event durability unconfirmed; retry with the same idempotency key",
											),
										)
									}
								}
							}

							const leaders = localInsertGroups.map((group) => group.members[0])
							let roundChunksCreated = 0
							if (leaders.length > 0) {
								try {
									await collection.insertMany(
										leaders.map((leader) => leader.event),
										{ ordered: false, session },
									)
								} catch (err) {
									if (hasMongoErrorLabel(err, "TransientTransactionError")) {
										throw err
									}
									const issues = classifyAttributableEventBatchAbort(
										err,
										leaders,
									)
									if (issues) {
										throw new AttributableEventBatchAbort(
											issues,
											leaders.map((leader) => leader.index),
											err,
										)
									}
									throw new BatchBodyAbort(
										err,
										leaders.map((leader) => leader.index),
									)
								}
								try {
									if (jobsEnabled) {
										await createMemoryJobsBatch({
											db: this.host.db,
											prefix: this.host.prefix,
											session,
											jobs: leaders.map((leader) => {
												if (!leader.job) {
													throw new Error("prepared extraction job was missing")
												}
												return leader.job
											}),
										})
									}
									const events = leaders.map((leader) => leader.event)
									const chunks = await projectEventChunksBatch({
										db: this.host.db,
										prefix: this.host.prefix,
										events,
										session,
										recordRun: false,
										newEvents: true,
									})
									roundChunksCreated = chunks.filter(
										(chunk) => chunk.chunkCreated,
									).length
									await this.recordWrittenEvents({
										session,
										events,
										chunksCreated: roundChunksCreated,
										jobsEnabled,
										startedAt,
									})
									for (const [position, group] of localInsertGroups.entries()) {
										for (const [index, receipt] of draftInsertedGroup({
											group,
											writeOptions: collection.bsonOptions,
											chunkCreated: chunks[position]?.chunkCreated ?? false,
										})) {
											roundReceipts.set(index, receipt)
										}
									}
								} catch (err) {
									if (hasMongoErrorLabel(err, "TransientTransactionError")) {
										throw err
									}
									throw new BatchBodyAbort(
										err,
										leaders.map((leader) => leader.index),
									)
								}
							}
							return {
								receipts: roundReceipts,
								inserted: leaders,
								chunksCreated: roundChunksCreated,
							}
						},
					})
					for (const [index, receipt] of draft.receipts) {
						receipts[index] = receipt
					}
					for (const item of draft.inserted) {
						attemptedIndexes.add(item.index)
					}
					writtenPrepared.push(...draft.inserted)
					chunksCreated += draft.chunksCreated
					insertGroups = []
					resolveGroups = []
					needsResolutionFence = false
				} catch (err) {
					if (err instanceof AttributableEventBatchAbort) {
						for (const index of err.attemptedIndexes) {
							attemptedIndexes.add(index)
						}
						needsResolutionFence = true
						const issues = new Map(
							err.issues.map((issue) => [issue.originalIndex, issue]),
						)
						const nextInsertGroups: PreparedBatchGroup[] = []
						for (const group of insertGroups) {
							const issue = issues.get(group.members[0].index)
							if (!issue) {
								nextInsertGroups.push(group)
								continue
							}
							if (issue.kind === "validation") {
								receipts[issue.originalIndex] = batchWriteError(issue.message)
								const remaining = group.members.slice(1)
								if (remaining.length > 0) {
									nextInsertGroups.push({
										...group,
										members: remaining,
									})
								}
							} else {
								resolveGroups = [...resolveGroups, group]
							}
						}
						insertGroups = nextInsertGroups
						continue
					}
					if (err instanceof ErasureGateConflictError) {
						forgetRunContexts(new Set())
						throw err
					}
					if (err instanceof BatchBodyAbort) {
						for (const index of err.attemptedIndexes) {
							attemptedIndexes.add(index)
						}
						for (const group of [...insertGroups, ...resolveGroups]) {
							for (const member of group.members) {
								receipts[member.index] = batchWriteError(err.message)
							}
						}
						break
					}

					for (const group of [...insertGroups, ...resolveGroups]) {
						const uncertain = group.idempotencyKey
							? "event durability unconfirmed; retry with the same idempotency key"
							: "event durability unconfirmed; a keyless outcome cannot be retried safely"
						for (const member of group.members) {
							receipts[member.index] = batchWriteError(uncertain)
						}
					}
					try {
						const existing = await findExistingEventsForReplay({
							collection,
							eventIds: insertGroups.map(
								(group) => group.members[0].event.eventId,
							),
						})
						for (const group of insertGroups) {
							const leader = group.members[0]
							const stored = existing.get(leader.event.eventId)
							if (!isStoredEventReplayDocument(stored)) {
								continue
							}
							let matches = false
							try {
								matches = mintedAttemptMatches(
									stored,
									leader,
									collection.bsonOptions,
								)
							} catch {
								matches = false
							}
							if (!matches) {
								continue
							}
							// The chunk committed with the event.
							for (const [index, receipt] of draftInsertedGroup({
								group,
								writeOptions: collection.bsonOptions,
								chunkCreated: true,
							})) {
								receipts[index] = receipt
							}
							writtenPrepared.push(leader)
							chunksCreated += 1
						}
					} catch {
						// The generic uncertainty receipts above remain authoritative.
					}
					break
				}
			}

			const pending = prepared.filter((item) =>
				attemptedIndexes.has(item.index),
			)
			forgetRunContexts(new Set(writtenPrepared))
			await this.afterEventsWritten({
				events: writtenPrepared.map((item) => item.event),
				chunksCreated,
				jobsEnabled,
				admission: admitted.token,
				generation,
				runContext: operationRunContext,
			})

			// W16: same boundary contract as the single write — ONE ingest run
			// per batch call, summarizing the outcomes of the items that
			// ATTEMPTED an insert this call (`pending`; pre-write idempotency
			// replays/conflicts never reached the insert and are not ingests).
			// Counting rides the final per-item receipts: ok = landed durably
			// (including lost-race replays of an already-durable event),
			// not-ok = ingest failure. status: ok = everything landed,
			// partial = some landed, failed = nothing landed.
			if (pending.length > 0) {
				let itemsProcessed = 0
				let itemsFailed = 0
				for (const item of pending) {
					if (receipts[item.index]?.ok) {
						itemsProcessed++
					} else {
						itemsFailed++
					}
				}
				const status: "ok" | "partial" | "failed" =
					itemsFailed === 0 ? "ok" : itemsProcessed > 0 ? "partial" : "failed"
				try {
					const run = {
						agentId: this.host.agentId,
						source: "event-write" as const,
						status,
						itemsProcessed,
						itemsFailed,
						durationMs: Date.now() - ingestStartMs,
					}
					await withFencedWrite({
						db: this.host.db,
						prefix: this.host.prefix,
						token: admitted.token,
						fn: (session) =>
							recordIngestRun({
								db: this.host.db,
								prefix: this.host.prefix,
								run,
								session,
							}),
					})
				} catch (err) {
					log.warn("ingest run recording failed after batch event write", {
						error: err instanceof Error ? err.message : String(err),
					})
				}
			}

			this.host.dirty = false
			return receipts.map(
				(receipt): WriteConversationEventReceipt =>
					receipt ?? {
						ok: false,
						code: "WRITE_ERROR",
						message: "event write not attempted",
					},
			)
		}

		// WS-11 change 4: same bounded enqueue as the single-write path — the
		// batch is ONE queue slot, so its depth accounting matches.
		return enqueueBoundedWrite(this.host, execute)
	}

	async extractEvent(params: {
		eventId: string
		scope?: MemoryScope
		scopeRef?: string
	}) {
		if (this.host.closed)
			throw new Error(
				"MongoDBMemoryManager is closed; refusing to schedule extraction",
			)
		const eventId = params.eventId.trim()
		if (!eventId) {
			throw new Error("eventId is required")
		}
		const generation = this.host.memoryJobWorkerGeneration ?? 0
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		// Tenant isolation: a scope-restricted caller may only extract from an event
		// within its authorized scope/scopeRef. Enforce ownership SYNCHRONOUSLY here,
		// before scheduling — the deterministic `extraction-${eventId}` job is often
		// would dedup away and never run.
		// M2 T13: the check runs for every caller and applies the event
		// lifecycle, so an expired, invalidated or not-yet-valid event is never
		// scheduled for extraction. A caller that names no scope is confined to
		// the agent's own event. The job takes the event's tenant from the row:
		// erasing a user finds their jobs by it.
		const owned = await eventsCollection(
			this.host.db,
			this.host.prefix,
		).findOne(
			{
				eventId,
				agentId: this.host.agentId,
				...(params.scope !== undefined ? { scope: params.scope } : {}),
				...(params.scopeRef !== undefined ? { scopeRef: params.scopeRef } : {}),
				...buildEventLifecycleClause(),
			},
			{ projection: { _id: 0, scope: 1, scopeRef: 1 } },
		)
		if (!owned) {
			const err = new Error(`event not found: ${eventId}`)
			err.name = "EventNotInScopeError"
			throw err
		}
		return this.host.scheduleBackgroundExtraction(
			eventId,
			{
				scope: owned.scope as MemoryScope | undefined,
				scopeRef: owned.scopeRef as string | undefined,
			},
			undefined,
			{ admission, generation },
		)
	}
}
