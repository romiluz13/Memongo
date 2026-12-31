// C-004: quarantine review lifecycle. Injection-classified candidates land
// in memory_quarantine with status "pending-review" and, before this module,
// had no review path: no listing, no promote, no reject, no TTL — a
// classifier false positive was silent permanent data loss. This module adds
// the three review operations:
//   - listQuarantined: bounded, oldest-first listing for the review queue
//   - promoteQuarantined: overrule the classifier and store the held fact,
//     procedure or document, with a pointer back at the quarantine row
//   - rejectQuarantined: discard the candidate, recording the decision
// Decision metadata (status, reviewedAt, reviewerId, reviewNotes) is
// persisted on the quarantine document and audited to memory_mutations —
// the audit row carries the same decision metadata so it is a self-contained
// record of who decided what and when. The audit write is best-effort (the
// decision itself is already durable on the row), but a failed audit is
// surfaced as receipt.auditError, never swallowed.
// Unreviewed entries additionally age out via the partial TTL index
// idx_memory_quarantine_ttl_pending (schema): 30-day default, so a review
// backlog can never accumulate forever. Reviewed rows (promoted/rejected)
// stay out of that index and persist as the audit trail.
import type { ClientSession, Db, Document } from "mongodb"
import { createHash, randomUUID } from "node:crypto"
import {
	createSubsystemLogger,
	redactSensitiveText,
	type MemoryScope,
} from "@memongo/lib"
import { recordMutation } from "./mongodb-mutations.js"
import {
	ErasureGateConflictError,
	isErasureGateConflictError,
	withFencedWrite,
	type AdmissionToken,
} from "./mongodb-write-fence.js"
import { kbCollection, memoryQuarantineCollection } from "./mongodb-schema.js"
import { requireTenantIdentity } from "./mongodb-tenant-identity.js"
import { DECIDED_DOCUMENT_UNSET } from "./mongodb-held-documents.js"
import { KBForeignOwnerError } from "./mongodb-kb.js"
import {
	approveDocument,
	approveProcedure,
	type HeldKind,
	heldPlanOf,
	heldReviewRow,
	isHeldKind,
	isStaleApproval,
} from "./mongodb-held-writes.js"
import {
	writeStructuredMemory,
	type StructuredMemoryEntry,
	type StructuredMemoryType,
} from "./mongodb-structured-memory.js"
import {
	CONFIDENCE_BY_SOURCE,
	type MemoryArtifact,
	type MemorySourceAgent,
} from "./types.js"

const log = createSubsystemLogger("memory:mongodb:quarantine")

export class QuarantineReviewError extends Error {
	constructor(
		readonly reason: "not-found" | "conflict" | "foreign-owner",
		message: string,
	) {
		super(message)
		this.name = "QuarantineReviewError"
	}
}

const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100

function clampListLimit(limit?: number): number {
	if (!Number.isFinite(limit)) {
		return DEFAULT_LIST_LIMIT
	}
	return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(limit ?? 0)))
}

export type QuarantineStatus =
	"pending-review" | "promoting" | "promoted" | "rejected"

/**
 * W12: a promote claim holds the row in the intermediate "promoting" state
 * for at most this long. A process that dies between the claim and the
 * finalize leaves the row recoverable once the lease expires (re-promotion
 * is an identity-keyed upsert, so it is idempotent); the TTL backstop
 * sweeps rows nobody recovers.
 */
const PROMOTE_LEASE_MS = 120_000

/** True when a promoting row's claim lease has lapsed (or was never set). */
function promoteLeaseExpired(entry: unknown): boolean {
	const expires = (entry as { promoteLeaseExpiresAt?: unknown })
		.promoteLeaseExpiresAt
	return !(expires instanceof Date) || expires.getTime() <= Date.now()
}

/** One memory_quarantine row as surfaced to a reviewer. */
export type QuarantinedEntry = {
	quarantineId: string
	agentId: string
	/** What the row holds; absent means a fact. */
	kind?: HeldKind
	scope?: string
	scopeRef?: string
	/** Every field of the held write that a reviewer has to read. */
	content: string
	/** The listing cut a long document; ask for its quarantineId to read all. */
	truncated?: true
	/** Length of a held document's text. */
	contentLength?: number
	classification: string
	tier?: "pattern" | "llm"
	matchedPatterns: string[]
	status: QuarantineStatus
	createdAt: Date
	reviewedAt?: Date
	reviewerId?: string
	reviewNotes?: string
	sourceEventIds?: string[]
}

