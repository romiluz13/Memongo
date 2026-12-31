// What the manager does around a user erase, which the erase itself cannot.

import { beforeEach, describe, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"

const steps = vi.hoisted(() => [] as string[])
vi.mock("./mongodb-user-erasure.js", () => ({
	eraseUser: vi.fn(async () => {
		steps.push("erase")
		return { status: "complete" }
	}),
}))

captureManagerPrototype(MongoDBMemoryManager)

beforeEach(() => {
	steps.length = 0
})

describe("MongoDBMemoryManager.eraseUser", () => {
	it("flushes the access counts, then erases, then wakes the job worker without a token", async () => {
		const wakeMemoryJobWorker = vi.fn(() => {
			steps.push("wake")
		})
		const manager = buildMockManager({
			db: {},
			prefix: "test_",
			agentId: "agent-a",
			accessTracker: {
				// A count still buffered after the erase would be written back.
				flush: async () => {
					await new Promise((resolve) => setImmediate(resolve))
					steps.push("flush")
				},
			},
			wakeMemoryJobWorker,
		})

		await expect(manager.eraseUser("dana")).resolves.toEqual({
			status: "complete",
		})

		expect(steps).toEqual(["flush", "erase", "wake"])
		// A token held here is of the epoch the erase moved away from.
		expect(wakeMemoryJobWorker).toHaveBeenCalledExactlyOnceWith()
	})
})
