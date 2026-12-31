// What a user erase leaves behind for the job ops: it moves the gate's epoch
// while this process's worker may be busy, and finished jobs keep the old one.

import { describe, expect, it, vi } from "vitest"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { MongoDBManagerJobsOps } from "./mongodb-manager-jobs.js"

const gate = vi.hoisted(() => ({ epoch: 0 }))

vi.mock("./mongodb-write-fence.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-write-fence.js")>()),
	captureAdmissionToken: vi.fn(async ({ agentId }: { agentId: string }) => ({
		kind: "admission" as const,
		agentId,
		epoch: gate.epoch,
	})),
	readErasureGate: vi.fn(async () => ({ state: "open", epoch: gate.epoch })),
	withFencedWrite: vi.fn(
		async ({ fn }: { fn: (session: unknown) => unknown }) => fn(undefined),
	),
}))

const existing = vi.hoisted(() => ({ job: {} as Record<string, unknown> }))

vi.mock("./mongodb-memory-jobs.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-memory-jobs.js")>()),
	createMemoryJob: vi.fn(async () => {
		throw new Error("duplicate job")
	}),
	getMemoryJob: vi.fn(async () => existing.job),
}))

vi.mock("./mongodb-search-index-repair-loop.js", () => ({
	SearchIndexRepairLoop: class {
		startIfDue() {}
		async stop() {}
	},
}))

describe("job worker wake after the gate's epoch moved", () => {
	it("continues at the new epoch when a stale wake was already queued", async () => {
		const epochs: number[] = []
		let finishFirst = () => {}
		const host = {
			agentId: "agent-a",
			db: {},
			prefix: "test_",
			closed: false,
			memoryJobWorkerStopped: false,
			memoryJobWorkerActive: false,
			memoryJobWorkerGeneration: 0,
			memoryJobWorkerTimer: null,
			drainMemoryJobQueue: async (params: { admission: { epoch: number } }) => {
				epochs.push(params.admission.epoch)
				if (epochs.length === 1) {
					await new Promise<void>((resolve) => {
						finishFirst = resolve
					})
				}
			},
		} as unknown as MongoDBManagerHost
		const jobs = new MongoDBManagerJobsOps(host)
		host.wakeMemoryJobWorker = (admission, generation, timer) =>
			jobs.wakeMemoryJobWorker(admission, generation, timer)
		const before = { kind: "admission" as const, agentId: "agent-a", epoch: 0 }

		jobs.wakeMemoryJobWorker(before)
		await vi.waitFor(() => expect(epochs).toEqual([0]))
		// A write during the drain queues a wake; then the erase wakes.
		jobs.wakeMemoryJobWorker(before)
		gate.epoch = 1
		jobs.wakeMemoryJobWorker()
		finishFirst()

		await vi.waitFor(() => expect(epochs).toEqual([0, 1]))
		await jobs.stopMemoryJobWorker()
	})
})

describe("extract calls after the gate's epoch moved", () => {
	function scheduleAgainst(job: Record<string, unknown>) {
		gate.epoch = 1
		existing.job = job
		const host = {
			agentId: "agent-a",
			db: {},
			prefix: "test_",
			closed: false,
			memoryJobWorkerStopped: false,
			memoryJobOperationContexts: new Map(),
			isDuplicateKeyError: () => true,
			wakeMemoryJobWorker: () => {},
			startMemoryJobWorker: () => {},
		} as unknown as MongoDBManagerHost
		return new MongoDBManagerJobsOps(host).scheduleBackgroundExtraction("evt-1")
	}

	it("an extract call for a completed job of an older epoch answers scheduled:false", async () => {
		await expect(
			scheduleAgainst({ status: "completed", admissionEpoch: 0 }),
		).resolves.toEqual({ jobId: "extraction-evt-1", scheduled: false })
	})

	it("an unfinished job of an older epoch still conflicts", async () => {
		await expect(
			scheduleAgainst({ status: "pending", admissionEpoch: 0 }),
		).rejects.toMatchObject({ code: "ERASURE_GATE_CONFLICT" })
	})
})