/** Receipt for a promote/reject decision. */
export type QuarantineReviewReceipt = {
	quarantineId: string
	agentId: string
	status: "promoted" | "rejected"
	reviewedAt: Date
	reviewerId?: string
	reviewNotes?: string
	/** Id of the stored fact, procedure or document; promote only. */
	memoryId?: string
	/**
	 * The approved statement was older than the current value: it was filed in
	 * history and the record at `memoryId` still holds the current value.
	 */
	historyOnly?: true
	/** Rejection recovered a promotion claim; structured memory may remain. */
	memoryMayRemain?: true
	/** Audit record id in memory_mutations. */
	mutationId?: string
	/**
	 * W12: the structured memory was written but the quarantine row could
	 * not be finalized to "promoted" (its claim lease keeps it recoverable —
	 * a re-promotion finalizes it idempotently). The decision is durable in
	 * memory_mutations; this field surfaces the row-state gap.
	 */
	finalizeError?: string
	/**
	 * Audit write failed. The decision itself is durable on the quarantine
	 * row (status + metadata persisted before the audit attempt), but no
	 * memory_mutations record exists for it; `mutationId` is then absent.
	 * Surfaced rather than swallowed so callers can flag the audit gap.
	 */
	auditError?: string
}

/**
 * List the quarantined entries of one tenant (agentId, scope, scopeRef),
 * oldest first (FIFO review queue). `status` filters the lifecycle stage;
 * unset lists every stage so the console can show decided history alongside
 * the pending queue. A row written without a scope belongs to no tenant and
 * is not listed. `quarantineId` selects one row, with its text in full.
 */
export async function listQuarantined(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	status?: QuarantineStatus
	quarantineId?: string
	limit?: number
}): Promise<QuarantinedEntry[]> {
	const { db, prefix, status, quarantineId } = params
	const tenant = requireTenantIdentity("listQuarantined", params)
	const limit = clampListLimit(params.limit)
	const docs = await memoryQuarantineCollection(db, prefix)
		.find(
			{
				...tenant,
				...(status ? { status } : {}),
				...(quarantineId ? { quarantineId } : {}),
			},
			// One held document can be megabytes long.
			quarantineId ? {} : { projection: { "kbCandidate.content": 0 } },
		)
		.sort({ createdAt: 1 })
		.limit(limit)
		.toArray()
	return docs.map((doc) =>
		isHeldKind(doc.kind) ? heldReviewRow(doc) : doc,
	) as unknown as QuarantinedEntry[]
}

type ReviewMetadata = {
	reviewerId?: string
	reviewNotes?: string
}

type DecisionFields = {
	reviewedAt: Date
	reviewerId?: string
	reviewNotes?: string
}

function buildDecisionFields(metadata: ReviewMetadata): DecisionFields {
	const now = new Date()
	return {
		reviewedAt: now,
		...(metadata.reviewerId ? { reviewerId: metadata.reviewerId } : {}),
		...(metadata.reviewNotes ? { reviewNotes: metadata.reviewNotes } : {}),
	}
}

type PromotionPlan = {
	/** What the audit record names. */
	match: { type: string; key: string }
	restored: boolean
	/** The fact to write; absent for the other kinds. */
	fact?: StructuredMemoryEntry
}

/**
 * The fact a row holds: the stored candidate verbatim, or the reviewed text
 * when the row has none.
 */
