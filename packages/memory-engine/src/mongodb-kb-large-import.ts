// Imports a document that is too large for one MongoDB transaction (#71).
import type { ClientSession, Collection, Document } from "mongodb"
import { createSubsystemLogger } from "@memongo/lib"
import { CHUNK_SCHEME_VERSION } from "./internal.js"

const log = createSubsystemLogger("memory:mongodb:kb")

export const LARGE_DOCUMENT_CHUNKS = 500

const BATCH_SIZE = 500

export type ChunkUpsert = {
	updateOne: {
		filter: Document
		update: { $set: Document }
		upsert: boolean
	}
}

export class KBImportSupersededError extends Error {
	constructor() {
		super("the document changed since this import started; import it again")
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

export function completedImport(chunkCount: number) {
	return {
		$set: {
			chunksComplete: true,
			chunkScheme: CHUNK_SCHEME_VERSION,
			chunkCount,
		},
		$unset: { importId: "", importStep: "", approving: "" },
	}
}

/** Without the owner in its filter, an upsert could take another owner's chunk. */
export function ownedChunks(ops: ChunkUpsert[], owned: Document) {
	return ops.map(({ updateOne }) => ({
		updateOne: {
			...updateOne,
			filter: { ...updateOne.filter, ...owned },
		},
	}))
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
	owned?: Document
	/** The new version, with its `importId`; `_id` is used when none is stored. */
	document: Document
	chunkOps: ChunkUpsert[]
	/** What the import found stored, and whether only its chunks are missing. */
	stored: Document | null
	repair: boolean
	beforeClaim?: (session: ClientSession) => Promise<void>
	/** Runs in the transaction of every step after the claim. */
	inEveryStep?: (session: ClientSession) => Promise<void>
	/** Runs in the transaction of each chunk batch, so it may run again. */
	onBatch?: (session: ClientSession, chunks: number) => Promise<void>
	onBatchCommitted?: (chunks: number) => void
}): Promise<number> {
	const { run, kb, kbChunks, owned = {}, document, chunkOps, stored } = params
	log.warn(
		`${document.title}: too large for one transaction; importing ${chunkOps.length} chunks in steps`,
	)
	const { _id: newId, ...content } = document
	const importId = String(document.importId)
	const docId = String(stored?._id ?? newId)
	const parent = { _id: stored?._id ?? newId, ...owned }
	// A write and not a read: a read takes no lock, so a transaction that deletes
	// the document could commit beside this step and miss the step's chunks.
	const requireClaim = async (session: ClientSession) => {
		const claimed = await kb.updateOne(
			{ ...parent, importId, chunksComplete: false },
			{ $inc: { importStep: 1 } },
			{ session },
		)
		if (claimed.matchedCount !== 1) throw new KBImportSupersededError()
		await params.inEveryStep?.(session)
	}

	await run(async (session) => {
		await params.beforeClaim?.(session)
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
		if (claimed.matchedCount !== 1) throw new KBImportSupersededError()
	})

	for (let start = 0; start < chunkOps.length; start += BATCH_SIZE) {
		const batch = ownedChunks(
			chunkOps.slice(start, start + BATCH_SIZE),
			owned,
		).map(({ updateOne }) => ({
			updateOne: {
				...updateOne,
				update: { $set: { ...updateOne.update.$set, docId, importId } },
			},
		}))
		await run(async (session) => {
			await requireClaim(session)
			await kbChunks.bulkWrite(batch, { ordered: false, session })
			await params.onBatch?.(session, batch.length)
		})
		params.onBatchCommitted?.(batch.length)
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
		const mine = await kbChunks.countDocuments({ docId, importId }, { session })
		const all = await kbChunks.countDocuments({ docId }, { session })
		if (mine !== chunkOps.length || all !== mine)
			throw new KBImportSupersededError()
		await kb.updateOne(parent, completedImport(chunkOps.length), { session })
	})
	return chunkOps.length
}
