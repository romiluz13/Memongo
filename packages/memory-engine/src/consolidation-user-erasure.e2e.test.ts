// An erase of one user moves the agent's gate, so a consolidation that is
// running for another user of the same agent stops. It must be free to start
// again at once.

import { randomUUID } from "node:crypto"
import { MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { consolidateMemory } from "./mongodb-consolidator.js"
import { writeEvent } from "./mongodb-events.js"
import {
	consolidationRunsCollection,
	ensureCollections,
	ensureSchemaValidation,
	ensureStandardIndexes,
} from "./mongodb-schema.js"
import { eraseUser } from "./mongodb-user-erasure.js"
import { withCollection } from "./test-helpers/db-proxy.js"

// The novelty scan needs a search deployment; nothing here depends on it.
vi.mock("./mongodb-novelty.js", () => ({
	scanNovelty: vi.fn(async () => ({ events: [], scannedCount: 0 })),
}))
vi.mock("./mongodb-llm-enrichment.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-llm-enrichment.js")>()),
	isExtractionLlmDisabled: () => true,
}))

const URI =
	process.env.MEMONGO_TEST_MONGODB_URI ??
	"mongodb://127.0.0.1:27017/?directConnection=true"
const PREFIX = "test_"
const AGENT = "agent-consolidation-erasure"

const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 })
const name = `memongo_consolidate_erase_e2e_${randomUUID().slice(0, 8)}`
const db = client.db(name)

beforeAll(async () => {
	await client.connect()
	await ensureCollections(db, PREFIX)
	await ensureSchemaValidation(db, PREFIX)
	await ensureStandardIndexes(db, PREFIX)
}, 120_000)

afterAll(async () => {
	try {
		await db.dropDatabase()
	} finally {
		await client.close()
	}
}, 120_000)

describe("a consolidation that another user's erase interrupts", () => {
	it("can be started again at once and processes the events", async () => {
		const dana = { scope: "user" as const, scopeRef: "user:dana" }
		for (const [scopeRef, body] of [
			["user:dana", "I prefer tabs"],
			["user:dana", "I work in Haifa"],
			["user:sam", "I prefer spaces"],
		]) {
			await writeEvent({
				db,
				prefix: PREFIX,
				event: { agentId: AGENT, role: "user", scope: "user", scopeRef, body },
			})
		}

		// The erase lands after the run claimed its lease and read its batch.
		let erased = false
		const interrupted = withCollection(db, `${PREFIX}events`, (events) => ({
			find: (...args: Parameters<typeof events.find>) => {
				const cursor = events.find(...args)
				const toArray = cursor.toArray.bind(cursor)
				cursor.toArray = async () => {
					const batch = await toArray()
					if (!erased) {
						erased = true
						await eraseUser({
							db,
							prefix: PREFIX,
							agentId: AGENT,
							userId: "sam",
						})
					}
					return batch
				}
				return cursor
			},
		}))
		await expect(
			consolidateMemory({
				db: interrupted,
				prefix: PREFIX,
				agentId: AGENT,
				options: dana,
			}),
		).rejects.toMatchObject({ code: "ERASURE_GATE_CONFLICT" })

		const again = await consolidateMemory({
			db,
			prefix: PREFIX,
			agentId: AGENT,
			options: dana,
		})

		expect(again.eventsProcessed).toBe(2)
		await expect(
			consolidationRunsCollection(db, PREFIX).countDocuments({
				status: "running",
			}),
		).resolves.toBe(0)
	}, 120_000)
})
