import { randomUUID } from "node:crypto"
import { type Db, type Document, MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	ensureCollections,
	ensureSchemaValidation,
	ensureStandardIndexes,
} from "./mongodb-schema.js"
import { resolvePreviewMongoTestUri } from "./test-helpers/preview-env.js"

const TEST_URI = resolvePreviewMongoTestUri(
	"mongodb://127.0.0.1:27019/?directConnection=true",
)
const DB_ROOT = `${process.env.MEMONGO_TEST_DB_PREFIX ?? "memongo"}_startup_${randomUUID().slice(0, 8)}`
const PREFIX = "startup_"
const QUARANTINE = `${PREFIX}memory_quarantine`
const TTL_INDEX = "idx_memory_quarantine_ttl_pending"
const PENDING_STATES = { status: { $in: ["pending-review", "promoting"] } }
const DAY = 24 * 60 * 60

const databases: string[] = []
const clients: MongoClient[] = []

async function connect(database: string, changes: string[] = []): Promise<Db> {
	const client = new MongoClient(TEST_URI, { monitorCommands: true })
	clients.push(client)
	const createIndexes = new Map<number, string>()
	client.on("commandStarted", (event) => {
		const { commandName, command, requestId } = event
		if (commandName === "createIndexes") {
			createIndexes.set(requestId, String(command.createIndexes))
		} else if (commandName === "dropIndexes" || commandName === "collMod") {
			changes.push(`${commandName} ${command[commandName]}`)
		}
	})
	client.on("commandSucceeded", ({ requestId, reply }) => {
		const collection = createIndexes.get(requestId)
		const built = reply.numIndexesAfter > reply.numIndexesBefore
		if (collection && built) changes.push(`build ${collection}`)
	})
	await client.connect()
	return client.db(database)
}

async function freshDatabase(label: string): Promise<string> {
	const database = `${DB_ROOT}_${label}`
	databases.push(database)
	await ensureCollections(await connect(database), PREFIX)
	return database
}

async function quarantineTtlIndexes(db: Db) {
	const indexes = await db.collection(QUARANTINE).listIndexes().toArray()
	return indexes.filter((index) => index.expireAfterSeconds !== undefined)
}

// Enough rows that an index build is still running when the other starts arrive.
async function seedQuarantine(db: Db): Promise<void> {
	for (let batch = 0; batch < 10; batch++) {
		await db.collection(QUARANTINE).insertMany(
			Array.from({ length: 5000 }, (_, i) => ({
				quarantineId: `q-${batch}-${i}`,
				agentId: "agent",
				status: "pending-review",
				createdAt: new Date(),
				pad: "x".repeat(2000),
			})),
			{ bypassDocumentValidation: true },
		)
	}
}

async function startConcurrently(database: string, changes: string[] = []) {
	const connections = await Promise.all(
		Array.from({ length: 6 }, () => connect(database, changes)),
	)
	const results = await Promise.allSettled(
		connections.map(async (db) => {
			await ensureSchemaValidation(db, PREFIX)
			await ensureStandardIndexes(db, PREFIX)
		}),
	)
	return results.flatMap((result) =>
		result.status === "rejected" ? [String(result.reason)] : [],
	)
}

async function seedOldQuarantineTtl(
	db: Db,
	options: { partialFilterExpression: Document; expireAfterSeconds: number },
): Promise<void> {
	await db.collection(QUARANTINE).dropIndex(TTL_INDEX)
	await db
		.collection(QUARANTINE)
		.createIndex({ createdAt: 1 }, { name: TTL_INDEX, ...options })
}

async function expectCurrentAfterMigration(database: string): Promise<void> {
	const changes: string[] = []
	const db = await connect(database, changes)
	await ensureSchemaValidation(db, PREFIX)
	await ensureStandardIndexes(db, PREFIX)

	expect(changes).toEqual([])
	const [ttl, ...others] = await quarantineTtlIndexes(db)
	expect(others).toEqual([])
	expect(ttl).toMatchObject({
		key: { createdAt: 1 },
		expireAfterSeconds: 30 * DAY,
		partialFilterExpression: PENDING_STATES,
	})
}

describe("standard index startup (live MongoDB)", () => {
	beforeAll(async () => {
		await connect("admin")
	})

	afterAll(async () => {
		for (const database of databases) {
			await clients[0]?.db(database).dropDatabase()
		}
		await Promise.all(clients.map((client) => client.close()))
	})

	it("drops, builds and modifies nothing on a current database", async () => {
		const database = await freshDatabase("current")
		await ensureStandardIndexes(await connect(database), PREFIX)

		const changes: string[] = []
		const db = await connect(database, changes)
		await ensureSchemaValidation(db, PREFIX)
		await ensureStandardIndexes(db, PREFIX)

		expect(changes).toEqual([])
	})

	it("lets every concurrent start on a current database succeed", async () => {
		const database = await freshDatabase("concurrent")
		const db = await connect(database)
		await ensureStandardIndexes(db, PREFIX)
		await seedQuarantine(db)

		const changes: string[] = []
		expect(await startConcurrently(database, changes)).toEqual([])
		expect(changes).toEqual([])
	})

	it("migrates an old quarantine filter under concurrent starts", async () => {
		const database = await freshDatabase("filter")
		const db = await connect(database)
		await ensureStandardIndexes(db, PREFIX)
		await seedOldQuarantineTtl(db, {
			partialFilterExpression: { status: "pending-review" },
			expireAfterSeconds: 30 * DAY,
		})
		await seedQuarantine(db)

		expect(await startConcurrently(database)).toEqual([])
		await expectCurrentAfterMigration(database)
	})

	it("moves an old quarantine TTL value without a rebuild", async () => {
		const database = await freshDatabase("ttl")
		const db = await connect(database)
		await ensureStandardIndexes(db, PREFIX)
		await seedOldQuarantineTtl(db, {
			partialFilterExpression: PENDING_STATES,
			expireAfterSeconds: 7 * DAY,
		})

		const changes: string[] = []
		expect(await startConcurrently(database, changes)).toEqual([])
		expect(new Set(changes)).toEqual(new Set([`collMod ${QUARANTINE}`]))
		await expectCurrentAfterMigration(database)
	})

	it("drops a retired index under concurrent starts", async () => {
		const database = await freshDatabase("retired")
		const db = await connect(database)
		await ensureStandardIndexes(db, PREFIX)
		const chunks = db.collection(`${PREFIX}chunks`)
		await chunks.createIndex({ path: 1 }, { name: "idx_chunks_path" })

		expect(await startConcurrently(database)).toEqual([])
		const names = await chunks.listIndexes().map((index) => index.name)
		expect(await names.toArray()).not.toContain("idx_chunks_path")
	})

	it("restores a validator that no longer matches", async () => {
		const database = await freshDatabase("validator")
		const db = await connect(database)
		await db.command({ collMod: `${PREFIX}events`, validator: {} })

		const changes: string[] = []
		await ensureSchemaValidation(await connect(database, changes), PREFIX)

		expect(changes).toEqual([`collMod ${PREFIX}events`])
	})
})
