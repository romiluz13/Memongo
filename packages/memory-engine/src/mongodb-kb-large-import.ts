// Imports a document that is too large for one MongoDB transaction (#71).
import type { ClientSession, Collection, Document } from "mongodb"

/** Above this many chunks, a document may be imported in steps. */
export const LARGE_DOCUMENT_CHUNKS = 500

const BATCH_SIZE = 500

export type ChunkUpsert = {
	updateOne: {
		filter: Document
		update: { $set: Document }
		upsert: boolean
	}
}

/** Another import changed the document after this one had planned its writes. */
export class KBImportSupersededError extends Error {
	constructor(title: string) {
		super(`${title}: another import changed the document; import it again`)
		this.name = "KBImportSupersededError"
	}
}

/** Matches the stored document only while it is the version that was read. */
export function sameVersion(stored: Document): Document {
	return {
		_id: stored._id,
		hash: stored.hash,
		importId: stored.importId ?? { $exists: false },
	}
}

/** The write that ends an import, whichever path made it. */
export function completedImport(chunkCount: number, chunkScheme: number) {
	return {
		$set: { chunksComplete: true, chunkScheme, chunkCount },
		$unset: { importId: "", approving: "" },
	}
}

/**
 * Stores a document in several transactions. The document is claimed first: it
 * keeps its `_id`, reads as incomplete and carries `importId`. A stop at any
 * point leaves it so, and the next import of the document starts over. Each
 * later step ends with an error when another import has claimed it since.
 */
export async function importInSteps(params: {
	/** Runs one transaction; a fenced import runs each inside its fence. */
	run: <T>(fn: (session: ClientSession) => Promise<T>) => Promise<T>
	kb: Collection
	kbChunks: Collection
	/** Owner fields that every filter must match; empty for a plain import. */
	owned: Document
	/** The new version, with its `importId`; `_id` is used when none is stored. */
	document: Document
	chunkOps: ChunkUpsert[]
	chunkScheme: number
	/** What the import found stored, and whether only its chunks are missing. */
	stored: Document | null
	repair: boolean
	beforeClaim: (session: ClientSession) => Promise<void>
	beforeComplete: (session: ClientSession) => Promise<void>
	/** Runs in the transaction of each chunk batch. */
	onBatch: (session: ClientSession, chunks: number) => Promise<void>
	/** Runs once each chunk batch is committed. */
	onBatchCommitted: (chunks: number) => void
}): Promise<number> {
	const { run, kb, kbChunks, owned, document, chunkOps, stored } = params
	const { _id: newId, ...content } = document
	const importId = String(document.importId)
	const docId = String(stored?._id ?? newId)
	const parent = { _id: stored?._id ?? newId, ...owned }
	const superseded = () => new KBImportSupersededError(String(document.title))
	const requireClaim = async (session: ClientSession) => {
		const claimed = await kb.findOne(
			{ ...parent, importId, chunksComplete: false },
			{ session, projection: { _id: 1 } },
		)
		if (!claimed) throw superseded()
	}

	await run(async (session) => {
		await params.beforeClaim(session)
		if (!stored) {
			await kb.insertOne(document, { session })
			return
		}
		const version = { ...sameVersion(stored), ...owned }
		const claimed = params.repair
			? await kb.updateOne(
					version,
					{ $set: { chunksComplete: false, importId } },
					{ session },
				)
			: await kb.replaceOne(version, content, { session })
		if (claimed.matchedCount !== 1) throw superseded()
	})

	for (let start = 0; start < chunkOps.length; start += BATCH_SIZE) {
		const batch = chunkOps
			.slice(start, start + BATCH_SIZE)
			.map(({ updateOne }) => ({
				updateOne: {
					...updateOne,
					update: { $set: { ...updateOne.update.$set, docId, importId } },
				},
			}))
		await run(async (session) => {
			await requireClaim(session)
			await kbChunks.bulkWrite(batch, { ordered: false, session })
			await params.onBatch(session, batch.length)
		})
		params.onBatchCommitted(batch.length)
	}

	// After the upserts, so that a stop leaves old text beside new, not a gap.
	const leftover = { docId, ...owned, importId: { $ne: importId } }
	let deleted: number
	do {
		deleted = await run(async (session) => {
			await requireClaim(session)
			const rows = await kbChunks
				.find(leftover, { session, projection: { _id: 1 } })
				.limit(BATCH_SIZE)
				.toArray()
			if (rows.length > 0) {
				await kbChunks.deleteMany(
					{ _id: { $in: rows.map((row) => row._id) } },
					{ session },
				)
			}
			return rows.length
		})
	} while (deleted === BATCH_SIZE)

	await run(async (session) => {
		await requireClaim(session)
		await params.beforeComplete(session)
		const mine = await kbChunks.countDocuments({ docId, importId }, { session })
		const all = await kbChunks.countDocuments({ docId }, { session })
		if (mine !== chunkOps.length || all !== mine) throw superseded()
		await kb.updateOne(
			parent,
			completedImport(chunkOps.length, params.chunkScheme),
			{ session },
		)
	})
	return chunkOps.length
}