function factPlanOf(entry: Document): PromotionPlan {
	const { agentId, quarantineId } = entry as QuarantinedEntry
	const content = typeof entry.content === "string" ? entry.content : ""
	// W12: exact roundtrip for structured-write-sourced rows; the reviewed
	// text verbatim for rows with no stored candidate shape.
	const storedCandidate =
		entry.structuredCandidate && typeof entry.structuredCandidate === "object"
			? (entry.structuredCandidate as Record<string, unknown>)
			: null
	const candidateType =
		typeof storedCandidate?.type === "string" ? storedCandidate.type : undefined
	const candidateKey =
		typeof storedCandidate?.key === "string" ? storedCandidate.key : undefined
	const candidateValue =
		typeof storedCandidate?.value === "string"
			? storedCandidate.value
			: undefined
	const candidateUsable =
		candidateType !== undefined &&
		candidateKey !== undefined &&
		candidateValue !== undefined
	let match: { type: StructuredMemoryType; key: string; value: string }
	if (candidateUsable) {
		// The candidate's type was a validated StructuredMemoryType at ingress
		// (it came from a StructuredMemoryEntry); the doc read-back only
		// proves string-ness, hence the narrow cast.
		match = {
			type: candidateType as StructuredMemoryType,
			key: candidateKey,
			value: candidateValue,
		}
	} else if (content.trim()) {
		const hash = createHash("sha1").update(content.toLowerCase())
		match = {
			type: "fact",
			key: `fact-${hash.digest("hex").slice(0, 12)}`,
			value: content,
		}
	} else {
		throw new Error(
			`quarantine entry ${quarantineId} has no content to promote`,
		)
	}

	const eventTime =
		entry.validFrom instanceof Date ? entry.validFrom : undefined
	const memoryEntry: StructuredMemoryEntry = {
		// W12: rebuild the persisted candidate verbatim (shape fields only —
		// tenant identity and provenance are always re-derived here). The
		// original confidence (if stored) is applied in the explicit
		// `confidence` field below; a stored sourceAgent wins over the
		// review default so the roundtrip preserves who originally produced
		// the memory.
		...(candidateUsable && storedCandidate
			? {
					...(typeof storedCandidate.sessionId === "string"
						? { sessionId: storedCandidate.sessionId }
						: {}),
					...(Array.isArray(storedCandidate.tags)
						? { tags: storedCandidate.tags as string[] }
						: {}),
					...(typeof storedCandidate.context === "string"
						? { context: storedCandidate.context }
						: {}),
					...(storedCandidate.artifact
						? { artifact: storedCandidate.artifact as MemoryArtifact }
						: {}),
				}
			: {}),
		type: match.type,
		key: match.key,
		value: match.value,
		agentId,
		source: "agent",
		confidence:
			candidateUsable && storedCandidate
				? typeof storedCandidate.confidence === "number"
					? storedCandidate.confidence
					: CONFIDENCE_BY_SOURCE.agent_extracted
				: CONFIDENCE_BY_SOURCE.agent_extracted,
		sourceAgent:
			candidateUsable && storedCandidate?.sourceAgent
				? (storedCandidate.sourceAgent as MemorySourceAgent)
				: { id: agentId, name: "quarantine-review" },
		sourceEventIds: Array.isArray(entry.sourceEventIds)
			? (entry.sourceEventIds as string[])
			: undefined,
		...(entry.scope ? { scope: entry.scope as MemoryScope } : {}),
		...(entry.scopeRef ? { scopeRef: entry.scopeRef as string } : {}),
		...(eventTime ? { validFrom: eventTime } : {}),
		provenance: {
			...(candidateUsable
				? (storedCandidate?.provenance as Record<string, unknown> | undefined)
				: {}),
			...(eventTime ? { validTimeSource: "event" } : {}),
			quarantineId,
			originalClassification: entry.classification,
			matchedPatterns: entry.matchedPatterns,
			promotedByReview: true,
			...(candidateUsable ? { restoredCandidate: true } : {}),
		},
	}
	return { match, restored: candidateUsable, fact: memoryEntry }
}

/**
 * Whose memory a review decided on. Its audit row keeps it, so erasing that
 * owner still finds the row after the held entry is gone.
 */
function ownerOf(entry: { scope?: unknown; scopeRef?: unknown }) {
	return {
		...(typeof entry.scope === "string" ? { scope: entry.scope } : {}),
		...(typeof entry.scopeRef === "string" ? { scopeRef: entry.scopeRef } : {}),
	}
}

