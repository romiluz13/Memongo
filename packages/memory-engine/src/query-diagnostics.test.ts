import type { Db } from "mongodb"
import { describe, expect, it, vi } from "vitest"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"
import { planRetrieval } from "./mongodb-retrieval-planner.js"
import { searchV2 } from "./mongodb-search-v2.js"

// The searchV2 catch-seam test needs lane coverage to load (a failed read
// is swallowed by design) with a poisoned lastUpdated so the plan call
// throws inside the funnel's outer try.
vi.mock("./mongodb-lane-coverage.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-lane-coverage.js")>()),
	getLaneCoverage: vi.fn(),
}))

describe("planRetrieval failure diagnostics (C-002 catch seam)", () => {
	it("logs no raw query text when a lane probe fails with an echoing error", () => {
		const errorLine = vi.spyOn(console, "error").mockImplementation(() => {})
		const query = "SEARCH-NEEDLE-xyzzy recent changes"
		const boom = new Error(`lane probe failed: ${query}`)

		try {
			expect(() =>
				planRetrieval("SEARCH-NEEDLE-xyzzy recent changes", {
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
				}),
			).toThrow("lane probe failed")

			expect(errorLine).toHaveBeenCalledTimes(1)
			const logged = errorLine.mock.calls
				.map((args) => args.join(" "))
				.join("\n")
			expect(logged).toContain("planRetrieval failed")
			expect(logged).toMatch(/"queryDigest":"[0-9a-f]{12}"/)
			expect(logged).toContain(`"queryLength":${query.length}`)
			expect(logged).not.toContain("SEARCH-NEEDLE")
		} finally {
			errorLine.mockRestore()
		}
	})
})

describe("searchV2 failure diagnostics (C-002 catch seam)", () => {
	it("logs no raw query text when the search funnel fails with an echoing error", async () => {
		const errorLine = vi.spyOn(console, "error").mockImplementation(() => {})
		const query = "SEARCH-NEEDLE-xyzzy recent numbers"
		const boom = new Error(`lane sweep failed: ${query}`)
		// Poison lane coverage so planRetrieval (called inside the funnel's
		// outer try) throws an error whose message echoes the query — the
		// rethrow reaches searchV2's catch seam, which must omit error text.
		const { getLaneCoverage } = await import("./mongodb-lane-coverage.js")
		vi.mocked(getLaneCoverage).mockResolvedValue({
			lanes: {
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

		try {
			await expect(
				searchV2({} as unknown as Db, "memongo", query, "agent-1", {
					availablePaths: new Set(["hybrid", "graph"]),
					searchOptions: { capabilities: HEALTHY_TEST_CAPABILITIES },
				}),
			).rejects.toThrow("lane sweep failed")

			const logged = errorLine.mock.calls
				.map((args) => args.join(" "))
				.join("\n")
			expect(logged).toContain("searchV2 failed")
			expect(logged).toMatch(/"queryDigest":"[0-9a-f]{12}"/)
			expect(logged).toContain(`"queryLength":${query.length}`)
			expect(logged).not.toContain("SEARCH-NEEDLE")
		} finally {
			vi.mocked(getLaneCoverage).mockRestore()
			errorLine.mockRestore()
		}
	})

	it("logs no raw query text when lane coverage itself fails (inner warn, C-002 round 3)", async () => {
		const warnLine = vi.spyOn(console, "warn").mockImplementation(() => {})
		const errorLine = vi.spyOn(console, "error").mockImplementation(() => {})
		const query = "SEARCH-NEEDLE-xyzzy coverage miss"
		// Round-3 refutation finding: the inner lane-coverage catch logged
		// the raw driver message — which can echo the query-bearing filter —
		// without passing a query-safe diagnostic boundary.
		const { getLaneCoverage } = await import("./mongodb-lane-coverage.js")
		vi.mocked(getLaneCoverage).mockRejectedValue(
			new Error(`coverage read failed for filter text: ${query}`),
		)

		try {
			// The funnel swallows coverage failures (permissive fallback), so
			// the fake Db may fail further downstream — either way the inner
			// warn is the diagnostic under test.
			await searchV2({} as unknown as Db, "memongo", query, "agent-1", {
				availablePaths: new Set(["text"]),
				searchOptions: { capabilities: HEALTHY_TEST_CAPABILITIES },
			}).catch(() => {})
			const logged = warnLine.mock.calls
				.map((args) => args.join(" "))
				.join("\n")
			expect(logged).toContain("Failed to load lane coverage")
			expect(logged).toMatch(/"queryDigest":"[0-9a-f]{12}"/)
			expect(logged).toContain(`"queryLength":${query.length}`)
			expect(logged).not.toContain("SEARCH-NEEDLE")
			const outerLogged = errorLine.mock.calls
				.map((args) => args.join(" "))
				.join("\n")
			expect(outerLogged).not.toContain("SEARCH-NEEDLE")
		} finally {
			vi.mocked(getLaneCoverage).mockRestore()
			warnLine.mockRestore()
			errorLine.mockRestore()
		}
	})
})
