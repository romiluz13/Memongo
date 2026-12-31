import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import type { Db, MongoClient, ClientSession } from "mongodb"
import {
	type MemoryMongoDBEmbeddingMode,
	type MemoryScope,
	createSubsystemLogger,
} from "@memongo/lib"
import {
	CHUNK_SCHEME_VERSION,
	chunkMarkdown,
	hashText,
	isDuplicateKeyError,
	runUnorderedBulkWriteCounted,
} from "./internal.js"
import {
	recordEmbeddingSpend,
	recordEmbeddingSpendInSession,
} from "./mongodb-cost-ledger.js"
import { type HeldDocument, holdDocument } from "./mongodb-held-documents.js"
import {
	type ChunkUpsert,
	completedImport,
	importInSteps,
	KBImportSupersededError,
	LARGE_DOCUMENT_CHUNKS,
	sameVersion,
} from "./mongodb-kb-large-import.js"
import { invalidateQueryCache } from "./mongodb-query-cache.js"
import { kbCollection, kbChunksCollection } from "./mongodb-schema.js"
import { INDEX_AUTOEMBED_MODEL } from "./mongodb-schema-search-definitions.js"
import { resolveScopeRef } from "./mongodb-scope.js"
import {
	guardTransactionSize,
	MAJORITY_TRANSACTION_OPTIONS,
	needsSmallerTransactions,
	typedTransactionError,
} from "./mongodb-transactions.js"
import {
	isErasureGateConflictError,
	withFencedWrite,
	type AdmissionToken,
} from "./mongodb-write-fence.js"

import { newTextOf, screenWrite } from "./mongodb-write-screen.js"

const log = createSubsystemLogger("memory:mongodb:kb")

// ---------------------------------------------------------------------------
// Tenant scoping (issue #27)
//
// KB documents and chunks are tagged with the resolved {agentId, scope,
// scopeRef} of the caller. `scopeRef` is the concrete isolation namespace
// (e.g. "agent:foo", "global") and is the key every read/write/delete path
// filters on, so tenants sharing one physical collection cannot observe or
// mutate each other's KB. Callers wanting a shared corpus use scope "global"
// or "tenant".
//
// Two read semantics coexist by design (C-035/S-6):
// - scopeRef-partitioned reads — listKBDocuments, getKBStats,
//   removeKBDocument, and searchKB filter on scopeRef only. `agentId` is
//   tagged but intentionally NOT filtered here: under scope "global" or
//   "tenant" the corpus is shared, so any agent resolving that scopeRef may
//   list, search, stat, or (for admins) remove documents in it. This is the
//   documented shared-global KB semantic.
// - identity-strict reads — the readFile kb locator returns FULL document
//   content, so it filters on all three tags {agentId, scope, scopeRef} of
//   the caller's resolved identity (mongodb-manager-read.ts, C-035). A
//   global-scope document is readable there only by the agent that ingested
//   it, via an explicit `?scope=global` on the path; cross-agent shared
//   corpus reads go through the scopeRef-partitioned search/list paths
//   above, which return snippets and metadata, not full content.
// ---------------------------------------------------------------------------

export type KBScope = {
	agentId: string
	scope?: MemoryScope
	scopeRef?: string
	// Companion ids required by non-agent scopes. Forwarded to resolveScopeRef so
	// user/tenant/session resolve correctly (and throw when missing) and workspace
	// does not silently fall back to workspace:${agentId}.
	userId?: string
	tenantId?: string
	sessionId?: string
	workspaceDir?: string
}

type ResolvedKBScope = { agentId: string; scope: MemoryScope; scopeRef: string }

function resolveKBScope(scope: KBScope): ResolvedKBScope {
	const resolvedScope = scope.scope ?? "agent"
	const scopeRef = resolveScopeRef({
		agentId: scope.agentId,
		scope: resolvedScope,
		scopeRef: scope.scopeRef,
		userId: scope.userId,
		tenantId: scope.tenantId,
		sessionId: scope.sessionId,
		workspaceDir: scope.workspaceDir,
	})
	return { agentId: scope.agentId, scope: resolvedScope, scopeRef }
}

// ---------------------------------------------------------------------------
// Admission fence (plan e5ec10dc §2/§3 S2)
//
// Ordinary per-document failure types for the admission branch. They are NOT
// gate conflicts: a KBAdmissionError/KBForeignOwnerError/KBParentVanishedError
// fails that one document closed (error recorded, no mutation, no skip claim);
// only ErasureGateConflictError aborts the whole attempt (C2).
// ---------------------------------------------------------------------------

export class KBAdmissionError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "KBAdmissionError"
	}
}

export class KBForeignOwnerError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "KBForeignOwnerError"
	}
}

export class KBParentVanishedError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "KBParentVanishedError"
	}
}

/**
 * §2.1 admission precondition, enforced at BOTH entries before any work.
 * Absent admission is a no-op. Present admission requires kind "admission",
 * the caller's own agentId, and the canonical agent scope derivation
 * (`agent:${agentId}` with no override) — it validates the supplied
 * identity; it does not capture or refresh an epoch.
 */
