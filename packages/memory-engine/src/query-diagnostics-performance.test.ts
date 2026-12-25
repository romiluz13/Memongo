import { describe, expect, it, vi } from "vitest"
import { planRetrieval } from "./mongodb-retrieval-planner.js"

describe("planRetrieval diagnostics with a long echoed query", () => {
	it("preserves the original planner error when a long query is echoed", () => {
		const errorLine = vi.spyOn(console, "error").mockImplementation(() => {})
		const query =
			"recent changes " +
			Array.from(
				{ length: 100 },
				(_, i) => `word${String(i).padStart(3, "0")}`,
			).join(" ")
		const boom = new Error(query.toUpperCase().split(" ").join(", "))
		try {
			let caught: unknown
			try {
				planRetrieval(query, {
					availablePaths: new Set(["hybrid", "graph"]),
					laneCoverage: {
						graph: {
							hasData: true,
							count: 1,
							lastUpdated: {
								getTime: () => {
									throw boom
								},
							} as unknown as Date,
						},
					},
				})
			} catch (err) {
				caught = err
			}
			expect(caught).toBe(boom)
			expect(errorLine).toHaveBeenCalledTimes(1)
			const logged = errorLine.mock.calls
				.map((args) => args.join(" "))
				.join("\n")
			expect(logged).toMatch(/"queryDigest":"[0-9a-f]{12}"/)
			expect(logged).toContain(`"queryLength":${query.length}`)
			expect(logged).not.toMatch(/word\d+/i)
		} finally {
			errorLine.mockRestore()
		}
	})
})
