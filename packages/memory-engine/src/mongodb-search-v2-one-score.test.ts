import type { Db } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("./mongodb-lane-coverage.js", () => ({
	getLaneCoverage: vi.fn(async () => null),
}))
vi.mock("./mongodb-schema.js", async (original) => ({
	...(await original<typeof import("./mongodb-schema.js")>()),
	chunksCollection: vi.fn(() => ({})),
	structuredMemCollection: vi.fn(() => ({})),
	proceduresCollection: vi.fn(() => ({})),
	kbChunksCollection: vi.fn(() => ({})),
	kbCollection: vi.fn(() => ({})),
	memoryEvidenceCollection: vi.fn(() => ({})),
}))
vi.mock("./mongodb-search.js", async (original) => ({
	...(await original<typeof import("./mongodb-search.js")>()),
	mongoSearch: vi.fn(),
}))
vi.mock("./mongodb-structured-memory.js", async (original) => ({
	...(await original<typeof import("./mongodb-structured-memory.js")>()),
	searchStructuredMemory: vi.fn(),
}))
vi.mock("./mongodb-procedures.js", async (original) => ({
	...(await original<typeof import("./mongodb-procedures.js")>()),
	findExactProcedureMatches: vi.fn(async () => []),
	searchProcedures: vi.fn(),
}))
vi.mock("./mongodb-kb-search.js", async (original) => ({
	...(await original<typeof import("./mongodb-kb-search.js")>()),
	searchKB: vi.fn(),
}))
vi.mock("./mongodb-episodes.js", async (original) => ({
	...(await original<typeof import("./mongodb-episodes.js")>()),
	searchEpisodes: vi.fn(),
}))
vi.mock("./mongodb-graph.js", async (original) => ({
	...(await original<typeof import("./mongodb-graph.js")>()),
	searchEntitiesAutocomplete: vi.fn(async () => []),
	expandGraph: vi.fn(),
}))
vi.mock("./mongodb-search-lanes.js", async (original) => ({
	...(await original<typeof import("./mongodb-search-lanes.js")>()),
	searchConversationEvidenceEvents: vi.fn(async () => []),
	searchRawWindowEvents: vi.fn(async () => []),
	searchTemporalCoverageEvents: vi.fn(async () => []),
}))
vi.mock("./mongodb-session-turn-recall.js", async (original) => ({
	...(await original<typeof import("./mongodb-session-turn-recall.js")>()),
	recallSessionTurns: vi.fn(async () => []),
}))

import { searchEpisodes } from "./mongodb-episodes.js"
import { searchEntitiesAutocomplete } from "./mongodb-graph.js"
import { searchKB } from "./mongodb-kb-search.js"
import { getLaneCoverage } from "./mongodb-lane-coverage.js"
import { searchProcedures } from "./mongodb-procedures.js"
import type { RetrievalPath } from "./mongodb-retrieval-planner.js"
import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import {
	searchConversationEvidenceEvents,
	searchRawWindowEvents,
	searchTemporalCoverageEvents,
} from "./mongodb-search-lanes.js"
import { executeMongoSearchPlan } from "./mongodb-search-executor.js"
import { searchV2, type SearchV2Context } from "./mongodb-search-v2.js"
import { mongoSearch } from "./mongodb-search.js"
import { recallSessionTurns } from "./mongodb-session-turn-recall.js"
import { searchStructuredMemory } from "./mongodb-structured-memory.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"
import type { MemorySearchResult } from "./types.js"

const EVERY_PATH: RetrievalPath[] = [
	"active-critical",
	"procedural",
	"structured",
	"kb",
	"raw-window",
	"hybrid",
	"graph",
	"episodic",
]

const hit = (
	path: string,
	source: MemorySearchResult["source"],
	score: number,
): MemorySearchResult => ({
	path,
	canonicalId: path,
	startLine: 0,
	endLine: 0,
	score,
	snippet: path,
	source,
})
const turn = (id: string, score: number) =>
	hit(`events/${id}`, "conversation", score)

