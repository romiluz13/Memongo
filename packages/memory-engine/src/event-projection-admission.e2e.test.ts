import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { Collection, MongoClient, MongoServerError } from "mongodb"
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest"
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
	throw new Error("E128 owned local MongoDB only")
const client = new MongoClient(uri),
	name = `memongo_e128_projection_${randomUUID().replaceAll("-", "")}`,
	db = client.db(name),
	prefix = "test_"
function evidence(label: string, data: unknown) {
	if (process.env.E22_FETCH_EVIDENCE_DIR)
		writeFileSync(
			`${process.env.E22_FETCH_EVIDENCE_DIR}/event-projection-${label}.json`,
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
	if (batch) {
		const receipts = await e.ops.writeConversationEventsBatch(inputs())
		expect(receipts).toHaveLength(2)
		for (const receipt of receipts) expect(receipt.ok).toBe(true)
		return receipts
	}
	const receipt = await e.ops.writeConversationEvent(inputs()[0])
	expect(receipt.eventId).toBeTypeOf("string")
	return receipt
}
async function projectionRows(agentId: string) {
	return db
		.collection(`${prefix}projection_runs`)
		.find({ agentId, projectionType: "chunks" })
		.toArray()
}
beforeAll(async () => {
	evidence("fixture-worker", { fixturePid: process.pid })
	vi.stubEnv("MEMONGO_TELEMETRY_ENABLED", "false")
	await client.connect()
	await ensureCollections(db, prefix)
})
afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
	try {
		await db.command({
			collMod: `${prefix}chunks`,
			validator: {},
			validationAction: "error",
		})
		await db.dropDatabase()
		const listed = await client
			.db("admin")
			.admin()
			.listDatabases({ nameOnly: true, filter: { name } })
		expect(listed.databases).toEqual([])
		evidence("cleanup", { name, databases: listed.databases })
	} finally {
		vi.unstubAllEnvs()
		await client.close()
	}
})
async function count(collection: string, agentId: string, filter = {}) {
	return db
		.collection(`${prefix}${collection}`)
		.countDocuments({ agentId, ...filter })
}
async function expectNothingWritten(agentId: string) {
	expect(await count("events", agentId)).toBe(0)
	expect(await count("chunks", agentId)).toBe(0)
	expect(await projectionRows(agentId)).toEqual([])
}
function inputs(secondBody = "Second durable event") {
	const input = {
		role: "user" as const,
		body: "Original durable event",
		scope: "agent" as const,
	}
	return [input, { ...input, body: secondBody }]
}
it.each([false, true])(
	"fresh public write commits chunks, markers and one diagnostic batch=%s",
	async (batch) => {
		const e = entry()
		await write(e, batch)
		expect(await count("chunks", e.agentId)).toBe(batch ? 2 : 1)
		expect(
			await count("events", e.agentId, { projectedAt: { $exists: true } }),
		).toBe(batch ? 2 : 1)
		expect(await projectionRows(e.agentId)).toEqual([
			expect.objectContaining({ status: "ok", itemsProjected: batch ? 2 : 1 }),
		])
		expect(
			(await readErasureGate({ db, prefix, agentId: e.agentId }))?.serial,
		).toBe(batch ? 2 : 1)
	},
)
it("a failed chunk write stores nothing", async () => {
	const e = entry(),
		update = Collection.prototype.updateOne
	vi.spyOn(Collection.prototype, "updateOne").mockImplementation(function (
		this: Collection,
		filter,
		changes,
		options,
	) {
		if (this.collectionName === `${prefix}chunks`)
			return Promise.reject(new Error("E128 chunk failure"))
		return update.call(this, filter, changes, options)
	})
	await expect(e.ops.writeConversationEvent(inputs()[0])).rejects.toThrow(
		"E128 chunk failure",
	)
	await expectNothingWritten(e.agentId)
})
it("real unordered bulk validation error rolls back the whole batch", async () => {
	const e = entry()
	await db.command({
		collMod: `${prefix}chunks`,
		validator: { text: { $not: { $regex: "Reject this chunk" } } },
		validationAction: "error",
	})
	try {
		const receipts = await e.ops.writeConversationEventsBatch(
			inputs("Reject this chunk"),
		)
		expect(receipts).toEqual([
			expect.objectContaining({ ok: false, code: "WRITE_ERROR" }),
			expect.objectContaining({ ok: false, code: "WRITE_ERROR" }),
		])
		await expectNothingWritten(e.agentId)
	} finally {
		await db.command({
			collMod: `${prefix}chunks`,
			validator: {},
			validationAction: "error",
		})
	}
})
it.each([false, true])(
	"known-aborted write replay remains coherent batch=%s",
	async (batch) => {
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
							throw new MongoServerError({
								message: "E128 retry",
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
		await write(e, batch)
		expect(attempts).toBe(2)
		expect(await count("chunks", e.agentId)).toBe(batch ? 2 : 1)
		expect(await projectionRows(e.agentId)).toEqual([
			expect.objectContaining({ status: "ok", itemsProjected: batch ? 2 : 1 }),
		])
		expect(
			(await readErasureGate({ db, prefix, agentId: e.agentId }))?.serial,
		).toBe(batch ? 2 : 1)
	},
)
