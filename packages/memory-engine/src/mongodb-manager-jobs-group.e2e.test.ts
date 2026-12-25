// Real-database check that a group of extraction jobs commits as one. A group
// that fails falls back to single jobs with only a warning, so completion alone
// would not show it: a job committed in a group has been fenced exactly once.

import { randomUUID } from "node:crypto"
import { type Db, MongoClient } from "mongodb"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import { ensureCollections, ensureStandardIndexes } from "./mongodb-schema.js"
import {
	buildMockManager,
	captureManagerPrototype,
	kitMongoConfig,
} from "./test-helpers/manager-test-kit.js"

const URI = "mongodb://127.0.0.1:27017/?directConnection=true"
const DB_NAME = `memongo_job_group_e2e_${randomUUID().replaceAll("-", "")}`
const PREFIX = "test_"

let client: MongoClient
let db: Db

captureManagerPrototype(MongoDBMemoryManager)

beforeAll(async () => {
	client = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 })
	await client.connect()
	db = client.db(DB_NAME)
	await ensureCollections(db, PREFIX)
	await ensureStandardIndexes(db, PREFIX)
}, 120_000)

afterEach(() => vi.unstubAllEnvs())

afterAll(async () => {
	try {
		await db?.dropDatabase()
	} finally {
		await client?.close()
	}
}, 60_000)

it("commits 20 waiting jobs of one agent as one group", async () => {
	vi.stubEnv("MEMONGO_EXTRACTION_LLM", "off")
	vi.stubEnv("MEMONGO_AUTO_CONSOLIDATION_MS", "0")
	const agentId = `group-${randomUUID().slice(0, 8)}`
	const manager = buildMockManager({
		client,
		db,
		prefix: PREFIX,
		agentId,
		agentScopeRef: `agent:${agentId}`,
		workspaceScopeRef: `workspace:${agentId}`,
		workspaceDir: "/tmp/memongo-job-group-e2e",
		config: kitMongoConfig({
			episodes: { enabled: false, minEventsForEpisode: 6 },
		}),
		closed: false,
		writeQueue: Promise.resolve(),
		writeQueueDepth: 0,
		memoryJobWorkerId: "worker-group",
		memoryJobWorkerStopped: false,
		memoryJobOperationContexts: new Map(),
		shouldRunPostWriteDerivedWork: () => true,
		startMemoryJobWorker: () => {},
		wakeMemoryJobWorker: () => {},
		schedulePostWriteDerivations: async () => {},
		scheduleQueryCacheInvalidation: () => {},
	})
	const receipts = await manager.writeConversationEventsBatch(
		Array.from({ length: 20 }, (_, index) => ({
			role: "user" as const,
			body:
				index % 2 === 0
					? "remember: @dana owns the #atlas migration"
					: `@omer updated docs/ops/runbook.md for #atlas, step ${index}`,
			sessionId: `s-${index % 3}`,
		})),
	)
	expect(receipts.every((receipt) => receipt.ok)).toBe(true)

	await (
		Reflect.get(manager, "drainMemoryJobQueue") as () => Promise<void>
	).call(manager)

	const jobs = await db
		.collection(`${PREFIX}memory_jobs`)
		.find({ agentId, jobType: "extraction" })
		.toArray()
	expect(jobs.map((job) => [job.status, job.effectFenceSerial])).toEqual(
		Array.from({ length: 20 }, () => ["completed", 1]),
	)
	for (const collection of ["entities", "relations", "structured_mem"]) {
		expect(
			await db.collection(PREFIX + collection).countDocuments({ agentId }),
		).toBeGreaterThan(0)
	}
}, 120_000)
