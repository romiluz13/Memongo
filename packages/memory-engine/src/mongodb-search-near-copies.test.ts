import * as fc from "fast-check"
import { holdsData } from "./test-helpers/holds-data.js"
import type { Collection, Db, Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("./mongodb-lane-coverage.js", () => ({
	getLaneCoverage: vi.fn().mockResolvedValue(null),
}))
vi.mock("./mongodb-search-lanes.js", async (original) => ({
	...(await original<typeof import("./mongodb-search-lanes.js")>()),
	searchRawWindowEvents: vi.fn(),
}))
vi.mock("./mongodb-structured-memory.js", async (original) => ({
	...(await original<typeof import("./mongodb-structured-memory.js")>()),
	searchStructuredMemory: vi.fn(),
}))

import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import { executeMongoSearchPlan } from "./mongodb-search-executor.js"
import type { RetrievalPath } from "./mongodb-retrieval-planner.js"
import { searchV2, type SearchV2Context } from "./mongodb-search-v2.js"
import { mongoSearch } from "./mongodb-search.js"
import { searchRawWindowEvents } from "./mongodb-search-lanes.js"
import { searchStructuredMemory } from "./mongodb-structured-memory.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"
import type { MemorySearchRequest, MemorySearchResult } from "./types.js"

const words = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, index) => `${prefix}${index}`)

/** A page of 120 words, or a later version of it with `changed` words replaced. */
const page = (name: string, changed = 0, version = "") =>
	[
		...words(name, 120 - changed),
		...words(`${name}${version}new`, changed),
	].join(" ")

const chunk = (id: string, text: string, score: number): Document => ({
	path: `events/${id}`,
	canonicalId: `event:${id}`,
	startLine: 0,
	endLine: 0,
	source: "conversation",
	text,
	score,
})

/** Answers like the server: the stored list in score order, cut at `$limit`. */
function chunksOf(docs: Document[]) {
	const pipelines: Document[][] = []
	const collection = {
		...holdsData,
		estimatedDocumentCount: async () => 2000,
		aggregate: (pipeline: Document[]) => {
			pipelines.push(pipeline)
			const limit = pipeline.find((stage) => stage.$limit != null)?.$limit
			return { toArray: async () => docs.slice(0, limit) }
		},
	} as unknown as Collection
	return { collection, pipelines }
}

const lane = (
	docs: Document[],
	overrides: Partial<Parameters<typeof mongoSearch>[3]> = {},
	{ collection } = chunksOf(docs),
) =>
	mongoSearch(collection, "invoice total", null, {
		maxResults: 3,
		minScore: 0,
		fusionMethod: "scoreFusion",
		vectorIndexName: "t_chunks_vector",
		textIndexName: "t_chunks_text",
		...overrides,
	})

const ids = (results: Array<{ path: string }>) =>
	results.map((result) => result.path.replace("events/", ""))

beforeEach(() => {
	vi.stubEnv("MEMONGO_BENCHMARK_STRICT", "false")
	vi.stubEnv("MEMONGO_SCORING_ABLATION", "")
	resetSearchAdmissionForTests(Date.now())
	vi.mocked(searchRawWindowEvents).mockResolvedValue([])
	vi.mocked(searchStructuredMemory).mockResolvedValue([])
})
afterEach(() => {
	vi.unstubAllEnvs()
})

// 10 of 120 words differ: 110 shared of 130 in both, 85%.
const invoice = [
	chunk("invoice", page("invoice"), 0.9),
	chunk("invoice-v2", page("invoice", 10, "b"), 0.89),
	chunk("invoice-v3", page("invoice", 10, "c"), 0.88),
]
const others = [
	chunk("orders", page("orders"), 0.7),
	chunk("stock", page("stock"), 0.6),
	chunk("staff", page("staff"), 0.5),
]

