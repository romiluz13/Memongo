// A document as a finished import leaves it, for what no import can write: a
// scope that is not the importing agent's, or another agent's document.
// stored-document.test.ts holds these rows to a real import.
import { randomUUID } from "node:crypto"
import type { MemoryScope } from "@memongo/lib"
import type { Db } from "mongodb"
import { CHUNK_SCHEME_VERSION, chunkMarkdown } from "../internal.js"
import type { KBDocument } from "../mongodb-kb.js"
import { kbChunksCollection, kbCollection } from "../mongodb-schema.js"
import { INDEX_AUTOEMBED_MODEL } from "../mongodb-schema-search-definitions.js"

export async function storeDocumentRows(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	document: KBDocument
	chunking?: { tokens: number; overlap: number }
}): Promise<string> {
	const { db, prefix, agentId, scope, scopeRef, document } = params
	const owner = { agentId, scope, scopeRef }
	const { title, content, source, tags, category, hash } = document
	const chunks = chunkMarkdown(
		content,
		params.chunking ?? { tokens: 600, overlap: 100 },
	)
	const docId = randomUUID()
	const now = new Date()
	await kbCollection(db, prefix).insertOne({
		_id: docId as never,
		...owner,
		title,
		content,
		source: { ...source, importedAt: now },
		tags: tags ?? [],
		...(category ? { category } : {}),
		hash,
		chunkCount: chunks.length,
		chunksComplete: true,
		chunkScheme: CHUNK_SCHEME_VERSION,
		updatedAt: now,
	})
	// In automated embedding mode the server embeds these.
	await kbChunksCollection(db, prefix).insertMany(
		chunks.map((chunk) => ({
			docId,
			...owner,
			path: source.path ?? title,
			source: "kb",
			startLine: chunk.startLine,
			endLine: chunk.endLine,
			ordinal: chunk.ordinal,
			hash: chunk.hash,
			model: INDEX_AUTOEMBED_MODEL,
			text: chunk.text,
			updatedAt: now,
		})),
	)
	return docId
}
