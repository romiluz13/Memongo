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

import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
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
})
