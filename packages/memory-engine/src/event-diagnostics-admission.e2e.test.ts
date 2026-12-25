import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { Collection, MongoClient, MongoServerError } from "mongodb"
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest"
import { deleteAllForAgent } from "./mongodb-erasure.js"
import { MongoDBManagerWriteOps } from "./mongodb-manager-write.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { ensureCollections } from "./mongodb-schema.js"
import { readErasureGate } from "./mongodb-write-fence.js"
const uri = process.env.MEMONGO_TEST_MONGODB_URI
if (
	!uri ||
	new URL(uri).hostname !== "127.0.0.1" ||
	new URL(uri).port !== "27218"
)
	throw new Error("E125 owned local MongoDB only")
const client = new MongoClient(uri),
	other = new MongoClient(uri),
	name = `memongo_e125_diagnostics_${randomUUID().replaceAll("-", "")}`,
	db = client.db(name),
	otherDb = other.db(name),
	prefix = "test_"
function evidence(label: string, data: unknown) {
	if (process.env.E22_FETCH_EVIDENCE_DIR)
		writeFileSync(
			`${process.env.E22_FETCH_EVIDENCE_DIR}/event-diag-${label}.json`,
			JSON.stringify(data),
		)
}
function entry() {
	const agentId = `agent-${randomUUID()}`,
		host = {
			db,
			prefix,
			client,
			agentId,
			closed: false,
			config: {
				mongodb: {
					embeddingMode: "manual",
					episodes: { enabled: false, minEventsForEpisode: 6 },
				},
			},
			workspaceDir: "/tmp/memongo-e125-no-files",
			writeQueue: Promise.resolve(),
			writeQueueDepth: 0,
			chunkCount: 0,
			dirty: true,
			memoryJobWorkerStopped: true,
			memoryJobOperationContexts: new Map(),
			shouldRunPostWriteDerivedWork: () => false,
			schedulePostWriteDerivations: async () => {},
			scheduleQueryCacheInvalidation: () => {},
			startMemoryJobWorker: () => {},
			wakeMemoryJobWorker: () => {},
		}
	return {
		agentId,
		ops: new MongoDBManagerWriteOps(host as unknown as MongoDBManagerHost),
	}
}
async function write(e: ReturnType<typeof entry>, batch: boolean) {
	const input = {
		role: "user" as const,
		body: "Original durable event",
		scope: "agent" as const,
	}
	if (batch) {
		const receipts = await e.ops.writeConversationEventsBatch([
			input,
			{ ...input, body: "Second durable event" },
		])
		expect(receipts).toHaveLength(2)
		for (const receipt of receipts) expect(receipt.ok).toBe(true)
		return receipts
	}
	const receipt = await e.ops.writeConversationEvent(input)
	expect(receipt.eventId).toBeTypeOf("string")
	return receipt
}
async function rows(agentId: string) {
	return {
		coverage: await db
			.collection(`${prefix}lane_coverage`)
			.find({ agentId })
			.toArray(),
		ingest: await db
			.collection(`${prefix}ingest_runs`)
			.find({ agentId })
			.toArray(),
	}
}
async function erase(agentId: string) {
	expect(
		(await deleteAllForAgent({ db: otherDb, prefix, agentId })).status,
	).toBe("complete")
	return readErasureGate({ db: otherDb, prefix, agentId })
}
function eraseBeforeBatchIngestRun(agentId: string) {
	let done = false,
		explicit = 0
	let erasedGate: Awaited<ReturnType<typeof erase>>
	const start = client.startSession.bind(client)
	vi.spyOn(client, "startSession").mockImplementation((...args) => {
		const session = start(...args)
		if (session.explicit && ++explicit === 2) {
			const txn = session.withTransaction.bind(session)
			session.withTransaction = ((
				fn: Parameters<typeof txn>[0],
				options?: Parameters<typeof txn>[1],
			) =>
				txn(async (s) => {
					if (!done) {
						done = true
						erasedGate = await erase(agentId)
					}
					return fn(s)
				}, options)) as typeof session.withTransaction
		}
		return session
	})
	return { wasPaused: () => done, erasedGate: () => erasedGate }
}
function failRunRow(tail: "coverage" | "ingest") {
	const update = Collection.prototype.updateOne,
		insert = Collection.prototype.insertOne,
		error = new Error("E125 diagnostic failed")
	vi.spyOn(Collection.prototype, "updateOne").mockImplementation(function (
		this: Collection,
		filter,
		changes,
		options,
	) {
		if (tail === "coverage" && this.collectionName === `${prefix}lane_coverage`)
			return Promise.reject(error)
		return update.call(this, filter, changes, options)
	})
	vi.spyOn(Collection.prototype, "insertOne").mockImplementation(function (
		this: Collection,
		doc,
		options,
	) {
		if (tail === "ingest" && this.collectionName === `${prefix}ingest_runs`)
			return Promise.reject(error)
		return insert.call(this, doc, options)
	})
}
async function eventCount(agentId: string) {
	return db.collection(`${prefix}events`).countDocuments({ agentId })
}
beforeAll(async () => {
	evidence("fixture-worker", { fixturePid: process.pid })
	vi.stubEnv("MEMONGO_TELEMETRY_ENABLED", "false")
	await client.connect()
	await other.connect()
	await ensureCollections(db, prefix)
})
afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
	try {
		await db.dropDatabase()
		const listed = await client
			.db("admin")
			.admin()
			.listDatabases({ nameOnly: true, filter: { name } })
		expect(listed.databases).toEqual([])
		evidence("cleanup", { name, databases: listed.databases })
	} finally {
		vi.unstubAllEnvs()
		await other.close()
		await client.close()
	}
})
it.each([false, true])(
	"fresh event run rows commit same counts batch=%s",
	async (batch) => {
		const e = entry()
		await write(e, batch)
		const actual = await rows(e.agentId),
			gate = await readErasureGate({ db, prefix, agentId: e.agentId })
		expect(actual.coverage).toHaveLength(1)
		expect(actual.ingest).toHaveLength(1)
		expect(actual.coverage[0]?.lanes["raw-window"].count).toBe(batch ? 2 : 1)
		expect(actual.ingest[0]).toMatchObject({
			source: "event-write",
			status: "ok",
			itemsProcessed: batch ? 2 : 1,
			itemsFailed: 0,
		})
		expect(gate?.serial).toBe(batch ? 2 : 1)
	},
)
it("erasure before the batch ingest run prevents resurrection and preserves receipts", async () => {
	const e = entry(),
		barrier = eraseBeforeBatchIngestRun(e.agentId)
	await write(e, true)
	expect(barrier.wasPaused()).toBe(true)
	expect(await rows(e.agentId)).toEqual({ coverage: [], ingest: [] })
	expect(await readErasureGate({ db, prefix, agentId: e.agentId })).toEqual(
		barrier.erasedGate(),
	)
	expect(await eventCount(e.agentId)).toBe(0)
})
it.each(["coverage", "ingest"] as const)(
	"a failed %s row fails the single write and stores nothing",
	async (tail) => {
		const e = entry()
		failRunRow(tail)
		await expect(
			e.ops.writeConversationEvent({
				role: "user",
				body: "Original durable event",
				scope: "agent",
			}),
		).rejects.toThrow("E125 diagnostic failed")
		expect(await rows(e.agentId)).toEqual({ coverage: [], ingest: [] })
		expect(await eventCount(e.agentId)).toBe(0)
		expect(
			(await readErasureGate({ db, prefix, agentId: e.agentId }))?.serial,
		).toBe(0)
	},
)
it("a failed coverage row fails the batch, which records a failed ingest run", async () => {
	const e = entry()
	failRunRow("coverage")
	const receipts = await e.ops.writeConversationEventsBatch([
		{ role: "user", body: "Original durable event", scope: "agent" },
	])
	expect(receipts).toEqual([
		expect.objectContaining({ ok: false, code: "WRITE_ERROR" }),
	])
	expect(await rows(e.agentId)).toEqual({
		coverage: [],
		ingest: [expect.objectContaining({ status: "failed", itemsFailed: 1 })],
	})
	expect(await eventCount(e.agentId)).toBe(0)
})
it("a failed batch ingest run rolls back its serial and preserves receipts", async () => {
	const e = entry()
	failRunRow("ingest")
	await write(e, true)
	const actual = await rows(e.agentId)
	expect(actual.coverage).toHaveLength(1)
	expect(actual.ingest).toHaveLength(0)
	expect(
		(await readErasureGate({ db, prefix, agentId: e.agentId }))?.serial,
	).toBe(1)
	expect(await eventCount(e.agentId)).toBe(2)
})
it.each([false, true])(
	"write replay does not double counters or runs erased=%s",
	async (erased) => {
		const e = entry(),
			start = client.startSession.bind(client)
		let explicit = 0,
			attempts = 0
		vi.spyOn(client, "startSession").mockImplementation((...args) => {
			const session = start(...args)
			if (session.explicit && ++explicit === 1) {
				const commit = session.commitTransaction.bind(session)
				vi.spyOn(session, "commitTransaction").mockImplementation(
					async (...args) => {
						if (++attempts === 1) {
							await session.abortTransaction()
							if (erased) await erase(e.agentId)
							throw new MongoServerError({
								message: "E125 replay",
								code: 112,
								errorLabels: ["TransientTransactionError"],
							})
						}
						return commit(...args)
					},
				)
			}
			return session
		})
		if (erased) await expect(write(e, false)).rejects.toThrow()
		else await write(e, false)
		const actual = await rows(e.agentId),
			gate = await readErasureGate({ db, prefix, agentId: e.agentId })
		if (erased) {
			expect(actual).toEqual({ coverage: [], ingest: [] })
			expect(await eventCount(e.agentId)).toBe(0)
			expect(gate?.epoch).toBe(1)
			expect(attempts).toBe(1)
		} else {
			expect(actual.coverage[0]?.lanes["raw-window"].count).toBe(1)
			expect(actual.ingest).toHaveLength(1)
			expect(gate?.serial).toBe(1)
			expect(attempts).toBe(2)
		}
	},
)
