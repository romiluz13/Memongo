import { expect, it, vi } from "vitest"
import * as bridge from "./memongo-bridge.js"

const manager = vi.hoisted(() => ({
	listLifecycleItems: vi.fn(async (_params: Record<string, unknown>) => ({
		items: [],
	})),
	close: async () => {},
}))
vi.mock("@memongo/memory-engine", async (importOriginal) => ({
	...(await importOriginal<typeof import("@memongo/memory-engine")>()),
	getMemorySearchManager: async () => ({ manager }),
}))

it("passes the owner, state and page to the manager", async () => {
	vi.stubEnv("MEMONGO_MONGODB_URI", "mongodb://127.0.0.1:1/unused")
	const page = {
		scope: "user" as const,
		scopeRef: "user:dana",
		state: "unconfirmed" as const,
		limit: 10,
		offset: 20,
	}

	expect(await bridge.memongoBridgeListLifecycleItems(page)).toEqual({
		items: [],
	})
	expect(manager.listLifecycleItems).toHaveBeenCalledWith(page)
	vi.unstubAllEnvs()
})
