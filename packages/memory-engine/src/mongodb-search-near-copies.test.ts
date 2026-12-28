import type { Collection, Db, Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("./mongodb-lane-coverage.js", () => ({
	getLaneCoverage: vi.fn().mockResolvedValue(null),
}))

import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import { executeMongoSearchPlan } from "./mongodb-search-executor.js"
import { searchV2 } from "./mongodb-search-v2.js"
import { mongoSearch } from "./mongodb-search.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"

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

describe("chunk lane: near-copies of a long text", () => {
	it("give their places in the cut to texts that say something else", async () => {
		const results = await lane([...invoice, ...others])

		expect(ids(results)).toEqual(["invoice", "orders", "stock"])
		expect(results.map((result) => result.score)).toEqual([0.9, 0.7, 0.6])
	})

	it("keep their places when the rule is turned off", async () => {
		vi.stubEnv("MEMONGO_SCORING_ABLATION", "classification-mmr, near-copies")
		const docs = [...invoice, ...others]
		const stored = chunksOf(docs)

		const results = await lane(docs, {}, stored)

		expect(ids(results)).toEqual(["invoice", "invoice-v2", "invoice-v3"])
		expect(stored.pipelines[0]?.[1]).toEqual({ $limit: 3 })
	})

	it("fill the cut when too few distinct texts are left", async () => {
		const results = await lane([...invoice, ...others.slice(0, 1)])

		expect(ids(results)).toEqual(["invoice", "orders", "invoice-v2"])
	})

	it("are found in one list when a bridge lane shares the cut", async () => {
		const results = await lane([...invoice, ...others], {
			maxResults: 2,
			sibling: { filter: { agentId: "agent-1" }, maxResults: 1 },
		})

		expect(ids(results)).toEqual(["invoice", "orders", "stock"])
	})

	it("give up their places under rankFusion too", async () => {
		const ranked = [...invoice, ...others].map((doc, index) => ({
			...doc,
			score: 1 / (61 + index),
		}))

		const results = await lane(ranked, { fusionMethod: "rankFusion" })

		expect(ids(results)).toEqual(["invoice", "orders", "stock"])
	})

	it("do not include a memory file that repeats a turn", async () => {
		const results = await lane([
			chunk("invoice", page("invoice"), 0.9),
			{ ...chunk("notes.md", page("invoice"), 0.89), source: "memory" },
			...others,
		])

		expect(ids(results)).toEqual(["invoice", "notes.md", "orders"])
	})

	it("start at 100 distinct words", async () => {
		const repeat = (count: number) => [
			chunk("first", words("w", count).join(" "), 0.9),
			chunk("again", words("w", count).join(" "), 0.8),
			chunk("other", page("other"), 0.7),
		]

		expect(ids(await lane(repeat(99)))).toEqual(["first", "again", "other"])
		expect(ids(await lane(repeat(100)))).toEqual(["first", "other", "again"])
	})

	it("share at least 70% of the words of both texts together", async () => {
		const pair = (changed: number) => [
			chunk("first", page("w"), 0.9),
			chunk("second", page("w", changed), 0.8),
			chunk("other", page("other"), 0.7),
		]

		// 99 shared of 141 is 70.2%; 98 shared of 142 is 69.0%.
		expect(ids(await lane(pair(21)))).toEqual(["first", "other", "second"])
		expect(ids(await lane(pair(22)))).toEqual(["first", "second", "other"])
	})
})

const search = (docs: Document[]) =>
	searchV2(
		{ collection: () => chunksOf(docs).collection } as unknown as Db,
		"t_",
		"invoice total",
		"agent-1",
		{
			availablePaths: new Set(["hybrid"] as const),
			maxResults: 10,
			searchOptions: {
				capabilities: HEALTHY_TEST_CAPABILITIES,
				conversationEvidenceMode: "disabled",
			},
		},
	)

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

describe("search-detailed: near-copies when there is room for all", () => {
	type Pass = Awaited<ReturnType<typeof search>>
	const detailed = (
		docs: Document[],
		change: (pass: Pass) => Pass = (pass) => pass,
	) =>
		executeMongoSearchPlan({
			request: {
				query: "invoice total",
				searchMode: "direct",
				maxResults: 10,
			},
			availablePaths: new Set(["hybrid"] as const),
			executePass: async () => change(await search(docs)),
		})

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
