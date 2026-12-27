import { describe, expect, it } from "vitest"
import type { EmbeddingStatusCoverage } from "./mongodb-embedding-retry.js"

describe("EmbeddingStatusCoverage type", () => {
	it("has expected shape", () => {
		const coverage: EmbeddingStatusCoverage = {
			total: 100,
			success: 80,
			failed: 5,
			pending: 15,
		}
		expect(coverage.total).toBe(100)
		expect(coverage.success).toBe(80)
		expect(coverage.failed).toBe(5)
		expect(coverage.pending).toBe(15)
	})
})