describe("chunk lane: hits past the cut", () => {
	const docs = [...invoice, ...others]
	const laneWithSpare = async (
		overrides: Partial<Parameters<typeof mongoSearch>[3]> = {},
	) => {
		const stored = chunksOf(docs)
		const spare: string[] = []
		const results = await lane(
			docs,
			{ onSpareHits: (hits) => spare.push(...ids(hits)), ...overrides },
			stored,
		)
		return { cut: ids(results), spare, limit: stored.pipelines[0]?.[1] }
	}

	it("are handed over beside an unchanged cut", async () => {
		expect(await laneWithSpare()).toEqual({
			cut: ["invoice", "invoice-v2", "invoice-v3"],
			spare: ["orders", "stock", "staff"],
			limit: { $limit: 80 },
		})
	})

	it("start after the summed size when a bridge lane shares the cut", async () => {
		const { cut, spare } = await laneWithSpare({
			maxResults: 2,
			sibling: { filter: { agentId: "agent-1" }, maxResults: 2 },
		})

		expect(cut).toEqual(["invoice", "invoice-v2", "invoice-v3", "orders"])
		expect(spare).toEqual(["stock", "staff"])
	})

	it("are not read when the rule is turned off or nobody takes them", async () => {
		expect((await laneWithSpare({ onSpareHits: undefined })).limit).toEqual({
			$limit: 3,
		})
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "classification-mmr, near-copies")
		expect((await laneWithSpare()).limit).toEqual({ $limit: 3 })
	})
})

const lastWeek = () => ({
	start: new Date(Date.now() - 7 * 86_400_000),
	end: new Date(),
})
// One time for all: a millisecond between two events would order them.
const now = new Date()
const recentEvent = (eventId: string, body: string) => ({
	eventId,
	body,
	role: "user" as const,
	timestamp: now,
	scope: "agent" as const,
	scopeRef: "agent:agent-1",
})

type SearchOptions = {
	maxResults?: number
	paths?: RetrievalPath[]
	options?: SearchV2Context["searchOptions"]
}
const search = (
	docs: Document[],
	{ maxResults = 10, paths = ["hybrid"], options = {} }: SearchOptions = {},
) =>
	searchV2(
		{ collection: () => chunksOf(docs).collection } as unknown as Db,
		"t_",
		"invoice total",
		"agent-1",
		{
			availablePaths: new Set(paths),
			maxResults,
			searchOptions: {
				capabilities: HEALTHY_TEST_CAPABILITIES,
				conversationEvidenceMode: "disabled",
				...options,
			},
		},
	)

describe("searchV2: near-copies of a long text in a short list", () => {
	const top3 = async (
		docs: Document[],
		options?: SearchV2Context["searchOptions"],
	) => {
		const { results } = await search(docs, { maxResults: 3, options })
		return results
	}

	it("give their places to texts that say something else", async () => {
		const results = await top3([...invoice, ...others])

		expect(ids(results)).toEqual(["invoice", "orders", "stock"])
		expect(results.map((result) => result.score)).toEqual([0.9, 0.7, 0.6])
	})

	it("fill the list when too few distinct texts are left", async () => {
		const results = await top3([...invoice, ...others.slice(0, 1)])

		expect(ids(results)).toEqual(["invoice", "orders", "invoice-v2"])
	})

	it("give up their places under rankFusion too", async () => {
		const ranked = [...invoice, ...others].map((doc, index) => ({
			...doc,
			score: 1 / (61 + index),
		}))

		const results = await top3(ranked, { fusionMethod: "rankFusion" })

		expect(ids(results)).toEqual(["invoice", "orders", "stock"])
	})

	it("start at 100 distinct words", async () => {
		const repeat = (count: number) => [
			chunk("first", words("w", count).join(" "), 0.9),
			chunk("again", words("w", count).join(" "), 0.8),
			chunk("other", page("other"), 0.7),
		]

		expect(ids(await top3(repeat(99)))).toEqual(["first", "again", "other"])
		expect(ids(await top3(repeat(100)))).toEqual(["first", "other", "again"])
	})

	it("share at least 70% of the words of both texts together", async () => {
		const pair = (changed: number) => [
			chunk("first", page("w"), 0.9),
			chunk("second", page("w", changed), 0.8),
			chunk("other", page("other"), 0.7),
		]

		// 99 shared of 141 is 70.2%; 98 shared of 142 is 69.0%.
		expect(ids(await top3(pair(21)))).toEqual(["first", "other", "second"])
		expect(ids(await top3(pair(22)))).toEqual(["first", "second", "other"])
	})

	it("are compared with kept texts only, not with other near-copies", async () => {
		const window = (start: number) =>
			words("w", 150)
				.slice(start, start + 120)
				.join(" ")

		// Each version shares 78% with the one before, the third 60% with the first.
		const results = await top3([
			chunk("v1", window(0), 0.9),
			chunk("v2", window(15), 0.8),
			chunk("v3", window(30), 0.7),
		])

		expect(ids(results)).toEqual(["v1", "v3", "v2"])
	})
})

