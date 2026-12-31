// The stateful fake runs one transaction at a time, so only a real MongoDB can
// show what a step of an import does to a transaction that overlaps it.
import { randomUUID } from "node:crypto"
import { type Db, type Document, MongoClient } from "mongodb"
import { afterAll, beforeAll, expect, it } from "vitest"
import { importInSteps } from "./mongodb-kb-large-import.js"
import { kbChunksCollection, kbCollection } from "./mongodb-schema.js"
import { runInTransaction } from "./mongodb-transactions.js"
import { resolvePreviewMongoTestUri } from "./test-helpers/preview-env.js"

const PREFIX = "large_"
const client = new MongoClient(
	resolvePreviewMongoTestUri(
		"mongodb://127.0.0.1:27019/?directConnection=true",
	),
)
let db: Db

beforeAll(async () => {
	await client.connect()
	db = client.db(`memongo_kb_large_${randomUUID().slice(0, 8)}`)
	await db.createCollection(`${PREFIX}knowledge_base`)
	await db.createCollection(`${PREFIX}kb_chunks`)
})

afterAll(async () => {
	await db?.dropDatabase()
	await client.close()
})

it("a document cannot be deleted while a step of its import is open", async () => {
	const kb = kbCollection(db, PREFIX)
	const kbChunks = kbChunksCollection(db, PREFIX)
	const deleted: unknown[] = []
	await importInSteps({
		run: (fn) => runInTransaction(client, fn),
		kb,
		kbChunks,
		owned: {},
		document: {
			_id: "book" as unknown,
			title: "book.md",
			hash: "h",
			chunksComplete: false,
			importId: "mine",
		} as Document,
		chunkOps: [
			{
				updateOne: {
					filter: { ordinal: 0 },
					update: { $set: { text: "line" } },
					upsert: true,
				},
			},
		],
		stored: null,
		repair: false,
		onBatch: async () => {
			const session = client.startSession()
			session.startTransaction()
			deleted.push(
				await kb
					.deleteOne({ hash: "h" }, { session })
					.catch((err: { code?: number }) => err.code),
			)
			await session.abortTransaction()
			await session.endSession()
		},
	})
	expect(deleted).toEqual([112])
	const [parent] = await kb.find({}).toArray()
	expect(parent).toEqual({
		_id: "book",
		title: "book.md",
		hash: "h",
		chunksComplete: true,
		chunkCount: 1,
		chunkScheme: 2,
	})
})
