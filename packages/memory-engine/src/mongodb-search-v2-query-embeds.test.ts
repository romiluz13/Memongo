import type { Db, Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./mongodb-telemetry.js", () => ({
	emitTelemetry: vi.fn().mockResolvedValue(undefined),
}))

import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import { DEFAULT_SEARCH_BUDGET } from "./mongodb-search-budget.js"
import { searchV2 } from "./mongodb-search-v2.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"

/** Every $vectorSearch is one server-side embedding of the query text. */
function recordingDb(chunks: Document[] = []) {
	const embeds: string[] = []
	const db = {
		collection: (name: string) => ({
			findOne: async () => null,
			countDocuments: async () => chunks.length,
			aggregate: (pipeline: Document[]) => {
				const inputs = JSON.stringify(pipeline).match(/"\$vectorSearch"/g) ?? []
				embeds.push(...inputs.map(() => name))
				const docs = name === "t_chunks" ? chunks : []
				return { toArray: async () => docs }
			},
		}),
	} as unknown as Db
	return { db, embeds }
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
		options: { sessionTurnRecall?: boolean; chunks?: Document[] } = {},
	) => {
		const { db, embeds } = recordingDb(options.chunks)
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
				...(options.sessionTurnRecall ? { sessionTurnRecall: true } : {}),
			},
		})
		return { embeds: embeds.toSorted(), result }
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

	const turn = {
		path: "events/e1",
		startLine: 0,
		endLine: 0,
		text: "we went on a trip",
		score: 0.8,
		source: "conversation",
		sessionId: "s1",
	}

	it("gives session turn recall its own embed when the request asks for it", async () => {
		const { embeds, result } = await search("how many trips did we discuss", {
			sessionTurnRecall: true,
			chunks: [turn],
		})

		expect(embeds.filter((name) => name === "t_events")).toHaveLength(2)
		expect(result.metadata.outcomeStatus).toBe("complete")
		expect(result.metadata.budget?.maxEmbeds).toBe(
			DEFAULT_SEARCH_BUDGET.maxEmbeds + 1,
		)
	})

	it("gives each configured turn lane its own embed", async () => {
		vi.stubEnv("MEMONGO_SESSION_EVIDENCE_MODE", "B")
		vi.stubEnv("MEMONGO_EVIDENCE_MIRROR_MODE", "enabled")

		const { embeds, result } = await search("how many trips did we discuss", {
			sessionTurnRecall: true,
			chunks: [turn],
		})

		expect(embeds).toHaveLength(DEFAULT_SEARCH_BUDGET.maxEmbeds + 3)
		expect(result.metadata.outcomeStatus).toBe("complete")
	})
})
