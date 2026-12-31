// A user erase moves the gate's epoch while this process's worker may be busy.
// The wake it sends afterwards carries no token, so the run that follows takes
// the current one; a token queued before the erase must not replace it.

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
