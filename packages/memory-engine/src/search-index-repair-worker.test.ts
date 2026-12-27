import { afterEach, describe, expect, it, vi } from "vitest"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { MongoDBManagerJobsOps } from "./mongodb-manager-jobs.js"
import {
	nextSearchIndexRepairAt,
	resolveSearchIndexRepairMs,
	SearchIndexRepairLoop,
} from "./mongodb-search-index-repair-loop.js"
import { repairSearchIndexes } from "./mongodb-search-index-repair.js"
import { withFencedWrite } from "./mongodb-write-fence.js"

const token = { kind: "admission" as const, agentId: "agent-1", epoch: 0 }

vi.mock("./mongodb-write-fence.js", async (original) => ({
	...(await original<typeof import("./mongodb-write-fence.js")>()),
	captureAdmissionToken: vi.fn(async () => token),
	readErasureGate: vi.fn(async () => ({ state: "open", epoch: 0 })),
	withFencedWrite: vi.fn(),
}))

vi.mock("./mongodb-search-index-repair.js", async (original) => {
	const module =
		await original<typeof import("./mongodb-search-index-repair.js")>()
	return { ...module, repairSearchIndexes: vi.fn(module.repairSearchIndexes) }
})

function worker() {
	const host = {
		db: { databaseName: "db" },
		prefix: "p_",
		agentId: "agent-1",
		requiredManifest: [],
		deploymentFacts: {},
		closed: false,
		memoryJobWorkerStopped: false,
		memoryJobWorkerPromise: Promise.resolve(),
		drainMemoryJobQueue: vi.fn(async () => {}),
	} as unknown as MongoDBManagerHost & { memoryJobWorkerPromise: Promise<void> }
	const jobs = new MongoDBManagerJobsOps(host)
	host.wakeMemoryJobWorker = (...args) => jobs.wakeMemoryJobWorker(...args)
	return { host, jobs }
}

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	vi.mocked(withFencedWrite).mockReset()
})

describe("search index repair in the job worker", () => {
	it("starts after a drain without holding the worker up, and close waits for it", async () => {
		let finish = () => {}
		vi.mocked(withFencedWrite).mockReturnValue(
			new Promise((resolve) => {
				finish = () => resolve({ busyUntil: new Date(Date.now() + 60_000) })
			}),
		)
		const { host, jobs } = worker()
		jobs.wakeMemoryJobWorker()
		await host.memoryJobWorkerPromise
		expect(withFencedWrite).toHaveBeenCalledTimes(1)
		expect(
			vi.mocked(host.drainMemoryJobQueue).mock.invocationCallOrder[0],
		).toBeLessThan(vi.mocked(withFencedWrite).mock.invocationCallOrder[0])

		let stopped = false
		const stop = jobs.stopMemoryJobWorker().then(() => {
			stopped = true
		})
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(stopped).toBe(false)
		finish()
		await stop
	})

	it("ends a run in progress on stop, and may start again at once", async () => {
		vi.mocked(withFencedWrite).mockResolvedValue({ tries: [], idleRuns: 0 })
		vi.mocked(repairSearchIndexes).mockImplementationOnce(
			({ signal }) =>
				new Promise((_, reject) =>
					signal?.addEventListener("abort", () => reject(signal.reason)),
				),
		)
		const loop = new SearchIndexRepairLoop(worker().host)
		loop.startIfDue(token)
		await vi.waitFor(() => expect(repairSearchIndexes).toHaveBeenCalled())
		await loop.stop()

		const calls = vi.mocked(withFencedWrite).mock.calls.length
		loop.startIfDue(token)
		expect(vi.mocked(withFencedWrite).mock.calls.length).toBe(calls + 1)
		await loop.stop()
	})

	it("looks at the stored due time only once until it has passed", async () => {
		vi.mocked(withFencedWrite).mockResolvedValue({
			busyUntil: new Date(Date.now() + 60_000),
		})
		const loop = new SearchIndexRepairLoop(worker().host)
		for (let i = 0; i < 3; i++) {
			loop.startIfDue(token)
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		expect(withFencedWrite).toHaveBeenCalledTimes(1)
	})

	it("runs one repair at a time in a process", async () => {
		vi.mocked(withFencedWrite).mockResolvedValue({ busyUntil: new Date() })
		new SearchIndexRepairLoop(worker().host).startIfDue(token)
		new SearchIndexRepairLoop(worker().host).startIfDue(token)
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(withFencedWrite).toHaveBeenCalledTimes(1)
	})

	it("is off when the interval is 0", async () => {
		vi.stubEnv("MEMONGO_SEARCH_INDEX_REPAIR_MS", "0")
		new SearchIndexRepairLoop(worker().host).startIfDue(token)
		expect(withFencedWrite).not.toHaveBeenCalled()
	})

	it("comes back for a failed row before the interval is over", () => {
		const hour = 3_600_000
		const at = (nextAt: number[]) =>
			nextSearchIndexRepairAt({
				tries: nextAt.map((time) => ({ nextAt: time })),
				intervalMs: 6 * hour,
				now: 0,
			})
		expect(at([])).toBe(6 * hour)
		expect(at([24 * hour, hour])).toBe(hour)
		expect(at([24 * hour])).toBe(6 * hour)
		// Due already, but the run just passed it over: do not spin.
		expect(at([-hour])).toBe(hour / 2)
	})

	it("reads the interval, and falls back to six hours", () => {
		const read = (value?: string) =>
			resolveSearchIndexRepairMs({ MEMONGO_SEARCH_INDEX_REPAIR_MS: value })
		expect([read("60000"), read("-1"), read("soon"), read()]).toEqual([
			60_000, 0, 21_600_000, 21_600_000,
		])
	})
})
