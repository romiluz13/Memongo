import { describe, expect, it } from "vitest"
import { describeDriverError, safeBootText } from "./mongodb-boot-errors.js"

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

	it.each(["a", "a.", "a-", `${"a-".repeat(31)}a.`])(
		"reads a long run of %j without stalling",
		(unit) => {
			const text = unit.repeat(Math.ceil(60_000 / unit.length))
			const start = performance.now()
			expect(safeBootText(text)).toBe(text)
			describeDriverError(new Error(text), { excerpt: true })
			expect(performance.now() - start).toBeLessThan(1_000)
		},
	)

	it.each([
		["at db.example:27017 failed", "at <host> failed"],
		["a.b:27017-c.d:27018", "<host><host>"],
		["a.b:80.c.d:90", "<host>.<host>"],
		["a..b.c:80", "a..<host>"],
		["_a.b.c:80", "_a.<host>"],
		["a.b:8 a.b", "a.b:8 a.b"],
	])("replaces every host name with a port in %s", (text, safe) => {
		expect(safeBootText(text)).toBe(safe)
	})

	it("replaces a host name without a port in an excerpt", () => {
		expect(
			describeDriverError(new Error("no db-1.example.net, v1.2.3, a.b"), {
				excerpt: true,
			}),
		).toContain("no <host>, v1.2.3, a.b")
	})
})