describe("searchV2: near-copies when there is room for all", () => {
	it("follow every distinct turn and keep their scores", async () => {
		const { results } = await search([...invoice, ...others])

		expect(results.map((result) => [ids([result])[0], result.score])).toEqual([
			["invoice", 0.9],
			["orders", 0.7],
			["stock", 0.6],
			["staff", 0.5],
			["invoice-v2", 0.89],
			["invoice-v3", 0.88],
		])
	})

	it("leave a memory file that repeats a turn in its place", async () => {
		const { results } = await search([
			chunk("invoice", page("invoice"), 0.9),
			{ ...chunk("notes.md", page("invoice"), 0.89), source: "memory" },
			...others,
		])

		expect(ids(results).slice(0, 3)).toEqual(["invoice", "notes.md", "orders"])
	})

	it("stay in score order when the rule is turned off", async () => {
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")

		const { results } = await search([...invoice, ...others])

		expect(ids(results).slice(0, 3)).toEqual([
			"invoice",
			"invoice-v2",
			"invoice-v3",
		])
	})
})

const many = (count: number, make: (index: number) => Document) =>
	Array.from({ length: count }, (_, index) => make(index))
const invoices = (count: number) =>
	many(count, (i) =>
		chunk(`invoice${i}`, page("invoice", 5, `v${i}x`), 0.9 - i * 0.001),
	)
const files = (count: number) =>
	many(count, (i) => ({
		...chunk(`file${i}`, `file ${i}`, 0.5 - i * 0.001),
		source: "memory",
	}))
const notes = (count: number) =>
	many(count, (i) => chunk(`note${i}`, `note ${i}`, 0.3 - i * 0.001))

const detailed = (
	docs: Document[],
	request: Partial<MemorySearchRequest> = {},
	options: SearchOptions = { maxResults: request.maxResults },
) =>
	executeMongoSearchPlan({
		request: {
			query: "invoice total",
			searchMode: "direct",
			maxResults: 10,
			...request,
		},
		availablePaths: new Set(options.paths ?? (["hybrid"] as const)),
		executePass: () => search(docs, options),
	})

describe("results of other kinds do not move when near-copies are replaced", () => {
	it("in searchV2, when a low-scored turn takes a near-copy's place", async () => {
		const { results } = await search(
			[...invoices(2), ...files(1), ...notes(2)],
			{ maxResults: 3 },
		)

		expect(ids(results)).toEqual(["invoice0", "note0", "file0"])
	})

	it("in a workspace, where memory files share the lane", async () => {
		const { results } = await search([
			...invoices(3),
			...files(12),
			...notes(6),
		])

		expect(ids(results)).toEqual([
			"invoice0",
			"note0",
			"note1",
			...files(7).map((file) => file.path.replace("events/", "")),
		])
	})

	it("in searchV2, where lower-ranked facts do not climb into a long list", async () => {
		vi.mocked(searchStructuredMemory).mockResolvedValue(
			Array.from({ length: 10 }, (_, i) => ({
				path: `structured:fact:f${i}`,
				canonicalId: `structured:fact:f${i}`,
				startLine: 0,
				endLine: 0,
				source: "structured" as const,
				snippet: `fact ${i}`,
				score: 0.6,
			})),
		)

		const { results } = await search([...invoices(20), ...notes(30)], {
			maxResults: 20,
			paths: ["hybrid", "structured"],
		})

		expect(ids(results.filter((hit) => hit.source === "structured"))).toEqual(
			[],
		)
		expect(ids(results).slice(0, 3)).toEqual(["invoice0", "note0", "note1"])
	})

	it("in search-detailed, where lower-ranked files do not climb into a long list", async () => {
		const { results } = await detailed(
			[...invoices(20), ...files(10), ...notes(30)],
			{ maxResults: 20 },
		)

		expect(ids(results.filter((hit) => hit.source === "reference"))).toEqual([])
		expect(ids(results)[0]).toBe("invoice0")
		expect(ids(results)).toContain("note18")
	})
})