function assertKBAdmission(
	scope: KBScope,
	admission?: AdmissionToken,
	approval?: KBApproval,
): void {
	if (!admission) {
		return
	}
	const resolved = resolveKBScope(scope)
	if (
		admission.kind !== "admission" ||
		admission.agentId !== resolved.agentId ||
		// An approval writes to the scope the document was held in.
		(!approval &&
			(resolved.scope !== "agent" ||
				resolved.scopeRef !== `agent:${resolved.agentId}`))
	) {
		throw new KBAdmissionError(
			"admission requires its owner's canonical agent scope",
		)
	}
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type KBDocument = {
	title: string
	content: string
	source: {
		type: "file" | "url" | "manual" | "api"
		path?: string
		url?: string
		mimeType?: string
		originalName?: string
		importedBy: "wizard" | "cli" | "api" | "agent"
	}
	tags?: string[]
	category?: string
	hash: string
}

export type KBIngestResult = {
	documentsProcessed: number
	chunksCreated: number
	skipped: number
	errors: string[]
	/** Documents that match the injection screen and are not stored. */
	held: HeldDocument[]
}

/** A reviewer approved this document: it is not screened, and errors throw. */
export type KBApproval = {
	quarantineId: string
	/** Runs in the writing transaction, before the first write. */
	beforeWrite: (session?: ClientSession) => Promise<void>
	/** Throws when the reviewer's claim is gone; runs before the last write. */
	beforeComplete: (session?: ClientSession) => Promise<void>
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

export async function ingestToKB(params: {
	db: Db
	prefix: string
	scope: KBScope
	documents: KBDocument[]
	embeddingMode: MemoryMongoDBEmbeddingMode
	chunking?: { tokens: number; overlap: number }
	model?: string
	force?: boolean
	maxDocumentSize?: number
	client?: MongoClient
	/** Admission token (plan e5ec10dc §3 S2): present → the fenced, fail-closed
	 * write boundary; absent → every current path byte-preserved. */
	admission?: AdmissionToken
	approval?: KBApproval
	progress?: (update: {
		completed: number
		total: number
		label: string
	}) => void
}): Promise<KBIngestResult> {
	const { db, prefix, documents, force, progress, admission, approval } = params
	// §2.1: the guard fires before collections, dedup or chunking.
	assertKBAdmission(params.scope, admission, approval)
	const { agentId, scope: memoryScope, scopeRef } = resolveKBScope(params.scope)
	// Clamp under the 16 MiB BSON document limit with headroom for the KB
	// document's own metadata — a caller override above the ceiling would only
	// trade this guard's clear error for a raw driver failure at insertOne.
	const MAX_DOC_SIZE_CEILING = 15 * 1024 * 1024
	const maxDocSize = Math.min(
		params.maxDocumentSize ?? 10 * 1024 * 1024, // default 10MB
		MAX_DOC_SIZE_CEILING,
	)
	const chunking = params.chunking ?? { tokens: 600, overlap: 100 }
	const model = params.model ?? INDEX_AUTOEMBED_MODEL
	const kb = kbCollection(db, prefix)
	const kbChunks = kbChunksCollection(db, prefix)

	const result: KBIngestResult = {
		documentsProcessed: 0,
		chunksCreated: 0,
		skipped: 0,
		errors: [],
		held: [],
	}

	for (let i = 0; i < documents.length; i++) {
		const doc = documents[i]
		progress?.({ completed: i, total: documents.length, label: doc.title })

		try {
			// Size enforcement — reject documents that exceed maxDocumentSize.
			// Measured in UTF-8 bytes (what BSON stores), not UTF-16 code units:
			// .length undercounts non-ASCII content by up to 3×.
			const contentBytes = Buffer.byteLength(doc.content, "utf8")
			if (contentBytes > maxDocSize) {
				result.errors.push(
					`${doc.title}: document too large (${contentBytes} bytes > ${maxDocSize} limit)`,
				)
				result.skipped++
				continue
			}

			// F10: Dedup check by source.path first, then content hash.
			// If a document with the same path exists, replace it only if hash changed.
			// These dedup lookups are OUTSIDE the transaction body (read-only I/O).
			//
			// C2: a same-content parent only skips when it is COMPLETE
			// (chunksComplete === true). A parent whose chunk writes partially
			// failed — or a legacy parent written before the marker existed —
			// must be REPAIRED (chunks re-upserted, then flipped complete), not
			// skipped: skipping froze the KB with permanently missing chunks.
			// §2.2 owner-checked dedup results: with admission, every hit
			// must carry this caller's identity (agentId/scope/scopeRef);
			// without admission the wrapper returns the hit unchanged
			// (byte-preserved semantics). A foreign unique-key collision is
			// NOT successful dedup.
			const requireOwned = (
				hit: Record<string, unknown> | null,
				via: string,
			): Record<string, unknown> | null => {
				if (
					admission &&
					hit &&
					(hit.agentId !== agentId ||
						hit.scope !== memoryScope ||
						hit.scopeRef !== scopeRef)
				) {
					throw new KBForeignOwnerError(
						`${doc.title}: ${via} matched a parent owned by ${String(hit.agentId)}`,
					)
				}
				return hit
			}
			let reIngestionOldId: string | null = null
			let reIngestionOldDocId: unknown = null
			let repairExistingDocId: string | null = null
			// The version this one replaces or repairs.
			let stored: Record<string, unknown> | null = null
			if (!force) {
				const sourcePath = doc.source.path ?? doc.title
				const existingByPath = requireOwned(
					await kb.findOne({
						"source.path": sourcePath,
						scopeRef,
					}),
					"path dedup",
				)
				stored = existingByPath
				if (existingByPath) {
					// An approval that stopped is replaced, never repaired: a
					// repair would keep its title, tags and category.
					if (existingByPath.hash === doc.hash && !existingByPath.approving) {
						// W07: a same-hash skip is only valid when the stored
						// chunks were written by the current identity scheme.
						// Legacy pre-ordinal rows fall through to the repair
						// path (clean-replace chunks, re-flag the parent).
						const schemeCurrent =
							existingByPath.chunkScheme === CHUNK_SCHEME_VERSION
						if (existingByPath.chunksComplete === true && schemeCurrent) {
							// Same content, fully persisted — skip
							result.skipped++
							continue
						}
						repairExistingDocId = String(existingByPath._id)
					} else {
						// Hash changed — mark for re-ingestion (delete old + insert new)
						reIngestionOldId = String(existingByPath._id)
						reIngestionOldDocId = existingByPath._id
					}
				} else {
					// No path match — check hash as fallback
					const existingByHash = requireOwned(
						await kb.findOne({ hash: doc.hash, scopeRef }),
						"hash dedup",
					)
					stored = existingByHash
					if (existingByHash?.approving) {
						reIngestionOldId = String(existingByHash._id)
						reIngestionOldDocId = existingByHash._id
					} else if (existingByHash) {
						const schemeCurrent =
							existingByHash.chunkScheme === CHUNK_SCHEME_VERSION
						if (existingByHash.chunksComplete === true && schemeCurrent) {
							result.skipped++
							continue
						}
						repairExistingDocId = String(existingByHash._id)
					}
				}
			}

			// Generate a document ID — or reuse the incomplete parent's id on a
			// C2 repair so the re-upserted chunks attach to the parent that
			// already owns the hash.
			const docId = repairExistingDocId ?? crypto.randomUUID()
			const importId = crypto.randomUUID()

			// Prepare force-mode dedup lookup OUTSIDE transaction
			let forceOldId: string | null = null
			let forceOldDocId: unknown = null
			if (force) {
				const existingDoc = requireOwned(
					await kb.findOne({ hash: doc.hash, scopeRef }),
					"force dedup",
				)
				stored = existingDoc
				if (existingDoc) {
					forceOldId = String(existingDoc._id)
					forceOldDocId = existingDoc._id
				}
			}

			const { title, content, tags, category, source } = doc
			const match = approval
				? null
				: screenWrite(
						// Text of an approval that stopped was never admitted.
						newTextOf(
							[title, content, tags, category, source],
							stored?.approving ? null : stored,
						),
					)
			if (match) {
				const hold = (session?: ClientSession) =>
					holdDocument({
						db,
						prefix,
						...(session ? { session } : {}),
						agentId,
						scope: memoryScope,
						scopeRef,
						doc,
						...(force ? { force } : {}),
						match,
					})
				const held = admission
					? await withFencedWrite({ db, prefix, token: admission, fn: hold })
					: await hold()
				result.held.push(held)
				log.warn(
					`quarantined KB document ${title}: injection patterns=${match.matchedPatterns.join(",")}`,
				)
				continue
			}

			// Chunk the document content — OUTSIDE transaction body (CPU-bound)
			const chunks = chunkMarkdown(doc.content, chunking)

			// Build the chunk operation list (data prep, not DB I/O)
			const chunkOps: ChunkUpsert[] = chunks.map((chunk) => {
				const chunkDoc: Record<string, unknown> = {
					docId,
					agentId,
					scope: memoryScope,
					scopeRef,
					path: doc.source.path ?? doc.title,
					source: "kb",
					startLine: chunk.startLine,
					endLine: chunk.endLine,
					// W07: emission ordinal — segments of one long source line
					// share {startLine, endLine}, so the ordinal is what keeps
					// their unique-key identities distinct.
					ordinal: chunk.ordinal,
					hash: chunk.hash,
					model,
					text: chunk.text,
					updatedAt: new Date(),
				}
				return {
					updateOne: {
						filter: {
							scopeRef,
							path: doc.source.path ?? doc.title,
							startLine: chunk.startLine,
							endLine: chunk.endLine,
							ordinal: chunk.ordinal,
						},
						update: { $set: chunkDoc },
						upsert: true,
					},
				}
			})

			// The new KB document to insert. C2: parents are born INCOMPLETE and
			// are flipped to chunksComplete only after every chunk write lands
			// (transactional path flips inside the transaction, so a commit
			// always implies complete). If the process dies mid-write, the
			// leftover parent reads as incomplete and the next ingest repairs it
			// instead of skipping it.
			const newKBDoc: Record<string, unknown> = {
				_id: docId,
				agentId,
				scope: memoryScope,
				scopeRef,
				title: doc.title,
				content: doc.content,
				source: {
					...doc.source,
					importedAt: new Date(),
				},
				tags: doc.tags ?? [],
				// Omit category when absent — the KB validator types it as a
				// string, so writing an explicit null fails validation.
				...(doc.category ? { category: doc.category } : {}),
				hash: doc.hash,
				chunkCount: chunks.length,
				chunksComplete: false,
				// W07: identity scheme of the chunks this parent owns; a same-hash
				// skip is only valid when this matches CHUNK_SCHEME_VERSION.
				chunkScheme: CHUNK_SCHEME_VERSION,
				updatedAt: new Date(),
				importId,
				...(approval
					? { quarantineId: approval.quarantineId, approving: true }
					: {}),
			}

			// C2: run the chunk upserts and flip the parent complete only when
			// every chunk write lands. writeErrors (not the applied count) is
			// the completeness signal: re-upserting identical chunk content
			// matches without modifying, so a fully successful repair can
			// legitimately apply 0 writes. Returns the applied write count —
			// each applied write re-embeds its text server-side (C-017).
			const persistChunksAndComplete = async (
				parentId: string,
			): Promise<number> => {
				const claimed = { _id: parentId, importId } as Record<string, unknown>
				const completed = completedImport(chunkOps.length, CHUNK_SCHEME_VERSION)
				if (chunkOps.length === 0) {
					await kb.updateOne(claimed, completed)
					return 0
				}
				// W07: clean-replace this parent's previously written chunks
				// before re-upserting. The repair path used to re-upsert without
				// deleting, so chunks left behind by an earlier partial write —
				// or written with the pre-ordinal identity — survived alongside
				// the new set. Deleting by docId first makes the parent's chunk
				// set exactly what this ingest computed.
				await kbChunks.deleteMany({ docId: parentId })
				const { applied, writeErrors } = await runUnorderedBulkWriteCounted(
					() => kbChunks.bulkWrite(chunkOps, { ordered: false }),
				)
				result.chunksCreated += applied
				if (writeErrors.length > 0) {
					result.errors.push(
						`${doc.title}: ${writeErrors.length} of ${chunkOps.length} chunk writes failed (${writeErrors[0]})`,
					)
					return applied
				}
				const parent = await kb.updateOne(claimed, completed)
				if (parent.matchedCount === 0) throw new KBImportSupersededError(title)
				return applied
			}

			// Determine whether we need a transaction (re-ingestion involves delete + insert)
			const needsTransaction = reIngestionOldId !== null || forceOldId !== null
			const oldIdToDelete = reIngestionOldId ?? forceOldId
			const oldDocIdToDelete = reIngestionOldDocId ?? forceOldDocId

			// An unfinished import may have lowered the stored count.
			const mayNeedSteps =
				chunkOps.length > LARGE_DOCUMENT_CHUNKS ||
				Number(stored?.chunkCount) > LARGE_DOCUMENT_CHUNKS ||
				stored?.importId !== undefined
			const guard = mayNeedSteps
				? guardTransactionSize
				: <A extends unknown[], T>(body: (...args: A) => Promise<T>) => body
			const stepwise = {
				kb,
				kbChunks,
				document: newKBDoc,
				chunkScheme: CHUNK_SCHEME_VERSION,
				stored,
				repair: repairExistingDocId !== null,
				beforeComplete: async (session: ClientSession) =>
					approval?.beforeComplete(session),
			}
			const canUseSteps = (err: unknown): boolean => {
				if (!mayNeedSteps || !needsSmallerTransactions(err)) return false
				log.warn(
					`${title}: too large for one transaction; importing ${chunkOps.length} chunks in steps`,
				)
				return true
			}

			if (!admission) {
				await approval?.beforeWrite()
				// C-017: chunks that actually landed this document (0 on skip,
				// dedup, or no-op repair re-upserts). Billed after the persist path
				// returns — past the transaction commit on the re-ingest path.
				let appliedChunks = 0
				if (repairExistingDocId) {
					// C2 repair: the parent already exists (incomplete) — do not
					// re-insert it (its hash owns the unique index); re-upsert the
					// chunks and flip complete when they all land.
					const claimed = await kb.updateOne(sameVersion(stored ?? {}), {
						$set: { chunksComplete: false, importId },
					})
					if (claimed.matchedCount === 0) {
						throw new KBImportSupersededError(title)
					}
					appliedChunks = await persistChunksAndComplete(repairExistingDocId)
				} else if (needsTransaction && oldIdToDelete && oldDocIdToDelete) {
					// Re-ingestion path: wrap delete-old + insert-new in withTransaction()
					// for atomicity.
					const { client } = params
					try {
						appliedChunks = await reIngestAtomically({
							client,
							kb,
							kbChunks,
							stored: stored ?? {},
							newKBDoc,
							chunkOps,
							guard,
						})
						result.chunksCreated += appliedChunks
					} catch (err) {
						if (!client || !canUseSteps(err)) throw err
						result.chunksCreated += await importInSteps({
							...stepwise,
							run: (fn) => runInTransaction(client, fn),
							owned: {},
							chunkOps,
							beforeClaim: async (session) => approval?.beforeWrite(session),
							onBatch: async () => {},
							// Billed here per batch, so that a stop bills what landed.
							onBatchCommitted: (units) => {
								if (params.embeddingMode === "automated") {
									recordEmbeddingSpend(db, prefix, agentId, "indexing", units)
								}
							},
						})
					}
				} else {
					// Fresh ingestion: no delete needed, no transaction required.
					// P1-2: a concurrent ingest of the same content can win the
					// uq_kb_scope_hash race between our dedup check and this insert
					// — that is a successful dedup, not an error.
					try {
						await kb.insertOne(newKBDoc)
					} catch (err) {
						if (isDuplicateKeyError(err)) {
							result.skipped++
							continue
						}
						throw err
					}
					appliedChunks = await persistChunksAndComplete(docId)
				}

				// C-017: every applied chunk write embeds its text server-side
				// (autoEmbed) in automated mode — one indexing unit per landed
				// chunk, billed after the persist path (and any transaction)
				// completed.
				if (params.embeddingMode === "automated" && appliedChunks > 0) {
					recordEmbeddingSpend(db, prefix, agentId, "indexing", appliedChunks)
				}
				result.documentsProcessed++
			} else {
				// §3 S2 admission branch: ONE fence per document; every
				// operation on the fence session (driver rule: an operation
				// without an explicit session is NOT in the transaction); raw
				// errors (§2.5); callback-local counts (the driver may
				// re-run the callback, and a failed attempt must not leave
				// counted work); the ledger AWAITED in the SAME document
				// transaction. reIngestAtomically is NOT called here — it manages its
				// own session/withTransaction, which
				// would nest transactions (C4).
				const owned = { agentId, scope: memoryScope, scopeRef }
				const ownedChunkOps = chunkOps.map(({ updateOne }) => ({
					updateOne: {
						...updateOne,
						filter: { ...updateOne.filter, ...owned },
					},
				}))
				// §2.3 in-fence identity+ownership revalidation — the pre-fence
				// lookup is only a plan. It must still be the version read then:
				// an import in steps keeps the parent's id under new text.
				const revalidate = async (
					session: ClientSession,
					planned: Record<string, unknown>,
					what: string,
				): Promise<void> => {
					const current = await kb.findOne(
						{ ...sameVersion(planned), ...owned },
						{ session },
					)
					if (!current) {
						throw new KBParentVanishedError(
							`${doc.title}: ${what} parent ${String(planned._id)} is missing, changed or no longer owned`,
						)
					}
				}
				const requireOwnedChildren = async (
					session: ClientSession,
					parentId: string,
				): Promise<void> => {
					const foreign = await kbChunks.findOne(
						{
							docId: parentId,
							$or: [
								{ agentId: { $ne: agentId } },
								{ scope: { $ne: memoryScope } },
								{ scopeRef: { $ne: scopeRef } },
							],
						},
						{ session, projection: { _id: 1 } },
					)
					if (foreign) {
						throw new KBForeignOwnerError(
							`${doc.title}: foreign child under ${parentId}`,
						)
					}
				}
				const checkPlan = async (session: ClientSession): Promise<void> => {
					await approval?.beforeWrite(session)
					if (repairExistingDocId && stored) {
						await revalidate(session, stored, "repair")
					}
					if (oldIdToDelete !== null && stored) {
						await revalidate(session, stored, "replacement")
						await requireOwnedChildren(session, oldIdToDelete)
					}
					await requireOwnedChildren(session, docId)
				}
				const recordSpend = async (
					session: ClientSession,
					units: number,
				): Promise<void> => {
					if (params.embeddingMode === "automated") {
						await recordEmbeddingSpendInSession({
							db,
							prefix,
							agentId,
							kind: "indexing",
							units,
							session,
						})
					}
				}
				const inFence = <T>(fn: (session: ClientSession) => Promise<T>) =>
					withFencedWrite({ db, prefix, token: admission, fn })
				let appliedChunks: number
				try {
					appliedChunks = await inFence(
						guard(async (session: ClientSession): Promise<number> => {
							await checkPlan(session)
							if (oldIdToDelete !== null) {
								await kbChunks.deleteMany(
									{ docId: oldIdToDelete, ...owned },
									{ session },
								)
								const removed = await kb.deleteOne(
									{ _id: oldDocIdToDelete, ...owned } as Record<
										string,
										unknown
									>,
									{ session },
								)
								if (removed.deletedCount !== 1) {
									throw new KBParentVanishedError(
										`${doc.title}: replacement parent disappeared`,
									)
								}
							}
							if (!repairExistingDocId) {
								// §2.5: a raw duplicate error aborts — a foreign
								// parent may hold uq_kb_scope_hash; this is NOT a
								// skip on this branch.
								await kb.insertOne(newKBDoc, { session })
							}
							// W07 clean-replace + RAW bulkWrite — no
							// runUnorderedBulkWriteCounted swallow inside the fn
							// (internal.ts catches MongoBulkWriteError; the driver
							// forbids silent handlers in withTransaction
							// callbacks). Clean owned chunks even for zero new
							// chunks, so fenced repair completion always describes
							// the exact chunk set.
							await kbChunks.deleteMany({ docId, ...owned }, { session })
							let applied = 0
							if (ownedChunkOps.length > 0) {
								const writeResult = await kbChunks.bulkWrite(ownedChunkOps, {
									ordered: false,
									session,
								})
								applied = writeResult.upsertedCount + writeResult.modifiedCount
							}
							const completed = await kb.updateOne(
								{ _id: docId, ...owned } as Record<string, unknown>,
								completedImport(chunkOps.length, CHUNK_SCHEME_VERSION),
								{ session },
							)
							if (completed.matchedCount !== 1) {
								throw new KBParentVanishedError(
									`${doc.title}: completion parent disappeared`,
								)
							}
							// Ledger AWAITED in the SAME document transaction
							// (no-op for applied <= 0, cost-ledger).
							await recordSpend(session, applied)
							return applied
						}),
					)
				} catch (err) {
					if (!canUseSteps(err)) throw err
					appliedChunks = await importInSteps({
						...stepwise,
						run: inFence,
						owned,
						chunkOps: ownedChunkOps,
						beforeClaim: async (session) => {
							await checkPlan(session)
							if (stored || force) return
							const appeared = await kb.findOne(
								{ "source.path": doc.source.path ?? doc.title, scopeRef },
								{ session, projection: { _id: 1 } },
							)
							if (appeared) throw new KBImportSupersededError(title)
						},
						onBatch: recordSpend,
						onBatchCommitted: () => {},
					})
				}
				// Acknowledged success — only now does the attempt claim work.
				result.chunksCreated += appliedChunks
				result.documentsProcessed++
			}
		} catch (err) {
			if (approval) throw err
			if (admission && isErasureGateConflictError(err)) {
				// C2 settled: an original-token gate conflict aborts the whole
				// attempt — no further documents, no cache fence, no
				// successful marker.
				throw err
			}
			const msg = err instanceof Error ? err.message : String(err)
			result.errors.push(`${doc.title}: ${msg}`)
			log.warn(`KB ingest failed for ${doc.title}: ${msg}`)
		}
	}

	progress?.({
		completed: documents.length,
		total: documents.length,
		label: "Done",
	})
	log.info(
		`KB ingest: processed=${result.documentsProcessed} chunks=${result.chunksCreated} skipped=${result.skipped} held=${result.held.length} errors=${result.errors.length}`,
	)
	if (result.documentsProcessed > 0) {
		if (admission) {
			// C3 settled: ONE separate post-primary cache fence under the
			// SAME original token; throwOnError inside the transaction (no
			// swallowed operation errors, driver rule); after the fence
			// settles, gate conflicts propagate (abort per C2) and any other
			// error is a best-effort warn — the documents are already
			// committed and cache invalidation stays best-effort.
			try {
				await withFencedWrite({
					db,
					prefix,
					token: admission,
					fn: async (session) => {
						await invalidateQueryCache({
							db,
							prefix,
							agentId,
							scope: memoryScope,
							scopeRef,
							session,
							throwOnError: true,
						})
					},
				})
			} catch (err) {
				if (isErasureGateConflictError(err)) {
					throw err
				}
				log.warn(`KB cache invalidation fence failed: ${String(err)}`)
			}
		} else {
			await invalidateQueryCache({
				db,
				prefix,
				agentId,
				scope: memoryScope,
				scopeRef,
			})
		}
	}
	return result
}

// ---------------------------------------------------------------------------
// Atomic re-ingestion helper (withTransaction)
// ---------------------------------------------------------------------------

/**
 * Atomically re-ingest a KB document: delete old chunks + doc, insert new doc + chunks.
 * Uses withTransaction() when client is provided; a deployment without
 * transactions fails with TransactionUnsupportedError.
 *
 * Metadata writes and the chunk bulkWrite share ONE transaction. They must not
 * be split across nested transactions: a session can have at most one open
 * transaction, so opening a second one inside the callback throws
 * MongoTransactionError('Transaction already in progress') on every re-ingest.
 * A document too large for one transaction goes to importInSteps instead.
 *
 * Returns the number of chunks created.
 */
async function reIngestAtomically(params: {
	client?: MongoClient
	kb: import("mongodb").Collection
	kbChunks: import("mongodb").Collection
	/** The version that was read, and is replaced only while it is stored. */
	stored: Record<string, unknown>
	newKBDoc: Record<string, unknown>
	chunkOps: ChunkUpsert[]
	/** Wraps the transaction body; see guardTransactionSize. */
	guard: <T>(
		body: (session: ClientSession) => Promise<T>,
	) => (session: ClientSession) => Promise<T>
}): Promise<number> {
	const { client, kb, kbChunks, stored, newKBDoc, chunkOps } = params
	const oldDocId = String(stored._id)
	const oldDocPk = stored._id

	// Metadata writes (delete old chunks, delete old doc, insert new doc).
	async function performMetadataWrites(session?: ClientSession): Promise<void> {
		if (session) {
			await kbChunks.deleteMany({ docId: oldDocId }, { session })
			const removed = await kb.deleteOne(sameVersion(stored), { session })
			if (removed.deletedCount === 0) {
				throw new KBImportSupersededError(String(newKBDoc.title))
			}
			await kb.insertOne(newKBDoc, { session })
		} else {
			await kbChunks.deleteMany({ docId: oldDocId })
			await kb.deleteOne({ _id: oldDocPk } as Record<string, unknown>)
			await kb.insertOne(newKBDoc)
		}
	}

	// Run a chunk batch, returning the number of chunks upserted/modified.
	async function runChunkBatch(
		batch: typeof chunkOps,
		session?: ClientSession,
	): Promise<number> {
		if (batch.length === 0) return 0
		const writeResult = session
			? await kbChunks.bulkWrite(batch, { ordered: false, session })
			: await kbChunks.bulkWrite(batch, { ordered: false })
		return writeResult.upsertedCount + writeResult.modifiedCount
	}

	// Try transactional path if client is available
	if (client) {
		try {
			return await runInTransaction(
				client,
				params.guard(async (session) => {
					await performMetadataWrites(session)
					const chunksCreated = await runChunkBatch(chunkOps, session)
					// C2 + W07: a commit implies every chunk persisted — flip the
					// parent complete (stamped with the chunk identity scheme)
					// inside the same transaction.
					await kb.updateOne(
						{ _id: newKBDoc._id } as Record<string, unknown>,
						completedImport(chunkOps.length, CHUNK_SCHEME_VERSION),
						{ session },
					)
					return chunksCreated
				}),
			)
		} catch (err) {
			throw typedTransactionError(err)
		}
	}

	// No client was supplied, so there is no transaction to run.
	await performMetadataWrites()
	const chunksCreated = await runChunkBatch(chunkOps)
	// C2: reaching here means every chunk write landed (runChunkBatch throws
	// on partial failure, leaving the parent incomplete for a repair retry).
	// W07: stamp the completing write with the chunk identity scheme.
	await kb.updateOne(
		{ _id: newKBDoc._id } as Record<string, unknown>,
		completedImport(chunkOps.length, CHUNK_SCHEME_VERSION),
	)
	return chunksCreated
}

async function runInTransaction<T>(
	client: MongoClient,
	fn: (session: ClientSession) => Promise<T>,
): Promise<T> {
	const session = client.startSession()
	try {
		return await session.withTransaction(
			() => fn(session),
			MAJORITY_TRANSACTION_OPTIONS,
		)
	} finally {
		await session.endSession()
	}
}

// ---------------------------------------------------------------------------
// File ingestion
// ---------------------------------------------------------------------------

const SUPPORTED_EXTENSIONS = new Set([".md", ".txt"])

async function walkDirForKB(
	dir: string,
	files: string[],
	recursive: boolean,
): Promise<void> {
	const entries = await fs.readdir(dir, { withFileTypes: true })
	for (const entry of entries) {
		const full = path.join(dir, entry.name)
		if (entry.isSymbolicLink()) {
			continue
		}
		if (entry.isDirectory() && recursive) {
			await walkDirForKB(full, files, recursive)
			continue
		}
		if (!entry.isFile()) {
			continue
		}
		const ext = path.extname(entry.name).toLowerCase()
		if (SUPPORTED_EXTENSIONS.has(ext)) {
			files.push(full)
		}
	}
}

export async function ingestFilesToKB(params: {
	db: Db
	prefix: string
	scope: KBScope
	paths: string[]
	recursive?: boolean
	tags?: string[]
	category?: string
	importedBy: "wizard" | "cli" | "api" | "agent"
	embeddingMode: MemoryMongoDBEmbeddingMode
	chunking?: { tokens: number; overlap: number }
	model?: string
	force?: boolean
	progress?: (update: {
		completed: number
		total: number
		label: string
	}) => void
	/** Admission token (plan e5ec10dc §3 S2): forwarded verbatim to
	 * ingestToKB by the {...params} spread below; present — the fenced,
	 * fail-closed write boundary, absent — byte-preserved paths. */
	admission?: AdmissionToken
}): Promise<KBIngestResult> {
	// §2.1: the guard fires before any filesystem work at this entry.
	assertKBAdmission(params.scope, params.admission)
	const { paths, recursive = true, tags, category, importedBy } = params

	// M2 review D2: a configured source that cannot be scanned or read is a
	// failed input, recorded in the import's errors beside the documents that
	// did succeed. Unsupported extensions, symlinks and unchanged content stay
	// intentional skips.
	const inputErrors: string[] = []

	// Collect all files
	const filePaths: string[] = []
	for (const inputPath of paths) {
		try {
			const stat = await fs.lstat(inputPath)
			if (stat.isSymbolicLink()) {
				continue
			}
			if (stat.isDirectory()) {
				await walkDirForKB(inputPath, filePaths, recursive)
			} else if (stat.isFile()) {
				const ext = path.extname(inputPath).toLowerCase()
				if (SUPPORTED_EXTENSIONS.has(ext)) {
					filePaths.push(inputPath)
				}
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err)
			log.warn(`KB file scan failed for ${inputPath}: ${msg}`)
			inputErrors.push(`${inputPath}: KB file scan failed: ${msg}`)
		}
	}

	// Build KBDocument objects from files
	const documents: KBDocument[] = []
	for (const filePath of filePaths) {
		try {
			const content = await fs.readFile(filePath, "utf-8")
			const ext = path.extname(filePath).toLowerCase()
			const mimeType = ext === ".md" ? "text/markdown" : "text/plain"
			documents.push({
				title: path.basename(filePath),
				content,
				source: {
					type: "file",
					path: filePath,
					mimeType,
					originalName: path.basename(filePath),
					importedBy,
				},
				tags,
				category,
				hash: hashText(content),
			})
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err)
			log.warn(`KB file read failed for ${filePath}: ${msg}`)
			inputErrors.push(`${filePath}: KB file read failed: ${msg}`)
		}
	}

	const imported = await ingestToKB({
		...params,
		documents,
	})
	return { ...imported, errors: [...inputErrors, ...imported.errors] }
}

// ---------------------------------------------------------------------------
// Management functions
// ---------------------------------------------------------------------------

export async function listKBDocuments(
	db: Db,
	prefix: string,
	opts: {
		scope: KBScope
		category?: string
		tags?: string[]
		source?: string
	},
): Promise<
	Array<{
		_id: string
		title: string
		source: Record<string, unknown>
		tags: string[]
		category?: string
		chunkCount: number
		updatedAt: Date
	}>
> {
	const kb = kbCollection(db, prefix)
	const { scopeRef } = resolveKBScope(opts.scope)
	const query: Record<string, unknown> = { scopeRef }
	if (opts.category) {
		query.category = opts.category
	}
	if (opts.tags?.length) {
		query.tags = { $all: opts.tags }
	}
	if (opts.source) {
		query["source.type"] = opts.source
	}

	const docs = await kb.find(query, { sort: { updatedAt: -1 } }).toArray()
	return docs.map((doc: Record<string, unknown>) => ({
		_id: String(doc._id),
		title: doc.title as string,
		source: doc.source as Record<string, unknown>,
		tags: (doc.tags as string[]) ?? [],
		category: doc.category as string | undefined,
		chunkCount: (doc.chunkCount as number) ?? 0,
		updatedAt: doc.updatedAt as Date,
	}))
}

/**
 * F11: Remove a KB document and its chunks, wrapped in a transaction when a
 * client is provided. Uses withTransaction for automatic retry of
 * TransientTransactionError; a deployment without transactions fails with
 * TransactionUnsupportedError.
 */
export async function removeKBDocument(
	db: Db,
	prefix: string,
	docId: string,
	scope: KBScope,
	client?: MongoClient,
): Promise<boolean> {
	const kb = kbCollection(db, prefix)
	const kbChunks = kbChunksCollection(db, prefix)
	const { agentId, scope: memoryScope, scopeRef } = resolveKBScope(scope)
	// scopeRef in every filter: a tenant can only delete its own KB documents.
	const docFilter = { _id: docId, scopeRef } as Record<string, unknown>
	const chunkFilter = { docId, scopeRef }

	// Transaction-wrapped removal (requires replica set)
	if (client) {
		try {
			const session = client.startSession()
			let deleted = false
			try {
				await session.withTransaction(async () => {
					// Delete the owned document first; if nothing matched the
					// tenant filter, leave chunks untouched (cross-tenant guard).
					const result = await kb.deleteOne(docFilter, { session })
					deleted = result.deletedCount > 0
					if (deleted) {
						await kbChunks.deleteMany(chunkFilter, { session })
					}
				}, MAJORITY_TRANSACTION_OPTIONS)
				if (deleted) {
					await invalidateQueryCache({
						db,
						prefix,
						agentId,
						scope: memoryScope,
						scopeRef,
					})
				}
				return deleted
			} finally {
				await session.endSession()
			}
		} catch (err) {
			throw typedTransactionError(err)
		}
	}

	// No client was supplied, so there is no transaction to run.
	const result = await kb.deleteOne(docFilter)
	if (result.deletedCount > 0) {
		await kbChunks.deleteMany(chunkFilter)
		await invalidateQueryCache({
			db,
			prefix,
			agentId,
			scope: memoryScope,
			scopeRef,
		})
		return true
	}
	return false
}

export async function getKBStats(
	db: Db,
	prefix: string,
	opts: { scope: KBScope },
): Promise<{
	documents: number
	chunks: number
	categories: string[]
	sources: Record<string, number>
}> {
	const kb = kbCollection(db, prefix)
	const kbChunks = kbChunksCollection(db, prefix)
	const { scopeRef } = resolveKBScope(opts.scope)

	const documents = await kb.countDocuments({ scopeRef })
	const chunks = await kbChunks.countDocuments({ scopeRef })

	// Get distinct categories
	const categories = (await kb.distinct("category", { scopeRef })).filter(
		(c): c is string => typeof c === "string",
	)

	// Get source type counts
	const sourcePipeline = [
		{ $match: { scopeRef } },
		{ $group: { _id: "$source.type", count: { $sum: 1 } } },
	]
	const sourceResults = await kb.aggregate(sourcePipeline).toArray()
	const sources: Record<string, number> = {}
	for (const s of sourceResults) {
		sources[String(s._id)] = s.count as number
	}

	return { documents, chunks, categories, sources }
}
