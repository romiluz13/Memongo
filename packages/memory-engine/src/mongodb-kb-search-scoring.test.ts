import type { Document } from "mongodb"
import { describe, expect, it } from "vitest"
import { searchKB } from "./mongodb-kb-search.js"
import { createKbFusionDouble } from "./test-helpers/kb-fusion-double.js"

// Raw scores are on the scale atlas-local 9.0.9 reports for voyage-4-large:
// vectorSearchScore near 0.8 for a relevant chunk and 0.55 for an unrelated
// one, searchScore (BM25) unbounded.
const chunk = (
	path: string,
	raw: { vectorScore?: number; textScore?: number },
): Document => ({
	scopeRef: "agent:test",
	docId: path,
	path,
	startLine: 1,
	endLine: 2,
	text: `text of ${path}`,
	...raw,
})

async function search(chunks: Document[], maxResults = 5) {
	const results = await searchKB(
		createKbFusionDouble(chunks).collection,
		"rotation policy",
		null,
		{
			maxResults,
			minScore: 0.1,
			scopeRef: "agent:test",
			vectorIndexName: "kb_vector",
			textIndexName: "kb_text",
			embeddingMode: "automated",
		},
	)
	return results.map(({ filePath, score }) => ({ path: filePath, score }))
}

describe("searchKB: hybrid scoring", () => {
	const matches = [
		chunk("policy.md", { vectorScore: 0.84, textScore: 3.7 }),
		chunk("leak.md", { vectorScore: 0.71, textScore: 1.4 }),
		chunk("expiry.md", { vectorScore: 0.69, textScore: 0.7 }),
	]

	it.each([1, 2, 3])(
		"returns every chunk of a knowledge base with %i matching chunks",
		async (count) => {
			const results = await search(matches.slice(0, count))

			expect(results.map((result) => result.path)).toEqual(
				matches.slice(0, count).map((match) => match.path),
			)
		},
	)

	it("ranks a strong semantic-only hit above a weak double hit", async () => {
		const results = await search([
			chunk("weak-double.md", { vectorScore: 0.6, textScore: 12 }),
			chunk("strong-semantic.md", { vectorScore: 0.92 }),
		])

		expect(results.map((result) => result.path)).toEqual([
			"strong-semantic.md",
			"weak-double.md",
		])
	})

	it("returns an exact-name text hit that the vector input alone would cut", async () => {
		const results = await search(
			[
				chunk("near-one.md", { vectorScore: 0.66 }),
				chunk("near-two.md", { vectorScore: 0.64 }),
				chunk("exact-name.md", { vectorScore: 0.61, textScore: 1.5 }),
			],
			2,
		)

		expect(results.map((result) => result.path)).toContain("exact-name.md")
	})

	it("keeps a text hit that the vector input does not find", async () => {
		const results = await search([
			chunk("not-embedded-yet.md", { textScore: 2 }),
		])

		expect(results.map((result) => result.path)).toEqual([
			"not-embedded-yet.md",
		])
	})

	it("does not give the only chunk of an irrelevant query a high score", async () => {
		const [result] = await search([
			chunk("unrelated.md", { vectorScore: 0.55, textScore: 1 }),
		])

		expect(result?.score).toBeGreaterThanOrEqual(0.55)
		expect(result?.score).toBeLessThan(0.65)
	})
})
