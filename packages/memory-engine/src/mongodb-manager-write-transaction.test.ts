// One saved message, one transaction: the event, its chunk, its extraction job
// and its run rows commit together. The real write fence runs against the
// stateful Mongo fake, which restores every collection when a transaction body
// throws.
import type { ClientSession } from "mongodb"
import { describe, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { MongoDBManagerSyncOps } from "./mongodb-manager-sync.js"
import type { OperationRunContext } from "./mongodb-operation-accounting.js"
import { beginErasure } from "./mongodb-write-fence.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

captureManagerPrototype(MongoDBMemoryManager)

const PREFIX = "test_"

function setup() {
	const fake = createStatefulMongoFake({ prefix: PREFIX, rollback: true })
	const session = fake.db.client.startSession() as ClientSession
	const run = session.withTransaction.bind(session)
	const transaction = vi.fn(run)
	session.withTransaction = transaction as ClientSession["withTransaction"]
	const wake = vi.fn()
	const contexts = new Map<string, unknown>()
	const manager = buildMockManager({
		db: fake.db,
		prefix: PREFIX,
		closed: false,
		memoryJobWorkerStopped: false,
		memoryJobOperationContexts: contexts,
		shouldRunPostWriteDerivedWork: () => true,
		startMemoryJobWorker: vi.fn(),
		wakeMemoryJobWorker: wake,
		schedulePostWriteDerivations: vi.fn(async () => {}),
		scheduleQueryCacheInvalidation: vi.fn(),
	}) as MongoDBMemoryManager
	const chunkCount = () => Reflect.get(manager, "chunkCount") as number
	return { fake, manager, transaction, run, wake, contexts, chunkCount }
}

const MESSAGE = {
	role: "user" as const,
	body: "remember: the release train ships on Tuesdays",
	sessionId: "s-1",
}

describe("writeConversationEvent in one transaction", () => {
	it("commits the event, its chunk, its job and its run rows together", async () => {
		const { fake, manager, transaction } = setup()

		const receipt = await manager.writeConversationEvent(MESSAGE)

		expect(transaction).toHaveBeenCalledTimes(1)
		expect(receipt).toEqual({
			eventId: expect.any(String),
			chunkCreated: true,
		})
		const [event] = fake.all("events")
		expect(event.projectedAt).toBeInstanceOf(Date)
		expect(event.extractionJobPendingAt).toBeUndefined()
		expect(fake.all("chunks")).toMatchObject([
			{ path: `events/${receipt.eventId}` },
		])
		const [job] = fake.all("memory_jobs")
		expect(job).toMatchObject({
			jobId: `extraction-${receipt.eventId}`,
			status: "pending",
		})
		expect(job.stagedAt).toBeUndefined()
		expect(fake.all("projection_runs")).toMatchObject([
			{ projectionType: "chunks", status: "ok", itemsProjected: 1 },
		])
		expect(fake.all("ingest_runs")).toMatchObject([
			{ source: "event-write", status: "ok", itemsProcessed: 1 },
		])
		expect(fake.all("lane_coverage")).toMatchObject([
			{ lanes: { "raw-window": { count: 1 }, hybrid: { count: 1 } } },
		])
		expect(fake.all("memory_cost_ledger")).toMatchObject([
			{ kind: "indexing", embedUnits: 1 },
		])
	})
})

const WRITTEN_COLLECTIONS = [
	"events",
	"chunks",
	"memory_jobs",
	"projection_runs",
	"ingest_runs",
	"lane_coverage",
	"memory_cost_ledger",
]

function stored(fake: ReturnType<typeof createStatefulMongoFake>) {
	return WRITTEN_COLLECTIONS.filter((name) => fake.all(name).length > 0)
}

const RUN_CONTEXT = {} as OperationRunContext

describe("a write that fails leaves nothing behind", () => {
	it.each([
		{ collection: "chunks", method: "updateOne" },
		{ collection: "memory_jobs", method: "insertOne" },
		{ collection: "projection_runs", method: "insertOne" },
		{ collection: "lane_coverage", method: "updateOne" },
		{ collection: "ingest_runs", method: "insertOne" },
		{ collection: "memory_cost_ledger", method: "updateOne" },
	])("when the $collection write fails", async ({ collection, method }) => {
		const { fake, manager, wake, contexts, chunkCount } = setup()
		fake.injectFailure({
			collection,
			method,
			error: new Error("injected failure"),
		})

		await expect(
			manager.writeConversationEvent(MESSAGE, RUN_CONTEXT),
		).rejects.toThrow("injected failure")

		expect(stored(fake)).toEqual([])
		expect(wake).not.toHaveBeenCalled()
		expect(contexts.size).toBe(0)
		expect(chunkCount()).toBe(0)
	})
})

describe("a retry after a failed write", () => {
	it("stores the message once, with its chunk and job", async () => {
		const { fake, manager } = setup()
		fake.injectFailure({
			collection: "chunks",
			method: "updateOne",
			error: new Error("injected failure"),
		})
		const input = { ...MESSAGE, idempotencyKey: "key-1" }
		await expect(manager.writeConversationEvent(input)).rejects.toThrow(
			"injected failure",
		)

		const retry = await manager.writeConversationEvent(input)

		expect(retry.chunkCreated).toBe(true)
		expect(fake.all("events")).toHaveLength(1)
		expect(fake.all("chunks")).toHaveLength(1)
		expect(fake.all("memory_jobs")).toHaveLength(1)
	})
})

describe("what follows the commit", () => {
	it("happens once when the driver runs the transaction body again", async () => {
		const { fake, manager, transaction, run, wake, chunkCount } = setup()
		transaction.mockImplementationOnce(async (body, options) => {
			await run(async (session) => {
				await body(session)
				throw new Error("transient abort")
			}, options).catch(() => {})
			return run(body, options)
		})

		await manager.writeConversationEvent(MESSAGE)

		expect(chunkCount()).toBe(1)
		expect(wake).toHaveBeenCalledTimes(1)
		expect(fake.all("memory_cost_ledger")).toMatchObject([{ embedUnits: 1 }])
		expect(fake.all("events")).toHaveLength(1)
		expect(fake.all("ingest_runs")).toHaveLength(1)
	})

	it("has the job's run context in place before the job is visible", async () => {
		const { manager, transaction, run, wake, contexts } = setup()
		let atCommit: { contexts: string[]; wakes: number } | undefined
		transaction.mockImplementationOnce((body, options) =>
			run(async (session) => {
				const result = await body(session)
				atCommit = {
					contexts: [...contexts.keys()],
					wakes: wake.mock.calls.length,
				}
				return result
			}, options),
		)

		const { eventId } = await manager.writeConversationEvent(
			MESSAGE,
			RUN_CONTEXT,
		)

		expect(atCommit).toEqual({
			contexts: [`extraction-${eventId}`],
			wakes: 0,
		})
		expect(wake).toHaveBeenCalledTimes(1)
	})

	it("keeps no run context for a replayed write", async () => {
		const { manager, contexts } = setup()
		const input = { ...MESSAGE, idempotencyKey: "key-1" }
		await manager.writeConversationEvent(input)

		await manager.writeConversationEvent(input, RUN_CONTEXT)

		expect(contexts.size).toBe(0)
	})
})

describe("an erasure that starts during the write", () => {
	it("wins: nothing is stored", async () => {
		const { fake, manager } = setup()
		let release = () => {}
		Object.assign(manager, {
			writeQueue: new Promise<void>((resolve) => {
				release = resolve
			}),
		})
		const write = manager.writeConversationEvent(MESSAGE)
		const rejected = expect(write).rejects.toMatchObject({
			name: "ErasureGateConflictError",
		})
		await beginErasure({ db: fake.db, prefix: PREFIX, agentId: "agent-1" })
		release()

		await rejected
		expect(stored(fake)).toEqual([])
	})
})

describe("writeConversationEventsBatch", () => {
	const BATCH = [MESSAGE, { ...MESSAGE, body: "and hotfixes on Fridays" }]

	it("commits every event, chunk and job in one transaction", async () => {
		const { fake, manager, transaction, contexts, chunkCount } = setup()

		const receipts = await manager.writeConversationEventsBatch(
			BATCH,
			RUN_CONTEXT,
		)

		expect(receipts).toMatchObject([
			{ ok: true, chunkCreated: true },
			{ ok: true, chunkCreated: true },
		])
		// The ingest run summarizes every round, so it follows.
		expect(transaction).toHaveBeenCalledTimes(2)
		expect(fake.all("chunks")).toHaveLength(2)
		expect(fake.all("memory_cost_ledger")).toMatchObject([{ embedUnits: 2 }])
		expect(fake.all("memory_jobs").map((job) => job.stagedAt)).toEqual([
			undefined,
			undefined,
		])
		expect(fake.all("events").map((row) => row.extractionJobPendingAt)).toEqual(
			[undefined, undefined],
		)
		expect(fake.all("projection_runs")).toMatchObject([
			{ status: "ok", itemsProjected: 2 },
		])
		expect(contexts.size).toBe(2)
		expect(chunkCount()).toBe(2)
	})

	it("stores nothing but the failed ingest run when a chunk write fails", async () => {
		const { fake, manager, wake, contexts } = setup()
		fake.injectFailure({
			collection: "chunks",
			method: "bulkWrite",
			error: new Error("injected failure"),
		})

		const receipts = await manager.writeConversationEventsBatch(
			BATCH,
			RUN_CONTEXT,
		)

		expect(receipts).toMatchObject([
			{ ok: false, code: "WRITE_ERROR" },
			{ ok: false, code: "WRITE_ERROR" },
		])
		expect(stored(fake)).toEqual(["ingest_runs"])
		expect(fake.all("ingest_runs")).toMatchObject([
			{ status: "failed", itemsFailed: 2 },
		])
		expect(wake).not.toHaveBeenCalled()
		expect(contexts.size).toBe(0)
	})

	it("keeps no run context when an erasure refuses the batch", async () => {
		const { fake, manager, contexts } = setup()
		let release = () => {}
		Object.assign(manager, {
			writeQueue: new Promise<void>((resolve) => {
				release = resolve
			}),
		})
		const write = manager.writeConversationEventsBatch(BATCH, RUN_CONTEXT)
		const rejected = expect(write).rejects.toMatchObject({
			name: "ErasureGateConflictError",
		})
		await beginErasure({ db: fake.db, prefix: PREFIX, agentId: "agent-1" })
		release()

		await rejected
		expect(stored(fake)).toEqual([])
		expect(contexts.size).toBe(0)
	})
})

/** A commit whose outcome the driver could not learn, after it applied. */
const unknownCommit = () =>
	Object.assign(new Error("commit outcome unknown"), {
		hasErrorLabel: (label: string) =>
			label === "UnknownTransactionCommitResult",
	})

describe("a single write whose commit outcome is unknown", () => {
	it.each([
		["without a key", MESSAGE],
		["with a key", { ...MESSAGE, idempotencyKey: "key-1" }],
	])("says so %s", async (_label, input) => {
		const { manager, transaction, run } = setup()
		transaction.mockImplementationOnce(async (body, options) => {
			await run(body, options)
			throw unknownCommit()
		})

		await expect(manager.writeConversationEvent(input)).rejects.toMatchObject({
			message: "commit outcome unknown",
			commitState: "unknown",
		})
	})
})

describe("a batch body the driver runs again", () => {
	const BATCH = [MESSAGE, { ...MESSAGE, body: "and hotfixes on Fridays" }]

	it.each([false, true])(
		"counts once, or stores nothing after an erasure: erased=%s",
		async (erased) => {
			const { fake, manager, transaction, run, wake, contexts, chunkCount } =
				setup()
			transaction.mockImplementationOnce(async (body, options) => {
				await run(async (session) => {
					await body(session)
					throw new Error("transient abort")
				}, options).catch(() => {})
				if (erased) {
					await beginErasure({
						db: fake.db,
						prefix: PREFIX,
						agentId: "agent-1",
					})
				}
				return run(body, options)
			})

			const write = manager.writeConversationEventsBatch(BATCH, RUN_CONTEXT)

			if (erased) {
				await expect(write).rejects.toMatchObject({
					name: "ErasureGateConflictError",
				})
				expect(stored(fake)).toEqual([])
				expect(contexts.size).toBe(0)
				expect(chunkCount()).toBe(0)
				expect(wake).not.toHaveBeenCalled()
				return
			}
			await expect(write).resolves.toMatchObject([{ ok: true }, { ok: true }])
			expect(fake.all("events")).toHaveLength(2)
			expect(fake.all("projection_runs")).toHaveLength(1)
			expect(fake.all("ingest_runs")).toHaveLength(1)
			expect(fake.all("lane_coverage")).toMatchObject([
				{ lanes: { "raw-window": { count: 2 } } },
			])
			expect(contexts.size).toBe(2)
			expect(chunkCount()).toBe(2)
			expect(wake).toHaveBeenCalledTimes(1)
		},
	)
})

/** A stored message as 3.0.2 could leave it: a job, but no chunk. */
async function withoutChunk() {
	const state = setup()
	const input = { ...MESSAGE, idempotencyKey: "key-1" }
	const { eventId } = await state.manager.writeConversationEvent(input)
	state.fake.collection("chunks").docs.splice(0)
	state.fake.collection("projection_runs").docs.splice(0)
	const [event] = state.fake.collection("events").docs
	delete event.projectedAt
	const host = {
		db: state.fake.db,
		prefix: PREFIX,
		agentId: "agent-1",
		chunkCount: 0,
	} as unknown as MongoDBManagerHost
	return {
		...state,
		input,
		eventId,
		event,
		host,
		repair: new MongoDBManagerSyncOps(host),
	}
}

describe("a message without its chunk", () => {
	it("is replayed by its key and left to the repair", async () => {
		const { fake, manager, input, eventId } = await withoutChunk()

		const replay = await manager.writeConversationEvent(input)

		expect(replay).toEqual({ eventId, chunkCreated: false })
		expect(fake.all("events")).toHaveLength(1)
		expect(fake.all("chunks")).toEqual([])
	})

	it("is healed by the repair when its job is live and no marker is left", async () => {
		const { fake, host, repair, eventId } = await withoutChunk()
		const jobs = fake.all("memory_jobs")

		await expect(repair.repairEventProjections()).resolves.toEqual({
			eventsProcessed: 1,
			chunksCreated: 1,
		})

		expect(fake.all("chunks")).toMatchObject([{ path: `events/${eventId}` }])
		expect(fake.all("events")[0].projectedAt).toBeInstanceOf(Date)
		expect(fake.all("memory_jobs")).toEqual(jobs)
		expect(host.chunkCount).toBe(1)
	})

	it("is repaired when another worker releases its job first", async () => {
		const { fake, repair, event } = await withoutChunk()
		event.extractionJobPendingAt = new Date()
		const jobs = fake.collection("memory_jobs")
		jobs.docs[0].stagedAt = new Date()
		const update = jobs.updateOne.bind(jobs)
		let released = 0
		jobs.updateOne = ((...args: Parameters<typeof update>) => {
			released++
			delete jobs.docs[0].stagedAt
			return update(...args)
		}) as typeof jobs.updateOne

		await expect(repair.repairExtractionOutbox()).resolves.toMatchObject({
			eventsProcessed: 1,
			jobsReleased: 0,
			eventsFailed: 0,
		})

		expect(released).toBe(1)
		expect(event.extractionJobPendingAt).toBeUndefined()
		expect(fake.all("chunks")).toHaveLength(1)
	})

	it.each(["succeeds", "fails"])(
		"gets no run row when an erasure starts after its repair %s",
		async (outcome) => {
			const { fake, repair, transaction, run } = await withoutChunk()
			if (outcome === "fails") {
				fake.injectFailure({
					collection: "chunks",
					method: "bulkWrite",
					error: new Error("injected failure"),
				})
			}
			let erasures = 0
			transaction
				.mockImplementationOnce((body, options) => run(body, options))
				.mockImplementationOnce(async (body, options) => {
					erasures++
					await beginErasure({
						db: fake.db,
						prefix: PREFIX,
						agentId: "agent-1",
					})
					return run(body, options)
				})

			const repaired = repair.repairEventProjections()

			if (outcome === "fails") {
				await expect(repaired).rejects.toThrow("injected failure")
			} else {
				await expect(repaired).resolves.toMatchObject({ chunksCreated: 1 })
			}
			expect(erasures).toBe(1)
			expect(fake.all("projection_runs")).toEqual([])
		},
	)
})
