// An explicit consolidate() keeps a job row while it runs. These tests run the
// manager and the job queue against the stateful Mongo fake; only the
// consolidation itself is a stand-in.
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { consolidateMemory } from "./mongodb-consolidator.js"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

vi.mock("./mongodb-consolidator.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-consolidator.js")>()),
	consolidateMemory: vi.fn(),
}))

captureManagerPrototype(MongoDBMemoryManager)

const RESULT = {
	runId: "run-2",
	durationMs: 1,
	eventsProcessed: 0,
	factsPromoted: 0,
	factsInferred: 0,
	factsMerged: 0,
	factsPruned: 0,
	conflictsResolved: 0,
}

beforeEach(() => {
	vi.stubEnv("MEMONGO_AUTO_CONSOLIDATION_MS", "0")
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

/** A consolidate() call that is still running. */
async function running() {
	const fake = createStatefulMongoFake({ prefix: "test_", rollback: true })
	const manager = buildMockManager({
		db: fake.db,
		prefix: "test_",
		closed: false,
		memoryJobWorkerStopped: false,
		memoryJobWorkerId: "worker-1",
		memoryJobOperationContexts: new Map(),
		repairExtractionOutbox: vi.fn(async () => ({ eventsFailed: 0 })),
		repairEventProjections: vi.fn(async () => {}),
		pruneIdempotencyFingerprints: vi.fn(async () => {}),
	}) as MongoDBMemoryManager
	const started = new Promise<void>((resolve) => {
		vi.mocked(consolidateMemory)
			.mockReset()
			.mockImplementationOnce(() => {
				resolve()
				return new Promise(() => {})
			})
			.mockResolvedValue(RESULT)
	})
	void manager.consolidate({ maxEvents: 5 })
	await started
	const drain = () =>
		(Reflect.get(manager, "drainMemoryJobQueue") as () => Promise<void>).call(
			manager,
		)
	return { fake, drain }
}

it("is run again by the worker after its process died", async () => {
	const { fake, drain } = await running()
	// The process is gone: nothing renews the row.
	vi.clearAllTimers()
	vi.setSystemTime(Date.now() + 61_000)

	await drain()

	expect(fake.all("memory_jobs")).toMatchObject([
		{ status: "completed", attempts: 1 },
	])
	expect(vi.mocked(consolidateMemory).mock.calls[1][0].options).toEqual({
		maxEvents: 5,
	})
})

it("is left to the caller while it is alive", async () => {
	const { fake, drain } = await running()
	await vi.advanceTimersByTimeAsync(180_000)

	await drain()

	expect(consolidateMemory).toHaveBeenCalledTimes(1)
	expect(fake.all("memory_jobs")).toMatchObject([
		{ status: "running", tracking: true },
	])
})
