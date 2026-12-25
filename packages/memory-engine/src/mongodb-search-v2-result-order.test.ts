import type { Db } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("./mongodb-lane-coverage.js", () => ({
	getLaneCoverage: vi.fn(async () => ({
		agentId: "agent-1",
		updatedAt: new Date(),
		lanes: {},
	})),
}))
vi.mock("./mongodb-retrieval-planner.js", async (original) => ({
	...(await original<typeof import("./mongodb-retrieval-planner.js")>()),
	planRetrieval: vi.fn(() => ({
		paths: ["hybrid"],
		confidence: "high",
		reasoning: "owned fixture",
	})),
}))
vi.mock("./mongodb-schema.js", async (original) => ({
	...(await original<typeof import("./mongodb-schema.js")>()),
	chunksCollection: vi.fn(() => ({})),
}))
vi.mock("./mongodb-search.js", async (original) => ({
	...(await original<typeof import("./mongodb-search.js")>()),
	mongoSearch: vi.fn(),
}))
vi.mock("./mongodb-search-lanes.js", async (original) => ({
	...(await original<typeof import("./mongodb-search-lanes.js")>()),
	searchConversationEvidenceEvents: vi.fn(),
}))

import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import { searchConversationEvidenceEvents } from "./mongodb-search-lanes.js"
import { mongoSearch } from "./mongodb-search.js"
import { searchV2 } from "./mongodb-search-v2.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"
import type { MemorySearchResult } from "./types.js"

const turn = (
	sessionId: string,
	index: number,
	score: number,
): MemorySearchResult => ({
	path: `events/${sessionId}-${index}`,
	canonicalId: `event:${sessionId}-${index}`,
	sourceEventIds: [`${sessionId}-${index}`],
	sessionId,
	score,
	snippet: `turn ${index} of ${sessionId}`,
	source: "conversation",
	startLine: 0,
	endLine: 0,
})

beforeEach(() => {
	vi.stubEnv("MEMONGO_CONVERSATION_EVIDENCE_MODE", "disabled")
	resetSearchAdmissionForTests(Date.now())
})
afterEach(() => {
	vi.unstubAllEnvs()
})

describe("searchV2: result order", () => {
	it("keeps the two best turns of one session at ranks 1 and 2 for a how-many question", async () => {
		vi.mocked(mongoSearch).mockResolvedValue([
			turn("trips", 1, 0.95),
			turn("trips", 2, 0.93),
			turn("food", 1, 0.6),
			turn("work", 1, 0.55),
		])

		const result = await searchV2(
			{} as Db,
			"test_",
			"how many trips did I take",
			"agent-1",
			{
				availablePaths: new Set(["hybrid"]),
				searchOptions: {
					allowHybridBackstop: false,
					capabilities: HEALTHY_TEST_CAPABILITIES,
				},
			},
		)

		expect(result.results.map((entry) => entry.path)).toEqual([
			"events/trips-1",
			"events/trips-2",
			"events/food-1",
			"events/work-1",
		])
	})
	const searchWithEvidence = (query: string) => {
		vi.stubEnv("MEMONGO_CONVERSATION_EVIDENCE_MODE", "parallel")
		return searchV2({} as Db, "test_", query, "agent-1", {
			availablePaths: new Set(["hybrid"]),
			searchOptions: {
				allowHybridBackstop: false,
				capabilities: HEALTHY_TEST_CAPABILITIES,
			},
		})
	}

	it("puts a hit that outscores the conversation evidence above it", async () => {
		vi.mocked(searchConversationEvidenceEvents).mockResolvedValue(
			Array.from({ length: 5 }, (_, index) =>
				turn(`evidence${index}`, 1, 1.1 - index * 0.01),
			),
		)
		vi.mocked(mongoSearch).mockResolvedValue([
			{
				...turn("trips", 1, 0.95),
				snippet: "trips did I take: I took many trips",
			},
			turn("food", 1, 0.6),
		])

		const { results } = await searchWithEvidence("how many trips did I take")

		expect(results[0]?.path).toBe("events/trips-1")
		const scores = results.map((entry) => entry.score)
		expect(scores).toEqual(scores.toSorted((a, b) => b - a))
	})

	it("ranks the conversation evidence with the other lanes for any other question", async () => {
		vi.mocked(searchConversationEvidenceEvents).mockResolvedValue([
			turn("dog", 1, 1.1),
			turn("cat", 1, 1.09),
		])
		vi.mocked(mongoSearch).mockResolvedValue([
			turn("food", 1, 0.9),
			turn("dog", 1, 0.8),
		])

		const { results, metadata } = await searchWithEvidence("what breed is Rex")

		expect(results.map((entry) => entry.path)).toEqual([
			"events/dog-1",
			"events/food-1",
			"events/cat-1",
		])
		expect(metadata.resultsByPath["conversation-evidence"]).toBe(2)
	})

	it("reports a failure of that evidence and keeps the other lanes", async () => {
		vi.mocked(searchConversationEvidenceEvents).mockRejectedValue(
			new Error("search node down"),
		)
		vi.mocked(mongoSearch).mockResolvedValue([turn("food", 1, 0.9)])

		const { results, metadata } = await searchWithEvidence("what breed is Rex")

		expect(results.map((entry) => entry.path)).toEqual(["events/food-1"])
		expect(metadata.outcomeStatus).toBe("partial")
		expect(metadata.laneOutcomes).toContainEqual({
			lane: "conversation-evidence",
			stage: "lane",
			outcome: "failed",
			reason: "internal-error",
		})
	})
})