type StoredFact = MemorySearchResult & { type: string; salience: string }
const fact = (key: string, score: number, salience = "normal"): StoredFact => ({
	...hit(`structured:fact:${key}`, "structured", score),
	type: "fact",
	salience,
})
const doc = (name: string, score: number, source = "file") => ({
	...hit(`kb:${name}`, "reference", score),
	origin: source,
})

function store(data: {
	turns?: MemorySearchResult[]
	facts?: StoredFact[]
	procedures?: MemorySearchResult[]
	docs?: Array<MemorySearchResult & { origin: string }>
}) {
	vi.mocked(mongoSearch).mockResolvedValue(data.turns ?? [])
	vi.mocked(searchStructuredMemory).mockImplementation(
		async (_collection, _query, _vector, opts) =>
			(data.facts ?? [])
				.filter(
					(row) =>
						(!opts.filter?.type || row.type === opts.filter.type) &&
						(!opts.filter?.salience ||
							(opts.filter.salience as readonly string[]).includes(
								row.salience,
							)),
				)
				.slice(0, opts.maxResults),
	)
	vi.mocked(searchProcedures).mockResolvedValue(data.procedures ?? [])
	vi.mocked(searchKB).mockImplementation(
		async (_collection, _query, _vector, opts) =>
			(data.docs ?? [])
				.filter(
					(row) => !opts.filter?.source || row.origin === opts.filter.source,
				)
				.slice(0, opts.maxResults),
	)
}

function search(
	query: string,
	overrides: {
		paths?: RetrievalPath[]
		maxResults?: number
		searchOptions?: SearchV2Context["searchOptions"]
	} = {},
) {
	return searchV2({} as Db, "test_", query, "agent-1", {
		availablePaths: new Set(overrides.paths ?? EVERY_PATH),
		hasGraphData: true,
		hasEpisodes: true,
		maxResults: overrides.maxResults ?? 10,
		searchOptions: {
			capabilities: HEALTHY_TEST_CAPABILITIES,
			conversationEvidenceMode: "disabled",
			...overrides.searchOptions,
		},
	})
}

const paths = (result: { results: MemorySearchResult[] }) =>
	result.results.map((entry) => entry.path)

beforeEach(() => {
	vi.clearAllMocks()
	vi.stubEnv("MEMONGO_BENCHMARK_STRICT", "false")
	resetSearchAdmissionForTests(Date.now())
	vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
	vi.unstubAllEnvs()
})

describe("searchV2: every search reads turns, facts, procedures and documents", () => {
	it('returns the stored fact for "Where does Alice work"', async () => {
		store({ facts: [fact("alice-employer", 0.84)] })

		const result = await search("Where does Alice work")

		expect(paths(result)).toContain("structured:fact:alice-employer")
	})

	it('does not restrict "Who is my dentist" to one entity type', async () => {
		store({ facts: [fact("dentist", 0.84)] })

		const result = await search("Who is my dentist")

		expect(paths(result)).toContain("structured:fact:dentist")
	})

	it.each([
		"What is the refund window on annual plans?",
		"What does the manual say about refunds?",
	])("reaches documents for %s", async (query) => {
		store({ docs: [doc("refunds.md", 0.84)] })

		const result = await search(query)

		expect(paths(result)).toContain("kb:refunds.md")
	})
})

describe("searchV2: one score orders every kind", () => {
	it("keeps an unrelated high-salience fact below a better turn", async () => {
		store({
			turns: [turn("deploy", 0.82)],
			facts: [fact("lunch-order", 0.55, "high")],
		})

		const result = await search("what is the current deploy status")

		expect(paths(result)).toEqual([
			"events/deploy",
			"structured:fact:lunch-order",
		])
		expect(result.results.map((entry) => entry.score)).toEqual([0.82, 0.55])
	})

	it("reaches a fact from a Hebrew question and ranks it first", async () => {
		store({
			turns: [turn("weather", 0.61), turn("lunch", 0.58)],
			facts: [fact("alice-employer", 0.83)],
		})

		const result = await search("איפה אליס עובדת?")

		expect(paths(result)).toEqual([
			"structured:fact:alice-employer",
			"events/weather",
			"events/lunch",
		])
	})
})

