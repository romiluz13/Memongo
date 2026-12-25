// Older installations keep memory_telemetry as a time-series collection, and
// MongoDB refuses a write to one inside a transaction. Extraction jobs run
// against the stateful Mongo fake with a sink that refuses the same way.
import type { Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import { MongoDBManagerSyncOps } from "./mongodb-manager-sync.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

captureManagerPrototype(MongoDBMemoryManager)

const PREFIX = "test_"

function setup() {
	const fake = createStatefulMongoFake({ prefix: PREFIX, rollback: true })
	Object.assign(fake.db, {
		listCollections: () => ({
			toArray: async () => [{ type: "timeseries" }],
		}),
	})
	const telemetry = fake.collection("memory_telemetry")
	const insertOne = telemetry.insertOne.bind(telemetry)
	const refused = vi.fn()
	vi.spyOn(telemetry, "insertOne").mockImplementation(async (doc, options) => {
		if (options?.session) {
			refused()
			throw Object.assign(
				new Error(
					"Cannot insert into a time-series collection in a multi-document transaction",
				),
				{ code: 263 },
			)
		}
		return insertOne(doc, options)
	})
	const manager = buildMockManager({
		db: fake.db,
		prefix: PREFIX,
		closed: false,
		memoryJobWorkerStopped: false,
		memoryJobWorkerId: "worker-1",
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
	const write = (count: number) =>
		manager.writeConversationEventsBatch(
			Array.from({ length: count }, (_, index) => ({
				role: "user" as const,
				body: `remember: @dana holds locker ${index} in #atlas`,
				sessionId: "s-1",
				timestamp: new Date(Date.UTC(2026, 0, 1, 9, index)),
			})),
		)
	return { fake, drain, write, refused }
}

const jobStates = (fake: ReturnType<typeof setup>["fake"]) =>
	fake.all("memory_jobs").map((job: Document) => job.status)

beforeEach(() => {
	vi.stubEnv("MEMONGO_EXTRACTION_LLM", "off")
	vi.stubEnv("MEMONGO_AUTO_CONSOLIDATION_MS", "0")
})

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

describe("extraction with a time-series telemetry collection", () => {
	it.each([1, 3])(
		"stores the facts and names of %i waiting message(s)",
		async (count) => {
			const { fake, drain, write, refused } = setup()
			await write(count)

			await drain()

			expect(refused).not.toHaveBeenCalled()
			expect(jobStates(fake)).toEqual(Array(count).fill("completed"))
			expect(fake.all("entities").length).toBeGreaterThan(0)
			expect(fake.all("structured_mem").length).toBeGreaterThan(0)
			expect(
				fake
					.all("projection_runs")
					.map((run) => run.projectionType)
					.filter((type) => type === "entities" || type === "relations"),
			).toHaveLength(2 * count)
		},
	)

	it("records the runs of a repaired 3.0.2 message", async () => {
		const { fake, refused } = setup()
		await fake.collection("events").insertOne({
			eventId: "m1",
			agentId: "agent-1",
			scope: "agent",
			scopeRef: "agent:agent-1",
			role: "user",
			body: "remember: @dana holds locker 7 in #atlas",
			timestamp: new Date("2026-01-01T09:00:00Z"),
			extractionJobPendingAt: new Date("2026-01-01T09:00:00Z"),
		})

		await new MongoDBManagerSyncOps({
			db: fake.db,
			prefix: PREFIX,
			agentId: "agent-1",
		} as never).repairExtractionOutbox()

		expect(refused).not.toHaveBeenCalled()
		expect(
			fake
				.all("projection_runs")
				.map((run) => [run.projectionType, run.status]),
		).toEqual([
			["chunks", "ok"],
			["entities", "ok"],
			["relations", "ok"],
		])
	})

	it("declares a job dead on its third failure", async () => {
		const { fake, drain, write } = setup()
		await write(1)
		vi.spyOn(fake.collection("entities"), "bulkWrite").mockRejectedValue(
			new Error("injected"),
		)

		for (let attempt = 0; attempt < 3; attempt++) {
			await drain()
			for (const job of fake.collection("memory_jobs").docs) {
				if (job.retryAt) job.retryAt = new Date(0)
			}
		}

		expect(fake.all("memory_jobs")[0]).toMatchObject({
			status: "failed",
			attempts: 3,
			error: "bulkWrite entity upserts failed",
		})
		expect(fake.all("memory_jobs")[0].deadLetterAt).toBeInstanceOf(Date)
	})
})
