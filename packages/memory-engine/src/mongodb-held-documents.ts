// A knowledge base document that waits for review (#79).
import type { ClientSession, Db, Document } from "mongodb"
import type { KBDocument } from "./mongodb-kb.js"
import { kbCollection, memoryQuarantineCollection } from "./mongodb-schema.js"
import {
	holdForReview,
	otherFields,
	type ScreenMatch,
} from "./mongodb-write-screen.js"

const PREVIEW_CHARS = 2_000

export type HeldDocument = {
	title: string
	quarantineId: string
	matchedPatterns: string[]
	/** A reviewer rejected this exact text before; there is no new row. */
	rejected?: true
}

/** The stored row's copy of the document. */
export type DocumentCandidate = Omit<KBDocument, "content"> & {
	/** What the document is found by: its source path, or else its title. */
	path: string
	force?: true
	/** Dropped once a reviewer has decided. */
	content?: string
}

function reviewText(candidate: DocumentCandidate, text: string): string {
	const { title, source, tags, category } = candidate
	return [title, ...otherFields({ source, tags, category }), text].join("\n\n")
}

/** What a listing shows: the start of the text, or all of it when loaded. */
export function documentReviewFields(row: Document): Document {
	const { preview = "", kbCandidate, ...rest } = row
	const { content, ...candidate } = kbCandidate as DocumentCandidate
	return {
		...rest,
		kbCandidate: candidate,
		content: reviewText(candidate, content ?? preview),
		...(content === undefined && row.contentLength > preview.length
			? { truncated: true }
			: {}),
	}
}

/** Fields of a held document that go once a reviewer has decided. */
export const DECIDED_DOCUMENT_UNSET = {
	"kbCandidate.content": "",
	preview: "",
} as const

export async function holdDocument(params: {
	db: Db
	prefix: string
	session?: ClientSession
	agentId: string
	scope: string
	scopeRef: string
	doc: KBDocument
	force?: boolean
	match: ScreenMatch
}): Promise<HeldDocument> {
	const { db, prefix, agentId, scope, scopeRef, doc, match, session } = params
	const options = session ? { session } : {}
	const path = doc.source.path ?? doc.title
	const outcome = { title: doc.title, matchedPatterns: match.matchedPatterns }
	const rejected = await memoryQuarantineCollection(db, prefix).findOne(
		{
			agentId,
			status: "rejected",
			scope,
			scopeRef,
			"kbCandidate.path": path,
			"kbCandidate.hash": doc.hash,
		},
		{ projection: { quarantineId: 1 }, ...options },
	)
	if (rejected)
		return {
			...outcome,
			quarantineId: String(rejected.quarantineId),
			rejected: true,
		}
	const current = await kbCollection(db, prefix).findOne(
		{ "source.path": path, scopeRef },
		{ projection: { hash: 1 }, ...options },
	)
	const { title, content, source, tags, category, hash } = doc
	const candidate: DocumentCandidate = {
		title,
		path,
		source,
		hash,
		...(tags ? { tags } : {}),
		...(category ? { category } : {}),
		...(params.force ? { force: true } : {}),
	}
	const quarantineId = await holdForReview({
		db,
		prefix,
		...options,
		agentId,
		scope,
		scopeRef,
		match,
		same: { kind: "kb-document", "kbCandidate.path": path },
		payload: {
			kind: "kb-document",
			// A server that does not know this kind would store `content` as a
			// fact, and refuses a row without any.
			content: "",
			// The text is here once: two copies could pass the 16 MB limit.
			kbCandidate: { ...candidate, content },
			preview: content.slice(0, PREVIEW_CHARS),
			contentLength: content.length,
			heldHash: current?.hash ?? null,
		},
		shown: reviewText(candidate, content),
	})
	return { ...outcome, quarantineId }
}
