// Held writes other than facts (#79): how a reviewer reads one, and how an
// approval stores it. A row without a `kind` holds a fact.
import type { ClientSession, Db, Document } from "mongodb"
import type { MemoryMongoDBEmbeddingMode, MemoryScope } from "@memongo/lib"
import {
	documentReviewFields,
	type DocumentCandidate,
} from "./mongodb-held-documents.js"
import { ingestToKB } from "./mongodb-kb.js"
import { kbCollection, proceduresCollection } from "./mongodb-schema.js"
import type { AdmissionToken } from "./mongodb-write-fence.js"
import {
	procedureReviewText,
	procedureRevisionFromDoc,
	writeProcedure,
	type ProcedureEntry,
} from "./mongodb-procedures.js"

export type HeldKind = "procedure" | "kb-document"

export function isHeldKind(kind: unknown): kind is HeldKind {
	return kind === "procedure" || kind === "kb-document"
}

/** A row as a reviewer reads it. */
export function heldReviewRow(row: Document): Document {
	if (row.kind === "kb-document") return documentReviewFields(row)
	const candidate = row.procedureCandidate as ProcedureEntry
	return { ...row, content: procedureReviewText(candidate) }
}

/** What the audit record of a review names. */
export function heldPlanOf(row: Document) {
	return {
		match: {
			type: String(row.kind),
			key: String(row.procedureCandidate?.procedureId ?? row.kbCandidate?.path),
		},
		restored: true,
	}
}

/** The stored version is not the one that was current when the write was held. */
class StaleApprovalError extends Error {
	constructor() {
		super("the stored version changed after this write was held")
		this.name = "StaleApprovalError"
	}
}

export function isStaleApproval(err: unknown): boolean {
	return (
		err instanceof Error &&
		[
			"StaleApprovalError",
			"MemoryLifecycleConflictError",
			"ProcedureRevisionConflictError",
		].includes(err.name)
	)
}

type Approval = {
	db: Db
	prefix: string
	row: Document
	embeddingMode: MemoryMongoDBEmbeddingMode
}

const partitionOf = (row: Document) => ({
	agentId: String(row.agentId),
	scope: row.scope as MemoryScope,
	scopeRef: String(row.scopeRef),
})

/** Stores an approved procedure, unless an earlier attempt did so already. */
export async function approveProcedure(
	params: Approval & { session?: ClientSession },
): Promise<{ upserted: boolean; id: string }> {
	const { db, prefix, row, session, embeddingMode } = params
	const candidate = row.procedureCandidate as ProcedureEntry
	const { procedureId } = candidate
	const partition = partitionOf(row)
	const current = await proceduresCollection(db, prefix).findOne(
		{ ...partition, procedureId },
		{
			projection: {
				revision: 1,
				searchText: 1,
				"provenance.quarantineId": 1,
			},
			...(session ? { session } : {}),
		},
	)
	// A caller can write any provenance, so the id alone proves nothing.
	if (
		current?.provenance?.quarantineId === row.quarantineId &&
		current?.searchText === row.searchText
	)
		return { upserted: false, id: procedureId }
	const revision = current ? procedureRevisionFromDoc(current) : 0
	if (revision !== row.heldRevision) throw new StaleApprovalError()
	const { upserted } = await writeProcedure({
		db,
		prefix,
		entry: {
			...candidate,
			...partition,
			...(Array.isArray(row.sourceEventIds)
				? { sourceEventIds: row.sourceEventIds as string[] }
				: {}),
			provenance: {
				...candidate.provenance,
				quarantineId: row.quarantineId,
				originalClassification: row.classification,
				matchedPatterns: row.matchedPatterns,
				promotedByReview: true,
			},
		},
		embeddingMode,
		...(session ? { session, transactionalSideEffects: "inline" } : {}),
		...(revision > 0 ? { expectedRevision: revision } : {}),
		injectionClassification: "skip",
	})
	return { upserted, id: procedureId }
}

/** Stores an approved document, unless an earlier attempt did so already. */
export async function approveDocument(
	params: Approval & {
		chunking?: { tokens: number; overlap: number }
		admission?: AdmissionToken
		/** Throws when the claim on the row is gone. */
		requireClaim: (session?: ClientSession) => Promise<void>
	},
): Promise<{ upserted: boolean; id: string }> {
	const { db, prefix, row, embeddingMode, chunking, admission } = params
	const { path, force, content, ...document } =
		row.kbCandidate as DocumentCandidate
	const quarantineId = String(row.quarantineId)
	const partition = partitionOf(row)
	const documents = kbCollection(db, prefix)
	const idOf = async (filter: Document) => {
		const doc = await documents.findOne(filter, { projection: { _id: 1 } })
		return doc ? String(doc._id) : null
	}
	const applied = await idOf({ ...partition, quarantineId })
	if (applied) return { upserted: false, id: applied }
	if (content === undefined)
		throw new Error(
			`quarantine entry ${quarantineId} has no content to promote`,
		)
	const result = await ingestToKB({
		db,
		prefix,
		scope: partition,
		documents: [{ ...document, content }],
		embeddingMode,
		...(chunking ? { chunking } : {}),
		...(force ? { force } : {}),
		...(admission ? { admission } : {}),
		approval: {
			quarantineId,
			beforeWrite: async (session) => {
				await params.requireClaim(session)
				const current = await documents.findOne(
					{ "source.path": path, scopeRef: partition.scopeRef },
					{ projection: { hash: 1 }, ...(session ? { session } : {}) },
				)
				if ((current?.hash ?? null) !== row.heldHash)
					throw new StaleApprovalError()
			},
		},
	})
	if (result.errors.length > 0) throw new Error(result.errors.join("; "))
	// Another path may hold the same text already; then that is the document.
	const id = await idOf({ hash: document.hash, scopeRef: partition.scopeRef })
	if (!id) throw new Error(`approved document ${path} was not stored`)
	return { upserted: result.documentsProcessed > 0, id }
}
