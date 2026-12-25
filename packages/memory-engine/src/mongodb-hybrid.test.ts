import { describe, it, expect } from "vitest"
import { rrfScore } from "./mongodb-hybrid.js"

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