describe("searchV2: at most 3 results that are not turns in the top 10", () => {
	const many = <T>(count: number, make: (index: number) => T): T[] =>
		Array.from({ length: count }, (_, index) => make(index))
	const turns = (count: number) =>
		many(count, (i) => turn(`t${i}`, 0.6 - i * 0.001))
	const facts = (count: number) =>
		many(count, (i) => fact(`f${i}`, 0.9 - i * 0.001))
	const others = (result: { results: MemorySearchResult[] }) =>
		result.results.filter((entry) => entry.source !== "conversation")

	it("holds facts and documents at 3 when turns can fill the rest", async () => {
		store({
			turns: turns(10),
			facts: facts(8),
			docs: many(4, (i) => doc(`d${i}`, 0.8 - i * 0.001)),
		})

		const result = await search("tell me about the billing service")

		expect(result.results).toHaveLength(10)
		expect(others(result).map((entry) => entry.path)).toEqual([
			"structured:fact:f0",
			"structured:fact:f1",
			"structured:fact:f2",
		])
	})

	it("holds only the top 10, and lets the next results follow by score", async () => {
		store({ turns: turns(10), facts: facts(8) })

		const result = await search("billing", { maxResults: 14 })

		expect(others({ results: result.results.slice(0, 10) })).toHaveLength(3)
		expect(paths(result).slice(10)).toEqual([
			"structured:fact:f3",
			"structured:fact:f4",
			"structured:fact:f5",
			"structured:fact:f6",
		])
	})

	it("fills the places turns cannot take, so a fact-only memory is not cut to 3", async () => {
		store({ turns: turns(1), facts: facts(8) })

		const result = await search("billing")

		expect(result.results).toHaveLength(9)
	})

	it("gives a caller who asks for documents only all of them, uncapped", async () => {
		store({ docs: many(12, (i) => doc(`d${i}`, 0.8 - i * 0.001)) })

		const result = await search("refunds", { paths: ["kb"] })

		expect(result.results).toHaveLength(10)
	})
})

describe("searchV2: lanes without a similarity score", () => {
	const episode = {
		episodeId: "e1",
		title: "Billing week",
		summary: "Billing was rebuilt",
		timeRange: { start: new Date(), end: new Date() },
		sourceEventCount: 4,
		sourceEventIds: ["a"],
	}
	beforeEach(() => {
		vi.mocked(searchEpisodes).mockResolvedValue([episode] as never)
	})

	it("does not read graph or episodes unless the caller asks, whatever the words", async () => {
		store({ turns: [turn("t1", 0.7)] })

		await search("summarize who Alice is connected to")

		expect(searchEpisodes).not.toHaveBeenCalled()
		expect(searchEntitiesAutocomplete).not.toHaveBeenCalled()
	})

	it("adds an asked-for episode lane to the four, below every similarity hit", async () => {
		store({
			turns: [turn("t1", 0.7)],
			facts: [fact("billing", 0.62)],
		})

		const result = await search("summarize the billing work", {
			searchOptions: { sourcePreference: ["conversation", "episodic"] },
		})

		expect(result.results.map((entry) => [entry.path, entry.score])).toEqual([
			["events/t1", 0.7],
			["structured:fact:billing", 0.62],
			["episode:e1", 0.5],
		])
		expect(searchStructuredMemory).toHaveBeenCalled()
		expect(searchKB).toHaveBeenCalled()
	})

	it("does not let the conversation-evidence lane outrank a similarity hit", async () => {
		store({ turns: [turn("t1", 0.7)] })
		vi.mocked(searchConversationEvidenceEvents).mockResolvedValue([
			turn("evidence", 0.99),
		])

		const result = await search("how many trips did I take", {
			searchOptions: { conversationEvidenceMode: "parallel" },
		})

		expect(paths(result)).toEqual(["events/t1", "events/evidence"])
	})

	it("does not let a recent-events hit outrank a similarity hit", async () => {
		store({ turns: [turn("t1", 0.7)] })
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			{
				eventId: "fresh",
				body: "deploy yesterday",
				role: "user",
				timestamp: new Date(),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		] as never)

		const result = await search("what did we deploy yesterday")

		expect(paths(result)).toEqual(["events/t1", "events/fresh"])
	})
})

