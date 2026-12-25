import { describe, expect, it } from "vitest"
import { parseBenchmarkTurnTimestamp } from "./mongodb-manager-benchmark.js"

describe("benchmark turn timestamps", () => {
	it("distinguishes missing timestamps from invalid explicit timestamps", () => {
		expect(parseBenchmarkTurnTimestamp(undefined)).toBeUndefined()
		expect(() => parseBenchmarkTurnTimestamp("bad")).toThrow("timestamp")
	})
})
