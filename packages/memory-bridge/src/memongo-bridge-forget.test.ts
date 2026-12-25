import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as bridge from "./memongo-bridge.js"

const manager = vi.hoisted(() => ({
	forget: vi.fn(async (_params: Record<string, unknown>) => ({
		kind: "preview",
	})),
	retract: vi.fn(async (_params: Record<string, unknown>) => ({
		retracted: [],
		missing: [],
	})),
	close: async () => {},
}))
vi.mock("@memongo/memory-engine", async (importOriginal) => ({
	...(await importOriginal<typeof import("@memongo/memory-engine")>()),
	getMemorySearchManager: async () => ({ manager }),
}))

beforeEach(() => {
	vi.stubEnv("MEMONGO_MONGODB_URI", "mongodb://127.0.0.1:1/unused")
	vi.stubEnv("MEMONGO_DEFAULT_SCOPE", "")
	manager.forget.mockClear()
	manager.retract.mockClear()
})
afterEach(() => vi.unstubAllEnvs())

const owner = { scope: "user" as const, scopeRef: "user:dana" }

describe("forget and retract through the bridge", () => {
	it("passes the owner, ids and token to the manager", async () => {
		await bridge.memongoBridgeForget({
			...owner,
			ids: ["events/1"],
			token: "t",
		})

		expect(manager.forget).toHaveBeenCalledWith({
			...owner,
			ids: ["events/1"],
			token: "t",
		})
	})

	it("previews when no token is passed", async () => {
		await bridge.memongoBridgeForget({ ...owner, ids: ["events/1"] })

		expect(manager.forget.mock.calls[0]?.[0].token).toBeUndefined()
	})

	it("leaves an unnamed scope for the manager to resolve as a write does", async () => {
		vi.stubEnv("MEMONGO_DEFAULT_SCOPE", "workspace")
		await bridge.memongoBridgeForget({ ids: ["events/1"] })
		await bridge.memongoBridgeRetract({ ids: ["events/1"] })

		expect(manager.forget.mock.calls[0]?.[0].scope).toBeUndefined()
		expect(manager.retract.mock.calls[0]?.[0].scope).toBeUndefined()
	})
})
