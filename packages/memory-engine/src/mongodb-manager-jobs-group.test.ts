// Extraction jobs of one agent commit in groups when no model is configured.
// The real write path, job queue and write fence run against the stateful Mongo
// fake, which restores every collection when a transaction body throws.
import type { ClientSession, Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import { claimMemoryJob } from "./mongodb-memory-jobs.js"
import { beginErasure, finalizeErasure } from "./mongodb-write-fence.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

captureManagerPrototype(MongoDBMemoryManager)

const PREFIX = "test_"

type Fake = ReturnType<typeof createStatefulMongoFake>

function setup(fake: Fake = createFake(), workerId = "worker-1") {
	const session = fake.db.client.startSession() as ClientSession
	const transaction = vi.spyOn(session, "withTransaction")
	const manager = buildMockManager({
		db: fake.db,
		prefix: PREFIX,
		closed: false,
		memoryJobWorkerStopped: false,
		memoryJobWorkerId: workerId,
		memoryJobOperationContexts: new Map(),
		shouldRunPostWriteDerivedWork: () => true,
		startMemoryJobWorker: vi.fn(),
		wakeMemoryJobWorker: vi.fn(),
		schedulePostWriteDerivations: vi.fn(async () => {}),
		scheduleQueryCacheInvalidation: vi.fn(),
		repairExtractionOutbox: vi.fn(async () => ({ eventsFailed: 0 })),
		repairEventProjections: vi.fn(async () => {}),
		pruneIdempotencyFingerprints: vi.fn(async () => {}),
	}) as MongoDBMemoryManager
	const drain = () =>
		(Reflect.get(manager, "drainMemoryJobQueue") as () => Promise<void>).call(
			manager,
		)
	return { fake, manager, transaction, drain }
}

function createFake() {
	return createStatefulMongoFake({ prefix: PREFIX, rollback: true })
}

/** Names, repeats and remember-instructions, so later events touch earlier rows. */
function history(count: number) {
	const lines = [
		"remember: @dana owns the #atlas migration",
		"@dana met @omer about the #atlas migration",
		"remember: the release train ships on Tuesdays",
		'@omer wrote the runbook for "Project Falcon" in docs/ops/falcon.md',
		"remember: the release train ships on Tuesdays",
		'"Project Falcon" depends on the #atlas migration',
	]
	return Array.from({ length: count }, (_, index) => ({
		role: "user" as const,
		body: lines[index % lines.length],
		sessionId: `s-${index % 3}`,
		timestamp: new Date(Date.UTC(2026, 0, 1, 9, index)),
	}))
}

/** One batch gives its jobs one createdAt; order them as the messages came. */
async function write(
	{ fake, manager }: { fake: Fake; manager: MongoDBMemoryManager },
	count: number,
) {
	const receipts = await manager.writeConversationEventsBatch(history(count))
	const eventIds = receipts.map((receipt) =>
		receipt.ok ? receipt.eventId : "",
	)
	for (const job of fake.collection("memory_jobs").docs) {
		const position = eventIds.findIndex(
			(id) => job.jobId === `extraction-${id}`,
		)
		job.createdAt = new Date(Date.UTC(2026, 1, 1, 0, 0, position))
	}
	return eventIds
}

function statuses(fake: Fake) {
	const counts: Record<string, number> = {}
	for (const job of fake.all("memory_jobs")) {
		const status = String(job.status)
		counts[status] = (counts[status] ?? 0) + 1
	}
	return counts
}

beforeEach(() => {
	vi.stubEnv("MEMONGO_EXTRACTION_LLM", "off")
	vi.stubEnv("MEMONGO_AUTO_CONSOLIDATION_MS", "0")
})

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

describe("extraction jobs run in groups", () => {
	it("finishes 20 waiting jobs of one agent in one transaction", async () => {
		const { fake, manager, transaction, drain } = setup()
		await write({ fake, manager }, 20)
		transaction.mockClear()

		await drain()

		expect(statuses(fake)).toEqual({ completed: 20 })
		expect(fake.all("entities").length).toBeGreaterThan(0)
		expect(fake.all("structured_mem").length).toBeGreaterThan(0)
		// The dead-letter sweep, then one transaction for all 20 jobs.
		expect(transaction).toHaveBeenCalledTimes(2)
	})

	it("claims the next group after the first", async () => {
		const { fake, manager, transaction, drain } = setup()
		await write({ fake, manager }, 45)
		transaction.mockClear()

		await drain()

		expect(statuses(fake)).toEqual({ completed: 45 })
		expect(transaction).toHaveBeenCalledTimes(4)
	})
})

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

/** Every stored field, with ids named by their event and clocks blanked. */
function comparable(fake: Fake, collection: string, eventIds: string[]) {
	const normalize = (value: unknown, key = ""): unknown => {
		if (value instanceof Date) return "<date>"
		if (/Ms$|leaseToken|^_id$|Serial$/.test(key)) return "<clock or id>"
		if (typeof value === "string") {
			return value.replace(UUID, (id) => {
				const index = eventIds.indexOf(id)
				return index >= 0 ? `<event ${index}>` : "<id>"
			})
		}
		if (Array.isArray(value)) return value.map((item) => normalize(item))
		if (value && typeof value === "object") {
			return Object.fromEntries(
				Object.entries(value)
					.map(([name, item]) => [name, normalize(item, name)] as const)
					.toSorted(([a], [b]) => a.localeCompare(b)),
			)
		}
		return value
	}
	return fake
		.all(collection)
		.map((doc: Document) => JSON.stringify(normalize(doc)))
		.toSorted()
}

const DERIVED = [
	"entities",
	"relations",
	"entity_links",
	"structured_mem",
	"structured_mem_revisions",
	"procedures",
	"projection_runs",
	"lane_coverage",
	"memory_telemetry",
	"memory_mutations",
	"memory_quarantine",
	"memory_jobs",
]

describe("a group stores what single jobs store", () => {
	it("row by row, field by field", async () => {
		const grouped = setup()
		const groupedIds = await write(grouped, 12)
		await grouped.drain()

		const single = setup()
		const singleIds = await write(single, 12)
		for (;;) {
			const job = await claimMemoryJob({
				db: single.fake.db,
				prefix: PREFIX,
				agentId: "agent-1",
				jobType: "extraction",
				workerId: "worker-1",
				leaseMs: 60_000,
				admissionEpoch: 0,
			})
			if (!job) break
			await single.manager.runClaimedBackgroundExtractionJob(job)
		}

		expect(statuses(single.fake)).toEqual({ completed: 12 })
		for (const collection of ["entities", "relations", "structured_mem"]) {
			expect(single.fake.all(collection).length).toBeGreaterThan(0)
		}
		for (const collection of DERIVED) {
			expect(comparable(grouped.fake, collection, groupedIds)).toEqual(
				comparable(single.fake, collection, singleIds),
			)
		}
	})
})

/** Make the graph step of one event fail, wherever it runs. */
function poison(fake: Fake, eventId: string) {
	const entities = fake.collection("entities")
	const bulkWrite = entities.bulkWrite.bind(entities)
	vi.spyOn(entities, "bulkWrite").mockImplementation(async (ops) => {
		if (JSON.stringify(ops).includes(eventId)) {
			throw new Error("injected poison event")
		}
		return bulkWrite(ops)
	})
}

describe("one bad event", () => {
	it("does not hold back the others and follows the retry path", async () => {
		const { fake, manager, drain } = setup()
		const eventIds = await write({ fake, manager }, 20)
		poison(fake, eventIds[7])

		await drain()

		expect(statuses(fake)).toEqual({ completed: 19, failed: 1 })
		const failed = fake
			.all("memory_jobs")
			.find((job) => job.status === "failed")
		expect(failed).toMatchObject({
			jobId: `extraction-${eventIds[7]}`,
			attempts: 1,
			error: "bulkWrite entity upserts failed",
		})
		expect(failed?.retryAt).toBeInstanceOf(Date)
	})

	it("is not grouped again on its retry", async () => {
		const { fake, manager, transaction, drain } = setup()
		await write({ fake, manager }, 2)
		for (const job of fake.collection("memory_jobs").docs) job.attempts = 1
		transaction.mockClear()

		await drain()

		expect(statuses(fake)).toEqual({ completed: 2 })
		// The dead-letter sweep, then entities, promotion and completion per job.
		expect(transaction).toHaveBeenCalledTimes(7)
	})
})

describe("a running group", () => {
	it("loses to an erasure and stores nothing derived", async () => {
		const { fake, manager, transaction, drain } = setup()
		await write({ fake, manager }, 6)
		const session = fake.db.client.startSession() as ClientSession
		transaction.mockRestore()
		const run = session.withTransaction.bind(session)
		let calls = 0
		vi.spyOn(session, "withTransaction").mockImplementation(
			async (body, options) => {
				// The second transaction is the group's.
				if (++calls === 2) {
					const erasure = await beginErasure({
						db: fake.db,
						prefix: PREFIX,
						agentId: "agent-1",
					})
					await finalizeErasure({
						db: fake.db,
						prefix: PREFIX,
						token: erasure,
					})
				}
				return run(body, options)
			},
		)

		await drain()

		expect(fake.all("entities")).toEqual([])
		expect(fake.all("structured_mem")).toEqual([])
		expect(statuses(fake).completed).toBeUndefined()
	})

	it("stores nothing for a message forgotten after it was prepared", async () => {
		const { fake, manager, transaction, drain } = setup()
		const eventIds = await write({ fake, manager }, 6)
		const session = fake.db.client.startSession() as ClientSession
		transaction.mockRestore()
		const run = session.withTransaction.bind(session)
		let calls = 0
		vi.spyOn(session, "withTransaction").mockImplementation(
			async (body, options) => {
				if (++calls === 2) {
					const events = fake.collection("events").docs
					events.splice(
						events.findIndex((doc) => doc.eventId === eventIds[0]),
						1,
					)
				}
				return run(body, options)
			},
		)

		await drain()

		const derived = JSON.stringify([
			fake.all("entities"),
			fake.all("relations"),
			fake.all("structured_mem"),
		])
		expect(derived).not.toContain(eventIds[0])
		expect(statuses(fake)).toEqual({ completed: 5, failed: 1 })
	})

	it("leaves a job another worker reclaimed to that worker", async () => {
		const { fake, manager, transaction, drain } = setup()
		const eventIds = await write({ fake, manager }, 6)
		const session = fake.db.client.startSession() as ClientSession
		transaction.mockRestore()
		const run = session.withTransaction.bind(session)
		let calls = 0
		vi.spyOn(session, "withTransaction").mockImplementation(
			async (body, options) => {
				if (++calls === 2) {
					const job = fake
						.collection("memory_jobs")
						.docs.find((doc) => doc.jobId === `extraction-${eventIds[2]}`)
					Object.assign(job as Document, {
						leaseOwner: "worker-2",
						leaseToken: "another-token",
					})
				}
				return run(body, options)
			},
		)

		await drain()

		expect(statuses(fake)).toEqual({ completed: 5, running: 1 })
		const derived = JSON.stringify([
			fake.all("entities"),
			fake.all("structured_mem"),
		])
		expect(derived).not.toContain(eventIds[2])
	})

	it("is the only group of its agent in this process", async () => {
		const first = setup()
		const second = setup(first.fake, "worker-2")
		await write(first, 30)
		const running: number[] = []
		const jobs = first.fake.collection("memory_jobs")
		const updateMany = jobs.updateMany.bind(jobs)
		vi.spyOn(jobs, "updateMany").mockImplementation(async (...args) => {
			running.push(statuses(first.fake).running ?? 0)
			return updateMany(...args)
		})

		await Promise.all([first.drain(), second.drain()])

		expect(statuses(first.fake)).toEqual({ completed: 30 })
		expect(Math.max(...running)).toBeLessThanOrEqual(20)
	})
})
