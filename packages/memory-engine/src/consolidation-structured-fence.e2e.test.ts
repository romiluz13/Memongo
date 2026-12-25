import { createHash, randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { BSON, Collection, type Document, MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { ensureCollections } from "./mongodb-schema.js"
import { writeStructuredMemory } from "./mongodb-structured-memory.js"
import {
	captureAdmissionToken,
	readErasureGate,
	withFencedWrite,
} from "./mongodb-write-fence.js"

const uri = process.env.MEMONGO_TEST_MONGODB_URI
if (
	!uri ||
	new URL(uri).hostname !== "127.0.0.1" ||
	new URL(uri).port !== "27218"
)
	throw new Error("E40 requires the explicit owned local server")
const client = new MongoClient(uri)
const name = `memongo_e40_structured_${randomUUID().replaceAll("-", "")}`
const db = client.db(name)
const prefix = "test_"
const content = "I prefer jasmine tea after dinner"
const evidence = (file: string, data: unknown) =>
	writeFileSync(
		`${process.env.E22_FETCH_EVIDENCE_DIR}/${file}.json`,
		JSON.stringify(data),
	)
beforeAll(async () => {
	evidence("structured-fixture-worker", { fixturePid: process.pid })
	await client.connect()
	await ensureCollections(db, prefix)
})
afterAll(async () => {
	vi.restoreAllMocks()
	try {
		await db.dropDatabase()
		expect(
			(
				await client
					.db("admin")
					.admin()
					.listDatabases({ nameOnly: true, filter: { name } })
			).databases,
		).toEqual([])
	} finally {
		await client.close()
	}
})
async function rows(agentId: string) {
	const result: Record<string, Document[]> = {}
	for (const collection of [
		"structured_mem",
		"structured_mem_revisions",
		"memory_mutations",
	])
		result[collection] = await db
			.collection(`${prefix}${collection}`)
			.find({
				agentId,
				...(collection === "memory_mutations"
					? { collectionName: "structured_mem" }
					: {}),
			})
			.toArray()
	result.indexing = await db
		.collection(`${prefix}memory_cost_ledger`)
		.find({ agentId, kind: "indexing" })
		.toArray()
	return result
}
function entry(agentId: string) {
	return {
		agentId,
		type: "preference" as const,
		key: "tea",
		value: content,
		scope: "agent" as const,
		scopeRef: `agent:${agentId}`,
	}
}
describe("structured writes in a fenced transaction on the owned database", () => {
	it("propagates an inline cache failure and rolls back the fenced fact", async () => {
		const agentId = `agent-${randomUUID()}`
		const token = await captureAdmissionToken({ db, prefix, agentId })
		const before = await readErasureGate({ db, prefix, agentId })
		const original = Collection.prototype.deleteMany
		const failure = new Error("owned cache failure")
		const spy = vi
			.spyOn(Collection.prototype, "deleteMany")
			.mockImplementation(function (
				this: Collection<Document>,
				...args: Parameters<typeof original>
			) {
				if (
					this.collectionName === `${prefix}query_cache` &&
					args[0]?.agentId === agentId &&
					args[1]?.session
				)
					return Promise.reject(failure)
				return original.apply(this, args)
			})
		try {
			const result = await withFencedWrite({
				db,
				prefix,
				token,
				fn: (session) =>
					writeStructuredMemory({
						db,
						prefix,
						entry: entry(agentId),
						embeddingMode: "automated",
						session,
						transactionalSideEffects: "inline",
					}),
			}).then(
				() => ({ kind: "resolved" }),
				(error) => ({ kind: "rejected", error }),
			)
			const actual = await rows(agentId)
			const gate = await readErasureGate({ db, prefix, agentId })
			evidence("structured-cache-readback", { result, actual, gate, before })
			expect(result).toEqual({ kind: "rejected", error: failure })
			for (const data of Object.values(actual)) expect(data).toEqual([])
			expect(gate).toEqual(before)
		} finally {
			spy.mockRestore()
		}
	})
	it("surfaces an orphan revision duplicate before continuing an aborted transaction", async () => {
		const agentId = `agent-${randomUUID()}`
		const fact = entry(agentId)
		const now = new Date()
		const { insertedId } = await db
			.collection(`${prefix}structured_mem`)
			.insertOne({
				...fact,
				value: "old tea",
				revision: 1,
				state: "active",
				updatedAt: now,
				createdAt: now,
			})
		const generation = createHash("sha256")
			.update(BSON.serialize({ _id: insertedId }))
			.digest("hex")
		const id = `${[agentId, "agent", fact.scopeRef, fact.type, fact.key].map(encodeURIComponent).join(":")}:g${generation}:r1`
		await db
			.collection<Document & { _id: string }>(
				`${prefix}structured_mem_revisions`,
			)
			.insertOne({
				...fact,
				_id: id,
				value: "old tea",
				revision: 1,
				validFrom: now,
				validTo: now,
				supersededAt: now,
				updatedAt: now,
			})
		const session = client.startSession()
		try {
			session.startTransaction({ writeConcern: { w: "majority" } })
			const result = await writeStructuredMemory({
				db,
				prefix,
				entry: fact,
				embeddingMode: "automated",
				session,
				transactionalSideEffects: "inline",
			}).then(
				() => ({ code: 0 }),
				(error: Error & { code?: number; errorLabels?: string[] }) => ({
					code: error.code,
					labels: error.errorLabels,
				}),
			)
			await session.abortTransaction()
			const actual = await rows(agentId)
			evidence("structured-orphan-readback", { result, actual })
			expect(result.code).toBe(11000)
			expect(actual.structured_mem[0]).toMatchObject({
				revision: 1,
				value: "old tea",
			})
			expect(actual.structured_mem_revisions).toHaveLength(1)
			expect(actual.memory_mutations).toEqual([])
			expect(actual.indexing).toEqual([])
		} finally {
			await session.endSession()
		}
		await writeStructuredMemory({
			db,
			prefix,
			entry: fact,
			embeddingMode: "automated",
		})
		expect(
			await db.collection(`${prefix}structured_mem`).findOne({ agentId }),
		).toMatchObject({ revision: 2, value: content })
		expect(
			await db
				.collection(`${prefix}structured_mem_revisions`)
				.countDocuments({ agentId }),
		).toBe(1)
	})
})
