import * as fc from "fast-check"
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

const search = (
	docs: Document[],
	{
		maxResults = 10,
		paths = ["hybrid"],
		options = {},
	}: {
		maxResults?: number
		paths?: RetrievalPath[]
		options?: SearchV2Context["searchOptions"]
	} = {},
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

type Pass = Awaited<ReturnType<typeof search>>
const detailed = (
	docs: Document[],
	change: (pass: Pass) => Pass = (pass) => pass,
	request: Partial<MemorySearchRequest> = {},
) =>
	executeMongoSearchPlan({
		request: {
			query: "invoice total",
			searchMode: "direct",
			maxResults: 10,
			...request,
		},
		availablePaths: new Set(["hybrid"] as const),
		executePass: async () =>
			change(await search(docs, { maxResults: request.maxResults })),
	})

describe("results of other kinds keep the places they had without the rule", () => {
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

	it("in searchV2, for facts from another lane in a long list", async () => {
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

	it("in search-detailed", async () => {
		const { results } = await detailed(
			[...invoices(20), ...files(10), ...notes(30)],
			undefined,
			{ maxResults: 20 },
		)

		expect(ids(results.filter((hit) => hit.source === "reference"))).toEqual([])
		expect(ids(results)[0]).toBe("invoice0")
		expect(ids(results)).toContain("note18")
	})
})

describe("any mix of near-copies, short turns and memory files", () => {
	const mix = fc.array(fc.constantFrom("copy", "note", "file"), {
		minLength: 1,
		maxLength: 90,
	})
	const stored = (kinds: string[]) =>
		kinds.map((kind, i) => {
			const text =
				kind === "copy" ? page("invoice", 5, `v${i}x`) : `${kind} ${i}`
			return {
				...chunk(`${kind}${i}`, text, 0.9 - i * 0.005),
				source: kind === "file" ? "memory" : "conversation",
			}
		})
	const placesOf = (results: MemorySearchResult[]) =>
		results.map((hit) => (hit.source === "conversation" ? "turn" : hit.path))

	it.each([
		[
			"searchV2",
			(docs: Document[], n: number) => search(docs, { maxResults: n }),
		],
		[
			"search-detailed",
			(docs: Document[], n: number) =>
				detailed(docs, undefined, { maxResults: n }),
		],
	])("%s puts files where they are without the rule", async (_name, run) => {
		await fc.assert(
			fc.asyncProperty(
				mix,
				fc.integer({ min: 1, max: 30 }),
				async (kinds, n) => {
					resetSearchAdmissionForTests(Date.now())
					const docs = stored(kinds)
					vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")
					const without = await run(docs, n)
					vi.stubEnv("MEMONGO_SCORING_ABLATION", "")
					const withRule = await run(docs, n)

					expect(placesOf(withRule.results)).toEqual(placesOf(without.results))
					expect(new Set(ids(withRule.results)).size).toBe(
						withRule.results.length,
					)
				},
			),
		)
	})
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
			undefined,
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
			undefined,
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
			undefined,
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
		const withRule = await detailed(docs, undefined, request)
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "near-copies")
		const without = await detailed(docs, undefined, request)

		expect(ids(withRule.results).slice(0, 3)).toEqual([
			"invoice0",
			"invoice1",
			"invoice2",
		])
		expect(ids(withRule.results)).toEqual(ids(without.results))
	})
})

describe("searchV2: a recent message found as a chunk and as an event", () => {
	it("keeps the chunk's score when it is a near-copy", async () => {
		const today = new Date()
		vi.mocked(searchRawWindowEvents).mockResolvedValue([
			{
				eventId: "invoice1",
				body: page("invoice", 5, "v1x"),
				role: "user",
				timestamp: today,
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		] as never)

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
		const event = (id: string, body: string, score: number) => ({
			path: `events/${id}`,
			canonicalId: `event:${id}`,
			startLine: 0,
			endLine: 0,
			source: "conversation" as const,
			snippet: body,
			score,
		})
		const { results } = await detailed([], (pass) => ({
			...pass,
			results: [
				event("invoice", page("invoice"), 0.9),
				event("invoice-v2", page("invoice", 10, "b"), 0.89),
				event("orders", page("orders"), 0.7),
			],
		}))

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
