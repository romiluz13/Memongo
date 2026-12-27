import type { Db } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("./mongodb-lane-coverage.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-lane-coverage.js")>()),
	getLaneCoverage: vi.fn().mockResolvedValue(null),
}))
vi.mock("./mongodb-schema.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-schema.js")>()),
	chunksCollection: vi.fn(() => ({})),
	structuredMemCollection: vi.fn(() => ({})),
}))
vi.mock("./mongodb-search.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-search.js")>()),
	mongoSearch: vi.fn(),
}))
vi.mock("./mongodb-structured-memory.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-structured-memory.js")>()),
	searchStructuredMemory: vi.fn(),
}))
vi.mock("./mongodb-retrieval-planner.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("./mongodb-retrieval-planner.js")>()
	return { ...actual, planRetrieval: vi.fn(actual.planRetrieval) }
})
vi.mock("./mongodb-search-lanes.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("./mongodb-search-lanes.js")>()
	return {
		...actual,
		extractRawWindowQueryTerms: vi.fn(actual.extractRawWindowQueryTerms),
		searchRawWindowEvents: vi.fn(),
	}
})

import { emptyLaneCoverage } from "./mongodb-lane-coverage.js"
import { getLaneCoverage } from "./mongodb-lane-coverage.js"
import { planRetrieval } from "./mongodb-retrieval-planner.js"
import { mongoSearch } from "./mongodb-search.js"
import { searchStructuredMemory } from "./mongodb-structured-memory.js"
import {
	extractRawWindowQueryTerms,
	searchRawWindowEvents,
} from "./mongodb-search-lanes.js"
import { MAX_SEARCH_QUERY_LENGTH } from "./mongodb-search-ranking.js"
import { searchV2 } from "./mongodb-search-v2.js"
import { emitTelemetry } from "./mongodb-telemetry.js"
import {
	DEFAULT_SEARCH_ADMISSION_BURST,
	resetSearchAdmissionForTests,
	tryConsumeSearchAdmission,
} from "./mongodb-search-admission.js"
import {
	getSearchBudgetSnapshot,
	runWithSearchBudget,
	tryConsumeSearchAggregation,
} from "./mongodb-search-budget.js"

import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"

const prefix = `${"alpha ".repeat(333)}al`
const longQuery = `${prefix} yesterday TAILMARK`
const boundedLongQuery = `${longQuery.slice(0, 500)}\n${longQuery.slice(-1499)}`
const context = {
	availablePaths: new Set<"raw-window">(["raw-window"]),
	searchOptions: { capabilities: HEALTHY_TEST_CAPABILITIES },
}

describe("shared-budget search input bounds", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(getLaneCoverage).mockResolvedValue(null)
		vi.stubEnv("MEMONGO_SEARCH_ADMISSION_RPM", "1")
		resetSearchAdmissionForTests(Date.now())
		// M2 T6: the raw-window $search charges one aggregation.
		vi.mocked(searchRawWindowEvents).mockImplementation(async () => {
			expect(tryConsumeSearchAggregation()).toBe(true)
			return []
		})
	})
	afterEach(() => {
		vi.unstubAllEnvs()
	})
	it("bounds planner and raw-window input without replacing the parent ledger", async () => {
		const { value, budget } = await runWithSearchBudget(
			{ maxAggregations: 5, maxEmbeds: 2 },
			async () => {
				expect(tryConsumeSearchAggregation()).toBe(true)
				const first = await searchV2(
					{} as Db,
					"test_",
					longQuery,
					"a1",
					context,
				)
				const second = await searchV2({} as Db, "test_", "today", "a1", context)
				expect(getSearchBudgetSnapshot()?.aggregations).toBe(3)
				return { first, second }
			},
		)
		expect(prefix).toHaveLength(MAX_SEARCH_QUERY_LENGTH)
		expect(boundedLongQuery).toHaveLength(MAX_SEARCH_QUERY_LENGTH)
		expect(value.first.metadata.budget?.aggregations).toBe(2)
		expect(value.second.metadata.budget?.aggregations).toBe(3)
		expect(budget.aggregations).toBe(3)
		expect(budget.maxAggregations).toBe(5)
		expect(vi.mocked(planRetrieval).mock.calls.map((call) => call[0])).toEqual([
			boundedLongQuery,
			"today",
		])
		expect(
			vi.mocked(extractRawWindowQueryTerms).mock.calls.map((call) => call[0]),
		).toEqual([boundedLongQuery, "today"])
	})
	it("uses parent admission and records one truncation for the oversized entry", async () => {
		for (let i = 0; i < DEFAULT_SEARCH_ADMISSION_BURST; i++)
			tryConsumeSearchAdmission()
		const { value } = await runWithSearchBudget(
			{ maxAggregations: 5, maxEmbeds: 2 },
			() => searchV2({} as Db, "test_", longQuery, "a1", context),
		)
		expect(value.metadata.throttled).toBeUndefined()
		expect(searchRawWindowEvents).toHaveBeenCalledTimes(1)
		expect(
			vi
				.mocked(emitTelemetry)
				.mock.calls.filter(
					(call) => call[2].meta.operation === "search-query-clamped",
				),
		).toHaveLength(1)
	})
	it.each(["today", prefix])(
		"preserves a bounded shared input (case %#)",
		async (query) => {
			await runWithSearchBudget({ maxAggregations: 5, maxEmbeds: 2 }, () =>
				searchV2({} as Db, "test_", query, "a1", context),
			)
			expect(vi.mocked(planRetrieval).mock.lastCall?.[0]).toBe(query)
			expect(vi.mocked(extractRawWindowQueryTerms).mock.lastCall?.[0]).toBe(
				query,
			)
			expect(
				vi
					.mocked(emitTelemetry)
					.mock.calls.some(
						(call) => call[2].meta.operation === "search-query-clamped",
					),
			).toBe(false)
		},
	)
})
