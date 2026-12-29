import type { Db, Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))

import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import { DEFAULT_SEARCH_BUDGET } from "./mongodb-search-budget.js"
import { searchV2, type SearchV2Context } from "./mongodb-search-v2.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"
import { matchesFilter } from "./test-helpers/stateful-mongo-fake.js"

const AGENT_ROW = {
	agentId: "agent-1",
	scope: "agent",
	scopeRef: "agent:agent-1",
}
const EVERY_KIND: Record<string, Document[]> = {
	t_structured_mem: [AGENT_ROW],
	t_procedures: [AGENT_ROW],
	t_kb_chunks: [AGENT_ROW],
}

/** Every $vectorSearch is one server-side embedding of the query text. */
function recordingDb(
	rows: Record<string, Document[]>,
	chunks: Document[] = [],
	failingRead?: string,
) {
	const embeds: string[] = []
	const reads: string[] = []
	const searched = new Set<string>()
	const db = {
		collection: (name: string) => ({
			findOne: async (filter: Document) => {
				reads.push(name)
				if (name === failingRead) throw new Error("read failed")
				return rows[name]?.find((row) => matchesFilter(row, filter)) ?? null
			},
			countDocuments: async () => chunks.length,
			estimatedDocumentCount: async () => chunks.length,
			aggregate: (pipeline: Document[]) => {
				searched.add(name)
				const inputs = JSON.stringify(pipeline).match(/"\$vectorSearch"/g) ?? []
				embeds.push(...inputs.map(() => name))
				const docs = name === "t_chunks" ? chunks : []
				return { toArray: async () => docs }
			},
		}),
	} as unknown as Db
	return { db, embeds, reads, searched }
}

beforeEach(() => {
	resetSearchAdmissionForTests(Date.now())
})
afterEach(() => {
	vi.unstubAllEnvs()
})

describe("searchV2: query embeddings per search", () => {
	const search = async (
		query: string,
		options: {
			chunks?: Document[]
			rows?: Record<string, Document[]>
			failingRead?: string
			searchOptions?: SearchV2Context["searchOptions"]
		} = {},
	) => {
		const { db, embeds, reads, searched } = recordingDb(
			options.rows ?? EVERY_KIND,
			options.chunks,
			options.failingRead,
		)
		const result = await searchV2(db, "t_", query, "agent-1", {
			availablePaths: new Set([
				"active-critical",
				"procedural",
				"structured",
				"kb",
				"raw-window",
				"hybrid",
				"graph",
				"episodic",
			]),
			searchOptions: {
				capabilities: HEALTHY_TEST_CAPABILITIES,
				conversationEvidenceMode: "parallel",
				...options.searchOptions,
			},
		})
		return { embeds: embeds.toSorted(), reads, searched, result }
	}

	it("embeds the query once for each kind, never twice for one collection", async () => {
		const { embeds, result } = await search(
			"what is the current status of the deploy runbook",
		)

		expect(embeds).toEqual([
			"t_chunks",
			"t_kb_chunks",
			"t_procedures",
			"t_structured_mem",
		])
		expect(result.metadata.outcomeStatus).toBe("complete")
	})

	it("stays within the embed limit when the evidence lane also runs", async () => {
		const { embeds, result } = await search("how many trips did we discuss")

		expect(embeds).toEqual([
			"t_chunks",
			"t_events",
			"t_kb_chunks",
			"t_procedures",
			"t_structured_mem",
		])
		expect(embeds.length).toBeLessThanOrEqual(DEFAULT_SEARCH_BUDGET.maxEmbeds)
		expect(result.metadata.outcomeStatus).toBe("complete")
	})

	it("embeds nothing for a lane whose collection holds nothing for this agent", async () => {
		const other = {
			...AGENT_ROW,
			agentId: "agent-2",
			scopeRef: "agent:agent-2",
		}
		const { embeds, reads, searched, result } = await search(
			"what is the current status of the deploy runbook",
			{
				rows: {
					t_structured_mem: [other],
					t_procedures: [other],
					t_kb_chunks: [other],
				},
			},
		)

		expect(embeds).toEqual(["t_chunks"])
		expect(result.metadata.outcomeStatus).toBe("complete")
		for (const lane of [
			"structured",
			"procedural",
			"kb",
			"backstop:procedural-exact",
		]) {
			expect(
				result.metadata.laneOutcomes?.filter((row) => row.lane === lane),
			).toEqual([
				{
					lane,
					stage: "lane",
					outcome: "ok-empty",
					reason: "zero-hits",
					resultCount: 0,
				},
			])
		}
		// One read for each collection, also when two lanes share it.
		for (const name of ["t_structured_mem", "t_procedures", "t_kb_chunks"]) {
			expect(reads.filter((read) => read === name)).toHaveLength(1)
			expect(searched).not.toContain(name)
		}
	})

	it.each([
		["the user's own documents", { scope: "user", scopeRef: "user:u1" }],
		["shared documents", { scope: "agent", scopeRef: "agent:agent-1" }],
	])("searches documents for a user when only %s exist", async (_, row) => {
		const { embeds } = await search("deploy runbook", {
			rows: { t_kb_chunks: [row] },
			searchOptions: {
				scope: "user",
				scopeRef: "user:u1",
				kbAgentRefAllowed: true,
			},
		})

		expect(embeds).toEqual(["t_chunks", "t_kb_chunks"])
	})

	it("does not count shared documents a user may not read", async () => {
		const { embeds } = await search("deploy runbook", {
			rows: { t_kb_chunks: [{ scope: "agent", scopeRef: "agent:agent-1" }] },
			searchOptions: { scope: "user", scopeRef: "user:u1" },
		})

		expect(embeds).toEqual(["t_chunks"])
	})

	it("fails only the lane whose read failed", async () => {
		const { embeds, result } = await search("deploy runbook", {
			failingRead: "t_kb_chunks",
		})

		expect(embeds).toEqual(["t_chunks", "t_procedures", "t_structured_mem"])
		expect(result.metadata.outcomeStatus).toBe("partial")
		expect(
			result.metadata.laneOutcomes?.find((row) => row.lane === "kb"),
		).toMatchObject({ stage: "lane", outcome: "failed" })
	})
})
