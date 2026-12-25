import type { Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import { createKbFusionDouble } from "./test-helpers/kb-fusion-double.js"
import { kitMongoConfig } from "./test-helpers/manager-test-kit.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

function chunk(scope: string, scopeRef: string, text = scopeRef): Document {
	return {
		docId: `doc-${scopeRef}`,
		agentId: "owner",
		scope,
		scopeRef,
		path: `${scopeRef}.md`,
		startLine: 1,
		endLine: 2,
		text,
		updatedAt: new Date("2026-01-01T00:00:00Z"),
	}
}

const CORPUS = [
	chunk("agent", "agent:owner"),
	chunk("agent", "agent:other"),
	chunk("user", "user:dana"),
	chunk("user", "user:bob"),
	chunk("session", "session:run"),
]

function fixture(chunks: Document[] = CORPUS) {
	const fake = createStatefulMongoFake()
	const double = createKbFusionDouble(chunks)
	vi.spyOn(fake.collection("kb_chunks"), "aggregate").mockImplementation(
		(pipeline) => double.collection.aggregate(pipeline) as never,
	)
	const manager = Object.assign(Object.create(MongoDBMemoryManager.prototype), {
		db: fake.db,
		prefix: "test_",
		agentId: "owner",
		agentScopeRef: "agent:owner",
		workspaceDir: "/memongo-fixture-workspace",
		// Documents only, so every search here runs the one document lane.
		config: kitMongoConfig({
			fusionMethod: "scoreFusion",
			kb: { enabled: true },
			sources: {
				conversation: { enabled: false },
				structured: { enabled: false },
				reference: { enabled: true },
			},
		}),
		deploymentFacts: {
			scoreFusion: false,
			rankFusion: false,
			storedSource: false,
			vectorIndexMethod: false,
		},
		requiredManifest: [],
	}) as MongoDBMemoryManager
	const vectorFilter = (): Document =>
		double.pipelines.at(-1)?.[0].$scoreFusion.input.pipelines.vector[0]
			.$vectorSearch.filter
	return { manager, double, fake, vectorFilter }
}

type SearchRequest = {
	scope: "agent" | "user" | "session"
	scopeRef: string
	kbRestricted?: boolean
	kbAgentRefAllowed?: boolean
}

const paths = (results: Array<{ path: string }>) =>
	results.map((result) => result.path).toSorted()

beforeEach(() => vi.stubEnv("MEMONGO_BENCHMARK_STRICT", "false"))
afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

describe("document search and the agent's own documents", () => {
	it.each([
		["user", "user:dana"],
		["session", "session:run"],
	] as const)("reads the caller's and the agent's documents in %s scope", async (scope, scopeRef) => {
		const { manager } = fixture()

		const results = await manager.searchKB("architecture", {
			scope,
			scopeRef,
			kbAgentRefAllowed: true,
		})

		expect(paths(results)).toEqual(["kb:agent:owner.md", `kb:${scopeRef}.md`])
	})

	it("reads only the caller's ref when no authorization decision is passed", async () => {
		const { manager, vectorFilter } = fixture()

		const results = await manager.searchKB("architecture", {
			scope: "user",
			scopeRef: "user:dana",
		})

		expect(paths(results)).toEqual(["kb:user:dana.md"])
		expect(vectorFilter()).toEqual({ scopeRef: "user:dana" })
	})

	it("never gives one user another user's documents", async () => {
		const { manager } = fixture()

		const results = await manager.searchKB("architecture", {
			scope: "user",
			scopeRef: "user:bob",
			kbAgentRefAllowed: true,
		})

		expect(paths(results)).toEqual(["kb:agent:owner.md", "kb:user:bob.md"])
	})

	it.each([
		["agent", "agent:owner"],
		["workspace", "workspace:w"],
		["tenant", "tenant:t"],
		["global", "global"],
	] as const)("sends the same %s filter as before", async (scope, scopeRef) => {
		const { manager, vectorFilter } = fixture()

		await manager.searchKB("architecture", {
			scope,
			scopeRef,
			kbAgentRefAllowed: true,
		})

		expect(vectorFilter()).toEqual({ scopeRef })
	})

	it("does not widen a call that names a ref but no scope", async () => {
		const { manager, vectorFilter } = fixture()

		await manager.searchKB("architecture", {
			scopeRef: "user:dana",
			kbAgentRefAllowed: true,
		})

		expect(vectorFilter()).toEqual({ scopeRef: "user:dana" })
	})

	it("applies a category filter to the parent documents of both refs", async () => {
		const { manager, fake } = fixture()
		for (const scopeRef of [
			"agent:owner",
			"agent:other",
			"user:dana",
			"user:bob",
		]) {
			await fake.db.collection("test_knowledge_base").insertOne({
				_id: `doc-${scopeRef}` as never,
				scopeRef,
				category: "hr",
			})
		}

		const results = await manager.searchKB("architecture", {
			scope: "user",
			scopeRef: "user:dana",
			kbAgentRefAllowed: true,
			filter: { category: "hr" },
		})

		expect(paths(results)).toEqual(["kb:agent:owner.md", "kb:user:dana.md"])
	})

	it("names the agent's scope and ref on a result from the agent's documents", async () => {
		const { manager, double } = fixture()

		const results = await manager.searchKB("architecture", {
			scope: "user",
			scopeRef: "user:dana",
			kbAgentRefAllowed: true,
		})

		expect(
			double.pipelines.at(-1)?.find((stage) => stage.$project)?.$project,
		).toMatchObject({ scope: 1, scopeRef: 1 })
		expect(
			results.map((result) => [result.path, result.provenance]).toSorted(),
		).toEqual([
			["kb:agent:owner.md", { scope: "agent", scopeRef: "agent:owner" }],
			["kb:user:dana.md", undefined],
		])
	})
})

describe.each([
	[
		"search",
		(manager: MongoDBMemoryManager, request: SearchRequest) =>
			manager.search("architecture", request),
	],
	[
		"searchDetailed",
		async (manager: MongoDBMemoryManager, request: SearchRequest) =>
			(await manager.searchDetailed({ query: "architecture", ...request }))
				.results,
	],
	[
		"buildContextBundle",
		async (manager: MongoDBMemoryManager, request: SearchRequest) =>
			(
				await manager.buildContextBundle({
					query: "architecture",
					sessionId: "run",
					...request,
				})
			).sections
				.filter((section) => section.kind === "query-evidence")
				.flatMap((section) => section.items as Array<{ path: string }>),
	],
] as const)("%s and the agent's own documents", (_name, run) => {
	it.each([
		["user", "user:dana"],
		["session", "session:run"],
	] as const)("reads both refs in %s scope when authorized", async (scope, scopeRef) => {
		const { manager } = fixture()

		const results = await run(manager, {
			scope,
			scopeRef,
			kbAgentRefAllowed: true,
		})

		expect(paths(results)).toEqual(["kb:agent:owner.md", `kb:${scopeRef}.md`])
	})

	it("reads only the caller's ref without the decision", async () => {
		const { manager, vectorFilter } = fixture()

		const results = await run(manager, { scope: "user", scopeRef: "user:dana" })

		expect(paths(results)).toEqual(["kb:user:dana.md"])
		expect(vectorFilter()).toEqual({ scopeRef: "user:dana" })
	})

	it("sends the same agent-scope filter as before", async () => {
		const { manager, vectorFilter } = fixture()

		await run(manager, {
			scope: "agent",
			scopeRef: "agent:owner",
			kbAgentRefAllowed: true,
		})

		expect(vectorFilter()).toEqual({ scopeRef: "agent:owner" })
	})

	it("reads no documents at all when the key may not read documents", async () => {
		const { manager, double } = fixture()

		const results = await run(manager, {
			scope: "user",
			scopeRef: "user:dana",
			kbRestricted: true,
			kbAgentRefAllowed: true,
		})

		expect(results).toEqual([])
		expect(double.pipelines).toEqual([])
	})
})

// Two refs can hold different documents at the same path and lines.
const SAME_PATH = [
	{ ...chunk("agent", "agent:owner", "company handbook"), path: "handbook.md" },
	{ ...chunk("user", "user:dana", "dana handbook"), path: "handbook.md" },
]

describe("what happens to a shared document after the search", () => {
	const request = {
		scope: "user",
		scopeRef: "user:dana",
		kbAgentRefAllowed: true,
	} as const
	const snippets = (results: Array<{ snippet: string }>) =>
		results.map((result) => result.snippet).toSorted()

	it("keeps both documents of one path in search", async () => {
		const { manager } = fixture(SAME_PATH)

		const results = await manager.search("architecture", request)

		expect(snippets(results)).toEqual(["company handbook", "dana handbook"])
	})

	it("keeps both documents of one path in searchDetailed", async () => {
		const { manager } = fixture(SAME_PATH)

		const { results } = await manager.searchDetailed({
			query: "architecture",
			...request,
		})

		expect(snippets(results)).toEqual(["company handbook", "dana handbook"])
	})

	it("trusts a document from the agent's ref as much as the caller's", async () => {
		const { manager } = fixture()

		const { results } = await manager.searchDetailed({
			query: "architecture",
			...request,
		})

		const [shared, own] = ["kb:agent:owner.md", "kb:user:dana.md"].map(
			(path) => results.find((result) => result.path === path)?.trust,
		)
		expect(shared).toEqual(own)
	})

	it("names the agent's scope and ref on the context bundle item", async () => {
		const { manager } = fixture()

		const bundle = await manager.buildContextBundle({
			query: "architecture",
			...request,
		})

		const items = bundle.sections
			.filter((section) => section.kind === "query-evidence")
			.flatMap((section) => section.items)
		expect(
			items.map((item) => [item.path, item.scope, item.scopeRef]).toSorted(),
		).toEqual([
			["kb:agent:owner.md", "agent", "agent:owner"],
			["kb:user:dana.md", undefined, undefined],
		])
	})
})