describe("searchV2: a failed lane", () => {
	it("is reported, and the other lanes still answer", async () => {
		store({ facts: [fact("alice-employer", 0.84)] })
		vi.mocked(searchKB).mockRejectedValue(new Error("kb down"))

		const result = await search("Where does Alice work")

		expect(result.metadata.outcomeStatus).toBe("partial")
		expect(result.metadata.laneOutcomes).toContainEqual(
			expect.objectContaining({ lane: "kb", outcome: "failed" }),
		)
		expect(paths(result)).toContain("structured:fact:alice-employer")
	})
})

describe("searchV2: every score on the similarity scale", () => {
	it("keeps turn scores when two turn sub-lanes are merged", async () => {
		vi.stubEnv("MEMONGO_EVIDENCE_MIRROR_MODE", "enabled")
		store({ facts: [fact("alice-employer", 0.6)] })
		vi.mocked(mongoSearch)
			.mockResolvedValueOnce([turn("t1", 0.81), turn("t2", 0.55)])
			.mockResolvedValueOnce([turn("mirrored", 0.77), turn("t1", 0.79)])

		const result = await search("billing")

		expect(result.results.map((entry) => [entry.path, entry.score])).toEqual([
			["events/t1", 0.81],
			["events/mirrored", 0.77],
			["structured:fact:alice-employer", 0.6],
			["events/t2", 0.55],
		])
	})

	it.each([
		["facts", searchStructuredMemory],
		["procedures", searchProcedures],
	])("scores %s the text tier found like any text-only hit, not by raw BM25", async (_kind, lane) => {
		store({ turns: [turn("t1", 0.82)] })
		vi.mocked(lane).mockImplementation(
			async (_collection, _query, _vector, opts) => {
				opts.onTierOutcome?.({
					stage: "atlas-search",
					outcome: "ok",
					resultCount: 1,
				})
				return [hit("structured:fact:fresh", "structured", 6)]
			},
		)

		const result = await search("billing")

		// 0.5 + 0.25 * (1 - 0.5) * 6 / (6 + 2)
		expect(result.results.map((entry) => [entry.path, entry.score])).toEqual([
			["events/t1", 0.82],
			["structured:fact:fresh", 0.59375],
		])
	})
})