/**
 * Promote a quarantined candidate: overrule the injection classifier and
 * store it as the fact, procedure or document it was sent as.
 *
 * W12 claim protocol (leased intermediate state): the row flips
 * pending-review -> "promoting" (a LEASED claim, not a terminal decision)
 * BEFORE the memory write, so two concurrent reviews cannot double-write.
 * The memory write then finalizes promoting -> promoted. If the process
 * dies between claim and finalize, the row stays "promoting" with an
 * expired lease — recoverable by a re-promotion (writeStructuredMemory is
 * an identity-keyed upsert, so re-running it is idempotent; a stored
 * procedure or document names the row it came from). A thrown write error
 * reverts the claim to pending-review as before.
 *
 * Candidate identity: a structured write that was routed to quarantine
 * persists its FULL original entry as `structuredCandidate` at ingress
 * (mongodb-structured-memory.ts); promotion rebuilds that exact entry —
 * original type/key/value preserved verbatim. Rows without a stored
 * candidate (consolidator-sourced conversation text) become a fact holding the
 * reviewed text verbatim: the reviewer decided to keep those words, and
 * nothing here guesses another shape. Empty content fails loudly.
 */
export async function promoteQuarantined(params: {
	db: Db
	prefix: string
	agentId: string
	quarantineId: string
	embeddingMode: import("@memongo/lib").MemoryMongoDBEmbeddingMode
	reviewerId?: string
	reviewNotes?: string
	/** How an approved document is cut for search. */
	chunking?: { tokens: number; overlap: number }
	admission?: AdmissionToken
}): Promise<QuarantineReviewReceipt> {
	const { db, prefix, agentId, quarantineId, embeddingMode, admission } = params
	if (
		admission &&
		(admission.kind !== "admission" || admission.agentId !== agentId)
	)
		throw new ErasureGateConflictError(agentId)
	const collection = memoryQuarantineCollection(db, prefix)

	const claimPromotion = async (session?: ClientSession) => {
		const entry = await collection.findOne(
			{ quarantineId, agentId },
			session ? { session } : undefined,
		)
		if (!entry) {
			throw new QuarantineReviewError(
				"not-found",
				`quarantine entry not found: ${quarantineId}`,
			)
		}
		if (entry.status === "promoted" || entry.status === "rejected") {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} already reviewed (status=${entry.status})`,
			)
		}
		if (entry.status === "promoting" && !promoteLeaseExpired(entry)) {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} promotion already in progress (claim lease active)`,
			)
		}
		const recovering = entry.status === "promoting"
		if (
			["user", "tenant", "session", "workspace"].includes(entry.scope) &&
			!(typeof entry.scopeRef === "string" && entry.scopeRef.trim())
		) {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} has unresolved scope identity; reject remains available or resubmit with explicit scopeRef`,
			)
		}

		const plan: PromotionPlan = isHeldKind(entry.kind)
			? heldPlanOf(entry)
			: factPlanOf(entry)

		const decision = buildDecisionFields(params)
		const now = new Date()
		// Claim (or, when recovering an expired lease, re-claim) the row in the
		// leased intermediate state. The CAS filter keeps concurrent reviews and
		// live-lease re-promotions from double-claiming.
		const claimFilter = recovering
			? {
					quarantineId,
					agentId,
					status: "promoting" as const,
					$or: [
						{ promoteLeaseExpiresAt: { $lt: now } },
						{ promoteLeaseExpiresAt: { $exists: false } },
					],
				}
			: { quarantineId, agentId, status: "pending-review" as const }
		const claim = await collection.updateOne(
			claimFilter,
			{
				$set: {
					...decision,
					status: "promoting" as const,
					promoteClaimedAt: now,
					promoteLeaseExpiresAt: new Date(now.getTime() + PROMOTE_LEASE_MS),
				},
			},
			session ? { session } : undefined,
		)
		if (claim.matchedCount === 0) {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} concurrently reviewed; no changes applied`,
			)
		}

		return { decision, plan, entry, claimedAt: now }
	}
	const { decision, plan, entry, claimedAt } = admission
		? await withFencedWrite({
				db,
				prefix,
				token: admission,
				fn: claimPromotion,
			})
		: await claimPromotion()
	const classification = entry.classification
	const matchedPatterns = entry.matchedPatterns

	let writeResult: { upserted: boolean; id: string; historyOnly?: boolean }
	const isDocument = entry.kind === "kb-document"
	// This approval's claim: a slow one can outlive its lease, and the row then
	// belongs to the next reviewer.
	const claimedRow = {
		quarantineId,
		agentId,
		status: "promoting" as const,
		promoteClaimedAt: claimedAt,
	}
	const requireClaim = async (session?: ClientSession) => {
		// A forget can take the claimed row before this write.
		const claimed = await collection.findOne(claimedRow, {
			projection: { _id: 1 },
			...(session ? { session } : {}),
		})
		if (!claimed)
			throw new QuarantineReviewError(
				"not-found",
				`quarantine entry not found: ${quarantineId}`,
			)
	}
	const write = async (session?: ClientSession) => {
		const approval = { db, prefix, row: entry, embeddingMode }
		if (isDocument)
			return approveDocument({
				...approval,
				...(params.chunking ? { chunking: params.chunking } : {}),
				...(admission ? { admission } : {}),
				requireClaim,
			})
		if (entry.kind === "procedure")
			return approveProcedure({ ...approval, ...(session ? { session } : {}) })
		if (!plan.fact)
			throw new Error(`quarantine entry ${quarantineId} has an unknown kind`)
		return writeStructuredMemory({
			db,
			prefix,
			entry: plan.fact,
			embeddingMode,
			...(session
				? { session, transactionalSideEffects: "inline" as const }
				: {}),
			// C-008: the review IS the overrule. This write re-enters the
			// write-structured path AFTER a human reviewed the flagged
			// content (the row only reaches "promoting" through
			// decideQuarantine), so the tier-1 classifier verdict is
			// intentionally superseded — without this, every promotion
			// would loop straight back into quarantine.
			injectionClassification: "skip",
		})
	}
	try {
		// A document opens its own fence and checks the claim inside it.
		writeResult =
			admission && !isDocument
				? await withFencedWrite({
						db,
						prefix,
						token: admission,
						fn: async (session) => {
							await requireClaim(session)
							return write(session)
						},
					})
				: await write()
	} catch (err) {
		if (admission && isErasureGateConflictError(err)) throw err
		// Compensating revert: the claim holds the row in "promoting", but no
		// memory exists — put it back in the queue and surface the error.
		// (A process that dies HERE leaves the leased claim, which the
		// expired-lease recovery above handles — W12.)
		const revertClaim = async (session?: ClientSession) => {
			const options = session ? { session } : undefined
			const started =
				isDocument &&
				(await kbCollection(db, prefix).findOne(
					{ agentId, quarantineId },
					{ projection: { _id: 1 }, ...options },
				))
			// Part of the document is stored. The row stays claimed with its lease
			// ended, so it can be approved again, and a rejection says that text
			// may remain.
			if (started)
				return collection.updateOne(
					claimedRow,
					{ $set: { promoteLeaseExpiresAt: new Date(0) } },
					options,
				)
			return collection.updateOne(
				claimedRow,
				{
					$set: {
						status: "pending-review",
					},
					$unset: {
						reviewedAt: "",
						reviewerId: "",
						reviewNotes: "",
						promoteClaimedAt: "",
						promoteLeaseExpiresAt: "",
					},
				},
				options,
			)
		}
		if (admission)
			await withFencedWrite({ db, prefix, token: admission, fn: revertClaim })
		else await revertClaim()
		if (isStaleApproval(err))
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId}: the stored version changed after this one was held; reject it, or have it sent again`,
			)
		if (err instanceof KBForeignOwnerError)
			throw new QuarantineReviewError(
				"foreign-owner",
				`quarantine entry ${quarantineId}: another agent owns the stored document`,
			)
		throw err
	}

	// Finalize: promoting -> promoted, with the written memory id on the
	// row. A failure here must NOT revert (the memory exists); the leased
	// claim keeps the row recoverable and the receipt surfaces the gap.
	let finalizeError: string | undefined
	try {
		const finalizePromotion = (session?: ClientSession) =>
			collection.updateOne(
				claimedRow,
				{
					$set: {
						...decision,
						status: "promoted" as const,
						memoryId: writeResult.id,
					},
					...(isDocument ? { $unset: DECIDED_DOCUMENT_UNSET } : {}),
				},
				session ? { session } : undefined,
			)
		const finalized = admission
			? await withFencedWrite({
					db,
					prefix,
					token: admission,
					fn: finalizePromotion,
				})
			: await finalizePromotion()
		if (finalized.matchedCount === 0) {
			finalizeError =
				"quarantine row left in promoting: row changed state during promotion"
		}
	} catch (err) {
		if (admission && isErasureGateConflictError(err)) throw err
		finalizeError = redactSensitiveText(
			err instanceof Error ? err.message : String(err),
		)
		log.warn(
			`promote finalize failed for quarantine=${quarantineId} (row left recoverable in promoting): ${finalizeError}`,
		)
	}

	const receipt: QuarantineReviewReceipt = {
		quarantineId,
		agentId,
		status: "promoted",
		reviewedAt: decision.reviewedAt,
		...(params.reviewerId ? { reviewerId: params.reviewerId } : {}),
		...(params.reviewNotes ? { reviewNotes: params.reviewNotes } : {}),
		memoryId: writeResult.id,
		...(writeResult.historyOnly ? { historyOnly: true as const } : {}),
		...(finalizeError ? { finalizeError } : {}),
	}

	const auditPromotion = (session?: ClientSession) =>
		recordMutation({
			db,
			prefix,
			...(session ? { session } : {}),
			mutation: {
				collectionName: "memory_quarantine",
				documentId: quarantineId,
				operation: "update",
				agentId,
				oldValue: null,
				newValue: {
					...ownerOf(entry),
					status: finalizeError ? "promoting (finalize pending)" : "promoted",
					memoryId: writeResult.id,
					type: plan.match.type,
					key: plan.match.key,
				},
				changedFields: ["status", "reviewedAt"],
				severity: "warning",
				meta: {
					decision: "promoted",
					quarantineId,
					originalClassification: classification,
					matchedPatterns: matchedPatterns,
					...(plan.restored ? { restoredCandidate: true } : {}),
					...(finalizeError ? { finalizeError } : {}),
					...(params.reviewerId ? { reviewerId: params.reviewerId } : {}),
					...(params.reviewNotes ? { reviewNotes: params.reviewNotes } : {}),
					reviewedAt: decision.reviewedAt,
				},
			},
		})
	try {
		const { mutationId } = admission
			? await withFencedWrite({
					db,
					prefix,
					token: admission,
					fn: auditPromotion,
				})
			: await auditPromotion()
		receipt.mutationId = mutationId
	} catch (err) {
		if (admission && isErasureGateConflictError(err)) throw err
		// The decision is durable on the row; the ledger copy failed. Surface
		// the gap on the receipt instead of swallowing it.
		receipt.auditError = redactSensitiveText(
			err instanceof Error ? err.message : String(err),
		)
		log.warn(
			`promote audit record failed for quarantine=${quarantineId}: ${receipt.auditError}`,
		)
	}

	return receipt
}

/**
 * Reject a quarantined candidate: mark it rejected with decision metadata.
 * The row is kept (not deleted) so the decision survives as audit trail;
 * only pending-review rows age out via the TTL index.
 */
export async function rejectQuarantined(params: {
	db: Db
	prefix: string
	agentId: string
	quarantineId: string
	reviewerId?: string
	reviewNotes?: string
	admission?: AdmissionToken
}): Promise<QuarantineReviewReceipt> {
	const { db, prefix, agentId, quarantineId, admission } = params
	if (
		admission &&
		(admission.kind !== "admission" || admission.agentId !== agentId)
	)
		throw new ErasureGateConflictError(agentId)
	const collection = memoryQuarantineCollection(db, prefix)
	const rejectDecision = async (session?: ClientSession) => {
		const entry = await collection.findOne(
			{ quarantineId, agentId },
			session ? { session } : undefined,
		)
		if (!entry) {
			throw new QuarantineReviewError(
				"not-found",
				`quarantine entry not found: ${quarantineId}`,
			)
		}
		if (entry.status === "promoted" || entry.status === "rejected") {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} already reviewed (status=${entry.status})`,
			)
		}
		// W12: a promote claim with a live lease owns the row; an expired one
		// (crashed promoter) is recoverable — rejection is a valid resolution.
		if (entry.status === "promoting" && !promoteLeaseExpired(entry)) {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} promotion already in progress (claim lease active)`,
			)
		}
		const recoveringPromotion = entry.status === "promoting"
		const isDocument = entry.kind === "kb-document"

		const decision = {
			...buildDecisionFields(params),
			status: "rejected" as const,
		}
		const rejectFilter = recoveringPromotion
			? {
					quarantineId,
					agentId,
					status: "promoting" as const,
					$or: [
						{ promoteLeaseExpiresAt: { $lt: new Date() } },
						{ promoteLeaseExpiresAt: { $exists: false } },
					],
				}
			: { quarantineId, agentId, status: "pending-review" as const }
		const result = await collection.updateOne(
			rejectFilter,
			{
				$set: decision,
				...(recoveringPromotion || isDocument
					? {
							$unset: {
								...(isDocument ? DECIDED_DOCUMENT_UNSET : {}),
								...(recoveringPromotion
									? { promoteClaimedAt: "", promoteLeaseExpiresAt: "" }
									: {}),
							},
						}
					: {}),
			},
			session ? { session } : undefined,
		)
		if (result.matchedCount === 0) {
			throw new QuarantineReviewError(
				"conflict",
				`quarantine entry ${quarantineId} concurrently reviewed; no changes applied`,
			)
		}

		return {
			decision,
			recoveringPromotion,
			classification: entry.classification,
			owner: ownerOf(entry),
		}
	}
	const { decision, recoveringPromotion, classification, owner } = admission
		? await withFencedWrite({
				db,
				prefix,
				token: admission,
				fn: rejectDecision,
			})
		: await rejectDecision()

	const receipt: QuarantineReviewReceipt = {
		quarantineId,
		agentId,
		status: "rejected",
		reviewedAt: decision.reviewedAt,
		...(recoveringPromotion ? { memoryMayRemain: true as const } : {}),
		...(params.reviewerId ? { reviewerId: params.reviewerId } : {}),
		...(params.reviewNotes ? { reviewNotes: params.reviewNotes } : {}),
	}

	try {
		const audit = (session?: ClientSession) =>
			recordMutation({
				db,
				prefix,
				...(session ? { session } : {}),
				mutation: {
					collectionName: "memory_quarantine",
					documentId: quarantineId,
					operation: "update",
					agentId,
					oldValue: null,
					newValue: { status: "rejected", ...owner },
					changedFields: ["status", "reviewedAt"],
					severity: "warning",
					meta: {
						decision: "rejected",
						quarantineId,
						originalClassification: classification,
						...(recoveringPromotion
							? {
									recoveredFromPromoting: true,
									note: "a promotion claim was in flight; a partially completed promotion may have written structured memory with provenance pointing at this quarantineId — inspect before relying on this rejection",
								}
							: {}),
						...(params.reviewerId ? { reviewerId: params.reviewerId } : {}),
						...(params.reviewNotes ? { reviewNotes: params.reviewNotes } : {}),
						reviewedAt: decision.reviewedAt,
					},
				},
			})
		const { mutationId } = admission
			? await withFencedWrite({ db, prefix, token: admission, fn: audit })
			: await audit()
		receipt.mutationId = mutationId
	} catch (err) {
		if (admission && isErasureGateConflictError(err)) throw err
		// The decision is durable on the row; the ledger copy failed. Surface
		// the gap on the receipt instead of swallowing it.
		receipt.auditError = redactSensitiveText(
			err instanceof Error ? err.message : String(err),
		)
		log.warn(
			`reject audit record failed for quarantine=${quarantineId}: ${receipt.auditError}`,
		)
	}

	return receipt
}

/**
 * Insert a quarantined candidate directly (test/admin seam; the consolidator
 * writes its own rows). Exposed so the review lifecycle can be exercised
 * end-to-end without invoking the classifier.
 */
export async function insertQuarantinedForReview(params: {
	db: Db
	prefix: string
	agentId: string
	content: string
	scope?: string
	scopeRef?: string
	classification?: string
	matchedPatterns?: string[]
	sourceEventIds?: string[]
	createdAt?: Date
}): Promise<{ quarantineId: string }> {
	const quarantineId = randomUUID()
	await memoryQuarantineCollection(params.db, params.prefix).insertOne({
		quarantineId,
		agentId: params.agentId,
		...(params.scope ? { scope: params.scope } : {}),
		...(params.scopeRef ? { scopeRef: params.scopeRef } : {}),
		content: params.content,
		classification: params.classification ?? "injection-likely",
		tier: "pattern",
		matchedPatterns: params.matchedPatterns ?? [],
		status: "pending-review",
		createdAt: params.createdAt ?? new Date(),
		...(params.sourceEventIds ? { sourceEventIds: params.sourceEventIds } : {}),
	})
	return { quarantineId }
}
