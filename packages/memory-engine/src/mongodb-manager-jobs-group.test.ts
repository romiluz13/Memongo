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
	messages = history(count),
) {
	const receipts = await manager.writeConversationEventsBatch(messages)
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

/** `count` messages of about `bytes` bytes, each naming its own position. */
function sized(count: number, bytes: number) {
	const filler = "the quick brown fox went home and slept "
	return history(count).map((message, index) => ({
		...message,
		body: `@writer${String(index).padStart(2, "0")} ${filler.repeat(Math.round(bytes / filler.length))}`,
	}))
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

	it.each([170_000, 990_000])(
		"runs each of 20 messages of %i bytes alone",
		async (bytes) => {
			const { fake, manager, transaction, drain } = setup()
			await write({ fake, manager }, 20, sized(20, bytes))
			transaction.mockClear()

			await drain()

			expect(statuses(fake)).toEqual({ completed: 20 })
			// The dead-letter sweep, then entities, promotion and completion per job.
			expect(transaction).toHaveBeenCalledTimes(61)
		},
	)

	it("starts another group at the size cap, in claim order", async () => {
		const { fake, manager, transaction, drain } = setup()
		await write({ fake, manager }, 20, sized(20, 20_000))
		transaction.mockClear()

		await drain()

		expect(statuses(fake)).toEqual({ completed: 20 })
		// The dead-letter sweep, six groups of three and one of two.
		expect(transaction).toHaveBeenCalledTimes(8)
		expect(fake.all("entities").map((entity) => entity.name)).toEqual(
			sized(20, 0).map((message) => message.body.split(" ")[0].slice(1)),
		)
	})
})

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

/** Every stored field, with ids named by their event and clocks blanked. */
function comparable(fake: Fake, collection: string, eventIds: string[]) {
	const normalize = (value: unknown, key = ""): unknown => {
		if (value instanceof Date) return "<date>"
		if (/Ms$|leaseToken|^_id$/.test(key)) return "<clock or id>"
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

/**
 * Names in two casings, so the order of two jobs shows in the rows; one message
 * over the size cap and one job on its second attempt, both in the middle.
 */
async function writeMixed(target: ReturnType<typeof setup>) {
	const messages = history(12)
	messages[4].body = `@Dana @OMER ${"slept ".repeat(12_000)}`
	messages[7].body = "@DANA met @Omer about the #Atlas migration"
	const eventIds = await write(target, 12, messages)
	for (const job of target.fake.collection("memory_jobs").docs) {
		if (job.jobId === `extraction-${eventIds[7]}`) job.attempts = 1
	}
	return eventIds
}

describe("a group stores what single jobs store", () => {
	it("row by row, all but the job's fence count", async () => {
		const grouped = setup()
		const groupedIds = await writeMixed(grouped)
		await grouped.drain()

		const single = setup()
		const singleIds = await writeMixed(single)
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
		// The one difference: a job alone is fenced once per transaction of its
		// three; in a group it has one.
		const fences = (fake: Fake) =>
			fake.collection("memory_jobs").docs.map((job) => {
				const serial = job.effectFenceSerial
				delete job.effectFenceSerial
				return serial
			})
		expect(fences(single.fake)).toEqual(Array(12).fill(3))
		// The large message and the retried one ran alone.
		expect(fences(grouped.fake)).toEqual([1, 1, 1, 1, 3, 1, 1, 3, 1, 1, 1, 1])
		for (const collection of DERIVED) {
			expect(comparable(grouped.fake, collection, groupedIds)).toEqual(
				comparable(single.fake, collection, singleIds),
			)
		}
		const entities = grouped.fake.all("entities")
		for (const entity of entities) {
			expect(entity.mentionCount).toBe(
				(entity.sourceEventIds as string[]).length,
			)
		}
		expect(
			Math.max(...entities.map((entity) => entity.mentionCount as number)),
		).toBeGreaterThan(1)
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

describe("a stopped worker", () => {
	it("runs no further job of a failed group", async () => {
		const { fake, manager, drain } = setup()
		const eventIds = await write({ fake, manager }, 6)
		const entities = fake.collection("entities")
		const bulkWrite = entities.bulkWrite.bind(entities)
		let second = 0
		vi.spyOn(entities, "bulkWrite").mockImplementation(async (ops) => {
			const written = JSON.stringify(ops)
			if (written.includes(eventIds[3])) throw new Error("injected poison")
			// The second write of the second event is its own job's: stop there.
			if (written.includes(eventIds[1]) && ++second === 2) {
				Reflect.set(manager, "memoryJobWorkerStopped", true)
			}
			return bulkWrite(ops)
		})

		await drain()

		expect(statuses(fake)).toEqual({ completed: 2, pending: 4 })
	})
})

/** Stop the worker once its claimed jobs are about to run. */
function stopBeforeRunning(
	fake: Fake,
	manager: MongoDBMemoryManager,
	alsoThen = () => {},
) {
	const events = fake.collection("events")
	const find = events.find.bind(events)
	return vi.spyOn(events, "find").mockImplementation((...args) => {
		Reflect.set(manager, "memoryJobWorkerStopped", true)
		alsoThen()
		return find(...args)
	})
}

describe("jobs a stopped worker claimed and did not start", () => {
	it("go back uncounted, so three stops cost them nothing", async () => {
		const { fake, manager, drain } = setup()
		await write({ fake, manager }, 6)
		const jobs = fake.collection("memory_jobs").docs
		jobs[5].attempts = 1
		const stop = stopBeforeRunning(fake, manager)

		for (let round = 0; round < 3; round++) {
			Reflect.set(manager, "memoryJobWorkerStopped", false)
			await drain()

			expect(statuses(fake)).toEqual({ pending: 6 })
			expect(jobs.map((job) => job.attempts)).toEqual([0, 0, 0, 0, 0, 1])
			for (const job of jobs) {
				for (const field of [
					"leaseOwner",
					"leaseToken",
					"leaseExpiresAt",
					"heartbeatAt",
					"startedAt",
				]) {
					expect(job).not.toHaveProperty(field)
				}
			}
		}
		stop.mockRestore()
		Reflect.set(manager, "memoryJobWorkerStopped", false)
		await drain()

		expect(statuses(fake)).toEqual({ completed: 6 })
	})

	it("leaves a job another worker took over", async () => {
		const { fake, manager, drain } = setup()
		await write({ fake, manager }, 6)
		const taken = fake.collection("memory_jobs").docs[2]
		stopBeforeRunning(fake, manager, () => {
			Object.assign(taken, {
				leaseOwner: "worker-2",
				leaseToken: "another-token",
			})
		})

		await drain()

		expect(statuses(fake)).toEqual({ pending: 5, running: 1 })
		expect(taken).toMatchObject({
			status: "running",
			attempts: 1,
			leaseOwner: "worker-2",
			leaseToken: "another-token",
		})
	})

	it("stay leased when the hand-back fails, and the stop goes on", async () => {
		const { fake, manager, drain } = setup()
		await write({ fake, manager }, 6)
		stopBeforeRunning(fake, manager)
		const jobs = fake.collection("memory_jobs")
		const updateMany = jobs.updateMany.bind(jobs)
		const handBack = vi.fn()
		vi.spyOn(jobs, "updateMany").mockImplementation(async (...args) => {
			if (JSON.stringify(args[1]).includes('"pending"')) {
				handBack()
				throw new Error("injected hand-back failure")
			}
			return updateMany(...args)
		})

		await drain()

		expect(handBack).toHaveBeenCalledTimes(1)
		expect(statuses(fake)).toEqual({ running: 6 })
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