describe("searchV2: what a request asks for appears", () => {
	const strongTurns = Array.from({ length: 12 }, (_, i) =>
		turn(`t${i}`, 0.9 - i * 0.01),
	)
	const first = (count: number) =>
		strongTurns.slice(0, count).map((entry) => entry.path)
	const episodes = (count: number) =>
		Array.from({ length: count }, (_, i) => ({
			episodeId: `e${i + 1}`,
			title: "Billing week",
			summary: "Billing was rebuilt",
			timeRange: { start: new Date(), end: new Date() },
			sourceEventCount: 4,
			sourceEventIds: ["a"],
		}))
	const event = {
		eventId: "fresh",
		body: "deploy yesterday",
		role: "user",
		timestamp: new Date(),
		scope: "agent",
		scopeRef: "agent:agent-1",
	}
	const askEpisodes = (maxResults?: number) =>
		search("summarize the billing work", {
			...(maxResults ? { maxResults } : {}),
			searchOptions: { sourcePreference: ["conversation", "episodic"] },
		})

	beforeEach(() => {
		store({ turns: strongTurns })
		vi.mocked(searchEpisodes).mockResolvedValue([])
		vi.mocked(searchRawWindowEvents).mockResolvedValue([])
		vi.mocked(searchConversationEvidenceEvents).mockResolvedValue([])
	})

	it("keeps a place at the end for a named episode lane", async () => {
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const result = await askEpisodes()

		expect(paths(result)).toEqual([...first(9), "episode:e1"])
	})

	it("keeps a place for a recent-events hit of a time range", async () => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue([event] as never)

		const result = await search("what did we deploy yesterday")

		expect(paths(result)).toEqual([...first(9), "events/fresh"])
	})

	it("keeps a place for an exact-evidence hit", async () => {
		vi.mocked(searchConversationEvidenceEvents).mockResolvedValue([
			turn("evidence", 0.99),
		])

		const result = await search("how many trips did I take", {
			searchOptions: {
				conversationEvidenceMode: "parallel",
				needExactEvidence: true,
			},
		})

		expect(paths(result)).toEqual([...first(9), "events/evidence"])
	})

	it.each([
		[10, 3],
		[6, 2],
		[5, 1],
		[2, 1],
		[1, 0],
	])("keeps of %i places at most %i for such hits", async (maxResults, places) => {
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(5) as never)

		const result = await askEpisodes(maxResults)

		expect(paths(result)).toEqual([
			...first(maxResults - places),
			...["episode:e1", "episode:e2", "episode:e3"].slice(0, places),
		])
	})

	it("shares the places between the lanes that were asked for", async () => {
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(3) as never)
		vi.mocked(searchRawWindowEvents).mockResolvedValue([event] as never)

		const result = await search("what did we deploy yesterday", {
			searchOptions: { sourcePreference: ["conversation", "episodic"] },
		})

		expect(result.results).toHaveLength(10)
		expect(paths(result).slice(0, 7)).toEqual(first(7))
		expect(paths(result).slice(7)).toContain("events/fresh")
		expect(paths(result).slice(7)).toContain("episode:e1")
	})

	it("adds a requested hit outside the cap, and takes no fact from the top", async () => {
		store({
			turns: strongTurns,
			facts: [0.99, 0.98, 0.97].map((score) => fact(`f${score}`, score)),
		})
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const result = await askEpisodes()

		expect(paths(result)).toEqual([
			"structured:fact:f0.99",
			"structured:fact:f0.98",
			"structured:fact:f0.97",
			...first(6),
			"episode:e1",
		])
	})

	it("keeps the facts when three requested episodes take places", async () => {
		store({
			turns: strongTurns,
			facts: [0.99, 0.98, 0.97].map((score) => fact(`f${score}`, score)),
		})
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(3) as never)

		const result = await askEpisodes()

		expect(paths(result)).toEqual([
			"structured:fact:f0.99",
			"structured:fact:f0.98",
			"structured:fact:f0.97",
			...first(4),
			"episode:e1",
			"episode:e2",
			"episode:e3",
		])
	})

	// Turns under the id the recent-events lane gives the same event.
	const eventTurns = strongTurns.map((entry, i) => ({
		...entry,
		canonicalId: `event:t${i}`,
		timestamp: new Date(),
	}))
	const repeated = ["t0", "t1", "t2"].map((eventId) => ({ ...event, eventId }))

	it("gives the lane that shows nothing its place when another repeats the top turns", async () => {
		store({ turns: eventTurns })
		vi.mocked(searchRawWindowEvents).mockResolvedValue(repeated as never)
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const response = await executeMongoSearchPlan({
			request: {
				query: "summarize the billing work",
				searchConfig: { recipe: "temporal" },
			},
			availablePaths: new Set(EVERY_PATH),
			executePass: async ({ query, availablePaths, timeRange }) =>
				search(query, {
					paths: [...availablePaths],
					searchOptions: {
						sourcePreference: ["conversation", "episodic"],
						resolvedTimeRange: timeRange,
					},
				}),
		})

		expect(response.results.map((entry) => entry.path)).toEqual([
			...first(9),
			"episode:e1",
		])
	})

	it("does not cut the only hit of one lane to make room for another", async () => {
		store({ turns: eventTurns })
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			{ ...event, eventId: "t9" },
		] as never)
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const result = await search("what did we deploy yesterday", {
			searchOptions: { sourcePreference: ["conversation", "episodic"] },
		})

		expect(paths(result)).toEqual([...first(8), "events/t9", "episode:e1"])
	})

	it("keeps the best match when requested lanes need the other place", async () => {
		store({ turns: eventTurns })
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			{ ...event, eventId: "t1" },
		] as never)
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const result = await search("what did we deploy yesterday", {
			maxResults: 2,
			searchOptions: { sourcePreference: ["conversation", "episodic"] },
		})

		expect(paths(result)).toEqual(["events/t0", "episode:e1"])
	})

	it("returns the best match for a limit of 1", async () => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue([event] as never)

		const result = await search("what is the latest deploy target", {
			maxResults: 1,
		})

		expect(paths(result)).toEqual(["events/t0"])
	})

	it("hands no marker to an in-process caller", async () => {
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const direct = await askEpisodes()
		const detailed = await executeMongoSearchPlan({
			request: {
				query: "summarize the billing work",
				sourcePreference: ["conversation", "episodic"],
			},
			availablePaths: new Set(EVERY_PATH),
			executePass: async () => askEpisodes(),
		})

		for (const entry of [...direct.results, ...detailed.results]) {
			expect(Object.getOwnPropertySymbols(entry)).toEqual([])
		}
	})

	it("leaves a plain search unchanged when such a lane only happens to run", async () => {
		vi.mocked(searchConversationEvidenceEvents).mockResolvedValue([
			turn("evidence", 0.99),
		])

		const result = await search("how many trips did I take", {
			searchOptions: { conversationEvidenceMode: "parallel" },
		})

		expect(paths(result)).toEqual(first(10))
	})

	it("holds the place through the executor's own cut", async () => {
		vi.mocked(searchEpisodes).mockResolvedValue(episodes(1) as never)

		const response = await executeMongoSearchPlan({
			request: {
				query: "summarize the billing work",
				sourcePreference: ["conversation", "episodic"],
				maxResults: 6,
			},
			availablePaths: new Set(EVERY_PATH),
			// Wider than the request, as a second pass makes the pool.
			executePass: async () => askEpisodes(20),
		})

		expect(response.results).toHaveLength(6)
		expect(response.results.at(-1)?.path).toBe("episode:e1")
	})
})

