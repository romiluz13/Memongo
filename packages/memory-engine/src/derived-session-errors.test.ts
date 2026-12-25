import type { ClientSession, Db } from "mongodb"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	persistPreparedDerivedMemoryPromotion,
	type PreparedDerivedMemoryPromotion,
} from "./mongodb-derived-memory.js"

const mocks = vi.hoisted(() => ({
	structured: vi.fn(),
	projection: vi.fn(),
}))
vi.mock("./mongodb-structured-memory.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-structured-memory.js")>()),
	writeStructuredMemory: mocks.structured,
}))
vi.mock("./mongodb-ops.js", () => ({ recordProjectionRun: mocks.projection }))
beforeEach(() => {
	vi.clearAllMocks()
	mocks.structured.mockResolvedValue({ upserted: true, id: "memory" })
	mocks.projection.mockResolvedValue("run")
})
const event = {
	eventId: "event1",
	agentId: "agent1",
	role: "user" as const,
	body: "remember this",
	timestamp: new Date(),
	scope: "agent" as const,
	scopeRef: "agent:agent1",
}
function fixture() {
	const structuredRead = vi.fn(async () => null)
	const db = {
		collection: () => ({ findOne: structuredRead }),
	} as unknown as Db
	const prepared: PreparedDerivedMemoryPromotion = {
		structuredCandidates: ["first", "second"].map((key) => ({
			agentId: "agent1",
			scope: "agent",
			scopeRef: "agent:agent1",
			type: "fact",
			key,
			value: key,
		})),
		promotionGuards: {
			"fact\0first": { kind: "immediate" },
			"fact\0second": { kind: "immediate" },
		},
	}
	const run = (session?: ClientSession) =>
		persistPreparedDerivedMemoryPromotion({
			db,
			prefix: "test_",
			session,
			embeddingMode: "automated",
			event,
			prepared,
		})
	return { run, structuredRead }
}
describe("derived promotion session errors", () => {
	it("rethrows the original structured failure before more session work", async () => {
		const { run, structuredRead } = fixture()
		const error = Object.assign(new Error("duplicate"), {
			code: 11000,
			errorLabels: [],
		})
		mocks.structured.mockRejectedValueOnce(error)
		await expect(run({} as ClientSession)).rejects.toBe(error)
		expect(mocks.structured).toHaveBeenCalledTimes(1)
		expect(structuredRead).toHaveBeenCalledTimes(1)
		expect(mocks.projection).not.toHaveBeenCalled()
	})
	it("keeps sessionless aggregation after a structured failure", async () => {
		const { run } = fixture()
		const error = Object.assign(new Error("original"), { code: 11000 })
		mocks.structured.mockRejectedValueOnce(error)
		await expect(run()).rejects.toBe(error)
		expect(mocks.structured).toHaveBeenCalledTimes(2)
		expect(mocks.projection).toHaveBeenCalledTimes(1)
		expect(mocks.projection.mock.calls[0][0].run.status).toBe("failed")
	})
	it("keeps successful session work and projections", async () => {
		const { run } = fixture()
		const session = {} as ClientSession
		await expect(run(session)).resolves.toMatchObject({
			structuredCreated: 2,
			skipped: false,
		})
		expect(mocks.structured).toHaveBeenCalledTimes(2)
		expect(mocks.projection).toHaveBeenCalledTimes(1)
		for (const [params] of mocks.projection.mock.calls)
			expect(params.session).toBe(session)
	})
})