describe("any mix of near-copies, short turns, files and recent events", () => {
	const kinds = fc.constantFrom("copy", "copy", "note", "file")
	const mix = fc.oneof(
		fc.array(kinds, { minLength: 1, maxLength: 12, size: "max" }),
		fc.array(kinds, { minLength: 1, maxLength: 90, size: "max" }),
	)
	// Few, so that a requested lane often has one served hit or none.
	const recent = fc.uniqueArray(fc.nat(11), { maxLength: 3 })
	const textOf = (kind: string, i: number) =>
		kind === "copy" ? page("invoice", 5, `v${i}x`) : `${kind} ${i}`
	const store = (items: string[], recentAt: number[]) => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue(
			items.flatMap((kind, i) =>
				recentAt.includes(i) && kind !== "file"
					? [recentEvent(`${kind}${i}`, textOf(kind, i))]
					: [],
			),
		)
		return items.map((kind, i) => ({
			...chunk(`${kind}${i}`, textOf(kind, i), 0.9 - i * 0.005),
			source: kind === "file" ? "memory" : "conversation",
		}))
	}
	const compared = (results: MemorySearchResult[]) => ({
		places: results.map((hit) =>
			hit.source === "conversation" ? "turn" : hit.path,
		),
		notes: ids(results).filter((id) => id.startsWith("note")),
	})

	it.each([
		["searchV2", search],
		[
			"search-detailed",
			(docs: Document[], opts: SearchOptions) =>
				detailed(docs, { maxResults: opts.maxResults }, opts),
		],
	])(
		"%s keeps files in place and loses or reorders no distinct turn",
		async (_name, run) => {
			await fc.assert(
				fc.asyncProperty(
					mix,
					fc.integer({ min: 1, max: 30 }),
					recent,
					async (items, maxResults, recentAt) => {
						resetSearchAdmissionForTests(Date.now())
						const docs = store(items, recentAt)
						const opts: SearchOptions = {
							maxResults,
							...(recentAt.length > 0
								? {
										paths: ["hybrid", "raw-window"],
										options: { timeRange: { preset: "last-7d" } },
									}
								: {}),
						}
						vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")
						const without = compared((await run(docs, opts)).results)
						vi.stubEnv("MEMONGO_SCORING_ABLATION", "")
						const { results } = await run(docs, opts)
						const withRule = compared(results)

						expect(withRule.places).toEqual(without.places)
						expect(withRule.notes.slice(0, without.notes.length)).toEqual(
							without.notes,
						)
						expect(new Set(ids(results)).size).toBe(results.length)
					},
				),
				{ numRuns: 300 },
			)
		},
	)
})

describe("search-detailed: a request that filters results", () => {
	const plain = notes(12)

	it("still finds the user's own text behind an assistant's near-copy", async () => {
		const [rewrite, original] = invoices(2)
		const { results } = await detailed(
			[
				{ ...rewrite, role: "assistant" },
				{ ...original, role: "user" },
				...plain.map((doc) => ({ ...doc, role: "assistant" })),
			],
			{ needExactEvidence: true },
		)

		expect(ids(results)).toEqual(["invoice1"])
	})

	it("still finds this conversation's text behind a near-copy from another", async () => {
		const [elsewhere, here] = invoices(2)
		const { results } = await detailed(
			[
				{ ...elsewhere, sessionId: "s1" },
				{ ...here, sessionId: "s2" },
				...plain.map((doc) => ({ ...doc, sessionId: "s1" })),
			],
			{ conversationScope: { sessionKey: "s2" } },
		)

		expect(ids(results)).toEqual(["invoice1"])
	})

	it("still finds the text of that month behind a near-copy from another", async () => {
		const [later, inRange] = invoices(2)
		const { results } = await detailed(
			[
				{ ...later, timestamp: new Date("2026-05-10") },
				{ ...inRange, timestamp: new Date("2026-03-10") },
				...plain.map((doc) => ({ ...doc, timestamp: new Date("2026-05-10") })),
			],
			{ timeRange: { start: "2026-03-01", end: "2026-03-31" } },
		)

		expect(ids(results)).toEqual(["invoice1"])
	})

	it("keeps the order it had without the rule", async () => {
		const docs = [...invoices(3), ...notes(12)].map((doc) => ({
			...doc,
			role: "user",
		}))
		const request = { needExactEvidence: true, maxResults: 5 }
		const withRule = await detailed(docs, request)
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")
		const without = await detailed(docs, request)

		expect(ids(withRule.results).slice(0, 3)).toEqual([
			"invoice0",
			"invoice1",
			"invoice2",
		])
		expect(ids(withRule.results)).toEqual(ids(without.results))
	})
})

