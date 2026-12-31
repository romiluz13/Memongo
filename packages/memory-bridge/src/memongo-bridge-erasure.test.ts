import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// C-003 tenant erasure bridge wiring: the bridge must select the manager for
// the AUTHORIZED agentId (never a body-smuggled one) and return the engine's
// per-collection receipt unchanged.

const deleteAllForAgent = vi.fn(async () => ({
	agentId: "agent-A",
	status: "complete",
	receipts: [
		{ collection: "events", deleted: 2 },
		{ collection: "chunks", deleted: 5 },
	],
	mutationId: "mut-1",
	completedAt: new Date("2026-08-15T00:00:00.000Z"),
}))

const eraseUser = vi.fn(async () => ({ status: "complete" }))

vi.mock("@memongo/memory-engine", () => ({
	getMemorySearchManager: vi.fn(async ({ agentId }: { agentId: string }) => ({
		manager: { agentId, deleteAllForAgent, eraseUser },
		error: null,
	})),
	closeAllMemorySearchManagers: vi.fn(),
}))

vi.mock("@memongo/memory-engine/internal", () => ({
	materializeBlocks: vi.fn(),
}))

vi.mock("./memory-config.js", () => ({
	resolveBridgeConfig: vi.fn(() => ({})),
}))

import { getMemorySearchManager } from "@memongo/memory-engine"
import {
	memongoBridgeDeleteAllForAgent,
	memongoBridgeEraseUser,
} from "./memongo-bridge.js"

describe("bridge tenant erasure (C-003)", () => {
	const prevAgentId = process.env.MEMONGO_AGENT_ID

	beforeEach(() => {
		delete process.env.MEMONGO_AGENT_ID
		deleteAllForAgent.mockClear()
		vi.mocked(getMemorySearchManager).mockClear()
	})

	it("delegates to the authorized agent's manager and returns the receipt", async () => {
		const receipt = await memongoBridgeDeleteAllForAgent({ agentId: "agent-A" })

		expect(vi.mocked(getMemorySearchManager)).toHaveBeenCalledWith(
			expect.objectContaining({ agentId: "agent-A" }),
		)
		expect(deleteAllForAgent).toHaveBeenCalledOnce()
		expect(receipt.status).toBe("complete")
		expect(receipt.receipts).toEqual([
			{ collection: "events", deleted: 2 },
			{ collection: "chunks", deleted: 5 },
		])
		expect(receipt.mutationId).toBe("mut-1")
	})

	it("erases the default partition when no agentId is given", async () => {
		await memongoBridgeDeleteAllForAgent({})

		expect(vi.mocked(getMemorySearchManager)).toHaveBeenCalledWith(
			expect.objectContaining({ agentId: "main" }),
		)
		expect(deleteAllForAgent).toHaveBeenCalledOnce()
	})

	it("propagates engine failures to the caller", async () => {
		deleteAllForAgent.mockRejectedValueOnce(new Error("wipe failed"))

		await expect(
			memongoBridgeDeleteAllForAgent({ agentId: "agent-A" }),
		).rejects.toThrow("wipe failed")
	})

	it("forwards a deliberate recovery takeover to the manager unchanged", async () => {
		// The literal is never translated at this layer — the manager (and
		// through it the engine) receives exactly { recovery: "takeover" }.
		await memongoBridgeDeleteAllForAgent({
			agentId: "agent-A",
			recovery: "takeover",
		})

		expect(deleteAllForAgent).toHaveBeenCalledOnce()
		expect(deleteAllForAgent).toHaveBeenCalledWith({ recovery: "takeover" })
	})

	it("passes no recovery intent when none is given", async () => {
		// Ordinary entry must never smuggle a takeover: the manager gets
		// undefined, so the engine sees a plain begin (typed 409 on an
		// active owner — never a silent replacement).
		await memongoBridgeDeleteAllForAgent({ agentId: "agent-A" })

		expect(deleteAllForAgent).toHaveBeenCalledWith(undefined)
	})

	afterEach(() => {
		process.env.MEMONGO_AGENT_ID = prevAgentId
	})
})

describe("bridge user erasure", () => {
	// A blank id would resolve to the default agent, and erase the user there.
	it.each(["", "  ", undefined])(
		"refuses the agentId %j before any manager is looked up",
		async (agentId) => {
			await expect(
				memongoBridgeEraseUser({ agentId: agentId as string, userId: "dana" }),
			).rejects.toThrow("agentId")
			expect(vi.mocked(getMemorySearchManager)).not.toHaveBeenCalled()
			expect(eraseUser).not.toHaveBeenCalled()
		},
	)

	it("asks the authorized agent's manager to erase the one user", async () => {
		vi.mocked(getMemorySearchManager).mockClear()

		const receipt = await memongoBridgeEraseUser({
			agentId: "agent-A",
			userId: "dana",
		})

		expect(vi.mocked(getMemorySearchManager)).toHaveBeenCalledWith(
			expect.objectContaining({ agentId: "agent-A" }),
		)
		expect(eraseUser).toHaveBeenCalledExactlyOnceWith("dana")
		expect(deleteAllForAgent).not.toHaveBeenCalled()
		expect(receipt.status).toBe("complete")
	})
})
