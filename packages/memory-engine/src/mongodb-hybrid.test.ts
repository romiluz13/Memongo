import { describe, expect, it, vi } from "vitest"
import { rrfScore, textBonusMidpoint } from "./mongodb-hybrid.js"
import { resolveUserSearchMaxTimeMs } from "./mongodb-search-budget.js"

describe("textBonusMidpoint", () => {
	const midpoint = (count: number) =>
		textBonusMidpoint({ estimatedDocumentCount: async () => count })

	it("counts under the time limit of a search", async () => {
		const estimatedDocumentCount = vi.fn(async () => 10)

		await textBonusMidpoint({ estimatedDocumentCount })

		expect(estimatedDocumentCount).toHaveBeenCalledWith({
			maxTimeMS: resolveUserSearchMaxTimeMs(),
		})
	})

	it("grows with the collection", async () => {
		const small = await midpoint(6)
		const middle = await midpoint(200)
		const large = await midpoint(12_000)

		expect(middle).toBeGreaterThan(small)
		expect(large).toBeGreaterThan(middle)
	})

	it.each([0, 1])("is above 0 for %i documents", async (count) => {
		expect(await midpoint(count)).toBeGreaterThan(0)
	})

	it.each([
		[6, 2.1],
		[200, 6.68],
		[12_000, 12.26],
	])("for %i documents is about %f", async (count, expected) => {
		expect(Math.abs((await midpoint(count)) - expected)).toBeLessThan(0.2)
	})
})

// ---------------------------------------------------------------------------
// rrfScore -- Reciprocal Rank Fusion scoring
// ---------------------------------------------------------------------------

describe("rrfScore", () => {
	it("computes 1/(k+rank) with k=60", () => {
		// rank=1: 1/(60+1) = 1/61
		expect(rrfScore(1)).toBeCloseTo(1 / 61, 6)
	})

	it("decreases as rank increases", () => {
		const score1 = rrfScore(1)
		const score5 = rrfScore(5)
		const score10 = rrfScore(10)
		expect(score1).toBeGreaterThan(score5)
		expect(score5).toBeGreaterThan(score10)
	})

	it("handles rank=0 (top result)", () => {
		expect(rrfScore(0)).toBeCloseTo(1 / 60, 6)
	})

	it("uses custom k parameter", () => {
		expect(rrfScore(1, 20)).toBeCloseTo(1 / 21, 6)
	})
})