describe("searchV2: with session turn recall", () => {
	const sessionTurn = (id: string, score: number) => ({
		...turn(id, score),
		sessionId: id,
	})
	const turns = Array.from({ length: 10 }, (_, i) =>
		sessionTurn(`t${i}`, 0.7 - i * 0.01),
	)
	beforeEach(() => {
		vi.mocked(searchEpisodes).mockResolvedValue([])
		vi.mocked(recallSessionTurns).mockResolvedValue([
			{
				...sessionTurn("recalled", 0.02),
				sessionId: "t0",
				provenance: { seedRank: 1, inSessionRank: 1 },
			},
		])
	})

	it("holds the cap when the merge cuts the list to maxResults", async () => {
		store({
			turns,
			facts: Array.from({ length: 9 }, (_, i) => fact(`f${i}`, 0.99 - i / 100)),
		})

		const result = await search("billing", {
			searchOptions: { sessionTurnRecall: true },
		})

		expect(result.results).toHaveLength(10)
		expect(
			paths(result).filter((path) => path.startsWith("structured:")),
		).toHaveLength(3)
	})

	it("keeps the requested place after the merge", async () => {
		store({
			turns: turns.map((entry, i) =>
				i === 9 ? { ...entry, sessionId: "t0" } : entry,
			),
		})
		vi.mocked(searchEpisodes).mockResolvedValue([
			{
				episodeId: "e1",
				title: "Billing week",
				summary: "Billing was rebuilt",
				timeRange: { start: new Date(), end: new Date() },
				sourceEventCount: 4,
				sourceEventIds: ["a"],
			},
		] as never)

		const result = await search("summarize the billing work", {
			searchOptions: {
				sessionTurnRecall: true,
				sourcePreference: ["conversation", "episodic"],
			},
		})

		expect(paths(result)).toContain("events/recalled")
		expect(paths(result).at(-1)).toBe("episode:e1")
	})
})