describe("near-copies among recent events a time range asks for", () => {
	const timed: SearchOptions = {
		maxResults: 6,
		paths: ["hybrid", "raw-window"],
		options: { timeRange: { preset: "last-7d" } },
	}

	it("do not come back in the place of a file or a distinct turn", async () => {
		const [original, copy] = invoices(2)
		const [n1, n2, n3, n4] = notes(4).map((doc, i) => ({
			...doc,
			score: 0.8 - i * 0.01,
		}))
		const [f1, f2] = files(2).map((doc, i) => ({
			...doc,
			score: 0.775 - i * 0.001,
		}))
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			recentEvent("invoice1", copy?.text),
		])
		const docs = [original, copy, n1, n2, n3, f1, f2, n4] as Document[]

		const { results } = await search(docs, timed)

		// The only recent event asked for keeps its place, near-copy or not.
		expect(ids(results)).toEqual([
			"invoice0",
			"invoice1",
			"note0",
			"note1",
			"note2",
			"file0",
		])
	})

	it("are replaced by the best turn, also when it is a recent event itself", async () => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			recentEvent("invoice0", page("invoice", 5, "v0x")),
			recentEvent("best", "best one"),
		])

		const { results } = await search(
			[
				...invoices(3),
				chunk("best", "best one", 0.8),
				chunk("mid", "mid one", 0.6),
			],
			{ ...timed, maxResults: 3 },
		)

		expect(results.map((hit) => [ids([hit])[0], hit.score])).toEqual([
			["invoice0", 0.9],
			["best", 0.8],
			["mid", 0.6],
		])
	})
})

describe("search-detailed: the turns that stay", () => {
	it("keep their order when a new turn joins them", async () => {
		const old = { timestamp: new Date("2020-01-01") }
		const fresh = { timestamp: new Date() }
		const docs = [
			{ ...chunk("old", page("invoice", 5, "a"), 0.8), ...old },
			{ ...chunk("old-copy", page("invoice", 5, "b"), 0.795), ...old },
			{ ...chunk("fresh", "a fresh one", 0.79), ...fresh },
			{ ...chunk("extra", "an extra one", 0.6), ...fresh },
		]
		const withRule = await detailed(docs, { maxResults: 3 })
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")
		const without = await detailed(docs, { maxResults: 3 })

		const order = ids(without.results).filter((id) => id !== "old-copy")
		expect(ids(withRule.results)).toEqual([...order, "extra"])
	})
})

