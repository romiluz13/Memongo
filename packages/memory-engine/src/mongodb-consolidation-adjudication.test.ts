import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * P4.4 — unit tests for the consolidation-loop LLM adjudication helper:
 *   - adjudicateFactMerge + foldSourceEventIds (P4.4.3 LLM-adjudicated dedup)
 *
 * The LLM seam (EnrichmentProvider) is a plain object here — no real HTTP.
 */

vi.mock("@memongo/lib", () => ({
	createSubsystemLogger: () => ({
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	}),
}))

beforeEach(() => {
	vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// adjudicateFactMerge (P4.4.3)
// ---------------------------------------------------------------------------

describe("adjudicateFactMerge", () => {
	const factA = { key: "city", value: "The user lives in Berlin" }
	const factB = {
		key: "city-detail",
		value: "The user lives in Berlin, Germany",
	}

	it("returns MERGE with the synthesized union text on a merge verdict", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({
				content: JSON.stringify({
					verdict: "MERGE",
					merged: "The user lives in Berlin, Germany",
				}),
			})),
		}

		const verdict = await adjudicateFactMerge({
			provider,
			model: "test-model",
			factA,
			factB,
		})

		expect(verdict).toEqual({
			verdict: "MERGE",
			mergedValue: "The user lives in Berlin, Germany",
		})
	})

	it("returns NO_MERGE on a no-merge verdict", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({
				content: JSON.stringify({ verdict: "NO_MERGE" }),
			})),
		}

		const verdict = await adjudicateFactMerge({
			provider,
			model: "test-model",
			factA: { key: "a", value: "The user likes tea" },
			factB: { key: "b", value: "The user runs daily" },
		})

		expect(verdict.verdict).toBe("NO_MERGE")
		expect(verdict.mergedValue).toBeUndefined()
	})

	it("rejects malformed JSON with a typed parse error, never NO_MERGE", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const { EnrichmentParseError } = await import("./mongodb-llm-enrichment.js")
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({ content: "not json at all{" })),
		}

		await expect(
			adjudicateFactMerge({ provider, model: "test-model", factA, factB }),
		).rejects.toBeInstanceOf(EnrichmentParseError)
	})

	it("rejects an LLM failure, never NO_MERGE", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const failure = new Error("connection reset")
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => {
				throw failure
			}),
		}

		await expect(
			adjudicateFactMerge({ provider, model: "test-model", factA, factB }),
		).rejects.toBe(failure)
	})

	it("rejects MERGE without union text, never NO_MERGE", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const { EnrichmentParseError } = await import("./mongodb-llm-enrichment.js")
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({
				content: JSON.stringify({ verdict: "MERGE" }),
			})),
		}

		await expect(
			adjudicateFactMerge({ provider, model: "test-model", factA, factB }),
		).rejects.toBeInstanceOf(EnrichmentParseError)
	})

	it("rejects an unknown verdict, never NO_MERGE", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const { EnrichmentParseError } = await import("./mongodb-llm-enrichment.js")
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({
				content: JSON.stringify({ verdict: "MAYBE" }),
			})),
		}

		await expect(
			adjudicateFactMerge({ provider, model: "test-model", factA, factB }),
		).rejects.toBeInstanceOf(EnrichmentParseError)
	})

	it("parses JSON wrapped in markdown code fences", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({
				content: `\`\`\`json\n{"verdict":"MERGE","merged":"union text"}\n\`\`\``,
			})),
		}

		const verdict = await adjudicateFactMerge({
			provider,
			model: "test-model",
			factA,
			factB,
		})

		expect(verdict).toEqual({ verdict: "MERGE", mergedValue: "union text" })
	})

	it("skips the LLM call when either fact has no text", async () => {
		const { adjudicateFactMerge } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const provider = {
			name: "stub",
			chatCompletion: vi.fn(async () => ({
				content: JSON.stringify({ verdict: "MERGE", merged: "x" }),
			})),
		}

		const verdict = await adjudicateFactMerge({
			provider,
			model: "test-model",
			factA: { key: "a", value: "  " },
			factB,
		})

		expect(verdict.verdict).toBe("NO_MERGE")
		expect(provider.chatCompletion).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// foldSourceEventIds (P4.4.3 — proof-count analog)
// ---------------------------------------------------------------------------

describe("foldSourceEventIds", () => {
	it("unions and dedupes both sides", async () => {
		const { foldSourceEventIds } = await import(
			"./mongodb-consolidation-adjudication.js"
		)

		expect(foldSourceEventIds(["e1", "e2"], ["e2", "e3"])).toEqual([
			"e1",
			"e2",
			"e3",
		])
	})

	it("tolerates missing/non-array inputs", async () => {
		const { foldSourceEventIds } = await import(
			"./mongodb-consolidation-adjudication.js"
		)

		expect(foldSourceEventIds(undefined, ["e1"])).toEqual(["e1"])
		expect(foldSourceEventIds(null, undefined)).toEqual([])
	})

	it("caps the union at MAX_SOURCE_EVENT_IDS keeping the most recent", async () => {
		const { foldSourceEventIds, MAX_SOURCE_EVENT_IDS } = await import(
			"./mongodb-consolidation-adjudication.js"
		)
		const kept = Array.from({ length: 150 }, (_, i) => `k${i + 1}`)
		const mergedAway = Array.from({ length: 100 }, (_, i) => `d${i + 1}`)

		const folded = foldSourceEventIds(kept, mergedAway)

		expect(MAX_SOURCE_EVENT_IDS).toBe(200)
		expect(folded).toHaveLength(200)
		// Oldest entries drop off the front, mirroring mergeSourceEventIds.
		expect(folded[0]).toBe("k51")
		expect(folded[folded.length - 1]).toBe("d100")
	})
})
