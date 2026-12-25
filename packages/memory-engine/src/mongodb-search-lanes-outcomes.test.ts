import type { Db, Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { searchConversationEvidenceEvents } from "./mongodb-search-lanes.js"
import { runWithSearchBudget } from "./mongodb-search-budget.js"
import {
	SearchBudgetDeniedError,
	type SearchTierOutcome,
} from "./search-outcomes.js"

const fullCapabilities = {
	vectorSearch: true,
	textSearch: true,
	scoreFusion: false,
	rankFusion: true,
	storedSource: false,
	vectorIndexMethod: false,
}

function database(docs: Document[] = []) {
	const aggregate = vi.fn((pipeline: Document[]) => ({
		toArray: async () =>
			docs.map((doc) => ({
				...doc,
				branch: pipeline[0].$vectorSearch ? "turn-vector" : "turn-text",
			})),
	}))
	const find = vi.fn(() => ({ toArray: async () => [] }))
	return {
		db: { collection: () => ({ aggregate, find }) } as unknown as Db,
		aggregate,
		find,
	}
}

function owner() {
	return {
		prefix: "test_",
		agentId: "agent-1",
		scope: "agent" as const,
		scopeRef: "agent:agent-1",
	}
}

beforeEach(() => {
	vi.stubEnv("MEMONGO_BENCHMARK_STRICT", "false")
	vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

describe("conversation-evidence rows (#101 L11-L15)", () => {
	const evidence = (
		query: string,
		db: Db,
		rows: SearchTierOutcome[],
		capabilities = fullCapabilities,
	) =>
		searchConversationEvidenceEvents({
			db,
			...owner(),
			query,
			maxResults: 5,
			numCandidates: 20,
			capabilities,
			embeddingMode: "automated",
			queryEmbeddingModel: "voyage-4-large",
			onTierOutcome: (row) => rows.push(row),
		})

	it("L11: a non-evidence query is a query-shape row", async () => {
		const { db, aggregate } = database()
		const rows: SearchTierOutcome[] = []
		expect(await evidence("what is my favorite color", db, rows)).toEqual([])
		expect(rows).toEqual([
			{ stage: "plan", outcome: "not-applicable", reason: "query-shape" },
		])
		expect(aggregate).not.toHaveBeenCalled()
	})

	it("L12: no search capability is capability-absent and no longer throws in strict mode", async () => {
		vi.stubEnv("MEMONGO_BENCHMARK_STRICT", "true")
		const { db, aggregate } = database()
		const rows: SearchTierOutcome[] = []
		expect(
			await evidence("we discussed the plan", db, rows, {
				...fullCapabilities,
				vectorSearch: false,
				textSearch: false,
			}),
		).toEqual([])
		expect(rows).toEqual([
			{
				stage: "rank-fusion",
				outcome: "not-applicable",
				reason: "capability-absent",
			},
		])
		expect(aggregate).not.toHaveBeenCalled()
	})

	it("L14: no textSearch makes the fused lane capability-absent; no vector-only run", async () => {
		const { db, aggregate } = database()
		const rows: SearchTierOutcome[] = []
		await evidence("we discussed the plan", db, rows, {
			...fullCapabilities,
			textSearch: false,
		})
		expect(aggregate).not.toHaveBeenCalled()
		expect(rows).toEqual([
			{
				stage: "rank-fusion",
				outcome: "not-applicable",
				reason: "capability-absent",
			},
		])
	})

	it("L15: an unaffordable fused lane throws the denial instead of returning a bare empty", async () => {
		const { db, aggregate } = database()
		const rows: SearchTierOutcome[] = []
		const { value } = await runWithSearchBudget(
			{ maxAggregations: 0, maxEmbeds: 0 },
			() =>
				evidence("we discussed the plan", db, rows).catch(
					(err: unknown) => err,
				),
		)
		expect(value).toBeInstanceOf(SearchBudgetDeniedError)
		expect(value).toMatchObject({
			stage: "rank-fusion",
			reason: "budget-embeds",
		})
		expect(aggregate).not.toHaveBeenCalled()
		expect(rows).toEqual([])
	})
})