describe("search-detailed: a turn that replaces a near-copy", () => {
	const fact = (score: number) =>
		vi.mocked(searchStructuredMemory).mockResolvedValue([
			{
				path: "structured:fact:total",
				canonicalId: "structured:fact:total",
				startLine: 0,
				endLine: 0,
				source: "structured" as const,
				snippet: "a fact",
				score,
			},
		])
	const withFacts = (maxResults: number): SearchOptions => ({
		maxResults,
		paths: ["hybrid", "structured"],
	})
	const docs = [
		...invoices(2),
		chunk("other", "another one", 0.6),
		chunk("last", "a last one", 0.4),
	]

	it("is the one search-detailed would rank next, not a stale one with a higher score", async () => {
		const today = { timestamp: now }
		const longAgo = { timestamp: new Date(now.getTime() - 300 * 86_400_000) }
		const [original, copy] = invoices(2)
		const stored = [
			{ ...original, ...today },
			{ ...copy, ...today },
			{ ...chunk("stale", "an old answer", 0.8), ...longAgo },
			{ ...chunk("fresh", "a new answer", 0.79), ...today },
		]

		const { results } = await detailed(stored, { maxResults: 2 })
		const plain = await search(stored, { maxResults: 2 })

		expect(ids(results)).toEqual(["invoice0", "fresh"])
		expect(ids(plain.results)).toEqual(["invoice0", "stale"])
	})

	it("has its score on the same scale as the others", async () => {
		fact(2)
		const { results } = await detailed(docs, { maxResults: 3 }, withFacts(3))

		// The fact's 2.0 becomes 1, so every score is halved.
		expect(results.find((hit) => ids([hit])[0] === "other")?.score).toBe(0.3)
	})

	it("keeps its higher score when it is also a recent event", async () => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			recentEvent("invoice0", page("invoice", 5, "v0x")),
			recentEvent("both", "found twice"),
		])
		const { results } = await detailed(
			[...invoices(2), chunk("both", "found twice", 0.51)],
			{ maxResults: 2 },
			{
				maxResults: 2,
				paths: ["hybrid", "raw-window"],
				options: { resolvedTimeRange: lastWeek() },
			},
		)

		expect(results.map((hit) => [ids([hit])[0], hit.score])).toEqual([
			["invoice0", 0.9],
			["both", 0.51],
		])
	})

	it("is not trusted more for a fact that was not served", async () => {
		fact(0.5)
		const { results } = await detailed(docs, { maxResults: 2 }, withFacts(2))

		expect(
			results.map((hit) => [ids([hit])[0], hit.trust?.sourceDiversity]),
		).toEqual([
			["invoice0", "single"],
			["other", "single"],
		])
	})

	it("can come from any pass", async () => {
		const found = [
			chunk("first-pass", "found first", 0.7),
			chunk("second-pass", "found second", 0.6),
		]
		// A stale answer to a question about the current state gets a second pass.
		const stale = (doc?: Document) => ({
			...doc,
			timestamp: new Date("2020-01-01"),
		})
		const { results, metadata } = await executeMongoSearchPlan({
			request: {
				query: "invoice status",
				searchMode: "agentic",
				maxPasses: 2,
				maxResults: 3,
			},
			availablePaths: new Set(["hybrid", "structured"] as const),
			executePass: ({ pass }) =>
				search([...invoices(3), found[pass - 1]].map(stale), {
					maxResults: 3,
				}),
		})

		expect(metadata.passes).toHaveLength(2)
		expect(ids(results)).toEqual(["invoice0", "first-pass", "second-pass"])
	})
})

describe("searchV2: a recent message found as a chunk and as an event", () => {
	it("keeps the chunk's score when it is a near-copy", async () => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			recentEvent("invoice1", page("invoice", 5, "v1x")),
		])

		const { results } = await search([...invoices(2), ...notes(10)], {
			maxResults: 4,
			paths: ["hybrid", "raw-window"],
			options: { timeRange: { preset: "last-7d" } },
		})

		const found = results.find((hit) => hit.path === "events/invoice1")
		expect(found?.score).toBe(0.899)
	})
})

describe("search-detailed: near-copies when there is room for all", () => {
	it("stay behind every distinct turn after the trust order", async () => {
		const { results } = await detailed([...invoice, ...others])

		expect(ids(results)).toEqual([
			"invoice",
			"orders",
			"stock",
			"staff",
			"invoice-v2",
			"invoice-v3",
		])
	})

	it("are found among recent events, whose whole text is in the snippet", async () => {
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			recentEvent("invoice", page("invoice")),
			recentEvent("invoice-v2", page("invoice", 10, "b")),
			recentEvent("orders", page("orders")),
		])
		const { results } = await detailed(
			[],
			{},
			{
				paths: ["raw-window"],
				options: { resolvedTimeRange: lastWeek() },
			},
		)

		expect(ids(results)).toEqual(["invoice", "orders", "invoice-v2"])
	})

	it("stay in trust order when the rule is turned off", async () => {
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")

		const { results } = await detailed([...invoice, ...others])

		expect(ids(results).slice(0, 3)).toEqual([
			"invoice",
			"invoice-v2",
			"invoice-v3",
		])
	})
})
