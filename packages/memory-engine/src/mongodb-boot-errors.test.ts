import { describe, expect, it } from "vitest"
import { safeBootText } from "./mongodb-boot-errors.js"

describe("safeBootText", () => {
	it.each([
		["at mongodb://user:pw@db.example:27017/x failed", "at <uri> failed"],
		["(mongodb+srv://db.example/x)", "(<uri>"],
		["a://b c://d", "<uri> <uri>"],
		["7mongodb://user:pw@db", "7<uri>"],
		["no address here: a+b", "no address here: a+b"],
	])("replaces every URI in %s", (text, safe) => {
		expect(safeBootText(text)).toBe(safe)
	})

	it("reads a long word without stalling", () => {
		const text = "a".repeat(60_000)
		const start = performance.now()
		expect(safeBootText(text)).toBe(text)
		expect(performance.now() - start).toBeLessThan(1_000)
	})
})