describe("executeMongoSearchPlan: a hit that two passes return", () => {
	it("keeps the higher score", async () => {
		const good = turn("t0", 0.9)
		const passes = [
			[
				good,
				{ ...fact("old", 0.6), state: "invalidated", validTo: new Date(0) },
			],
			[{ ...good, score: 0.5 }],
		]

		const response = await executeMongoSearchPlan({
			request: {
				query: "who is the owner of the deploy",
				searchMode: "agentic",
				needExactEvidence: false,
				maxPasses: 2,
			},
			availablePaths: new Set(EVERY_PATH),
			executePass: async ({ pass }) => ({
				results: passes[pass - 1] ?? [],
				metadata: {
					backend: "mongodb",
					plan: { paths: ["hybrid"], confidence: "high", reasoning: "" },
					pathsExecuted: ["hybrid"],
					resultsByPath: {},
				},
			}),
		})

		expect(response.metadata.passes).toHaveLength(2)
		expect(
			response.results.find((entry) => entry.path === "events/t0")?.score,
		).toBe(0.9)
	})
})

describe("searchV2: temporal coverage hits on the shared scale", () => {
	it("does not let a raw text score outrank a similarity hit", async () => {
		vi.stubEnv("MEMONGO_TEMPORAL_COVERAGE_MODE", "enabled")
		store({ facts: [fact("trips", 0.9)] })
		vi.mocked(searchTemporalCoverageEvents).mockResolvedValue([
			turn("covered", 6),
		])

		const result = await search("how many trips")

		// 0.5 + 0.25 * (1 - 0.5) * 6 / (6 + 2)
		expect(result.results.map((entry) => [entry.path, entry.score])).toEqual([
			["structured:fact:trips", 0.9],
			["events/covered", 0.59375],
		])
	})
})

describe("executeMongoSearchPlan: follow-up passes", () => {
	// A stale fact is what sends the executor to a follow-up pass.
	const stale = {
		...fact("old", 0.6),
		state: "invalidated",
		validTo: new Date(0),
	} as StoredFact
	const followUp = async (
		sourcePreference?: Array<"conversation" | "structured" | "graph">,
	) => {
		const passed: RetrievalPath[][] = []
		await executeMongoSearchPlan({
			request: {
				query: "who is the owner of the deploy for Alice",
				searchMode: "agentic",
				maxPasses: 2,
				...(sourcePreference ? { sourcePreference } : {}),
			},
			availablePaths: new Set(EVERY_PATH),
			executePass: async ({ availablePaths }) => {
				passed.push([...availablePaths])
				return {
					results: [stale],
					metadata: {
						backend: "mongodb",
						plan: { paths: ["structured"], confidence: "high", reasoning: "" },
						pathsExecuted: ["structured"],
						resultsByPath: {},
					},
				}
			},
		})
		return passed
	}

	it("does not hand graph to a follow-up the caller did not ask it of", async () => {
		const passed = await followUp()

		expect(passed).toHaveLength(2)
		expect(passed[1]).not.toContain("graph")
	})

	it("still lets a follow-up read a graph the caller named", async () => {
		const passed = await followUp(["conversation", "structured", "graph"])

		expect(passed[1]).toContain("graph")
	})
})

describe("searchV2: the plan does not call a lane it reads skipped", () => {
	it("keeps only the lanes that did not run in the skipped list", async () => {
		const empty = { hasData: false }
		vi.mocked(getLaneCoverage).mockResolvedValueOnce({
			lanes: { structured: empty, procedural: empty, graph: empty },
		} as never)
		store({ facts: [fact("alice-employer", 0.84)] })

		const { metadata } = await search("Where does Alice work", {
			searchOptions: { sourcePreference: ["conversation"] },
		})

		expect(metadata.pathsExecuted).toContain("structured")
		expect(metadata.plan.skippedLanes).toEqual(["graph"])
		expect(metadata.plan.reasoning).toContain("skipped empty lanes: graph")
		expect(metadata.plan.reasoning).not.toMatch(/structured|procedural/)
	})
})
