import { describe, expect, it } from "vitest"
import {
	forgetFake,
	message,
	project,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"

describe("a chunk projector holding an older event snapshot", () => {
	it("does not undo a retraction", async () => {
		const fake = forgetFake()
		const event = message("m1", "My locker code is 4411.")
		await seedMessages(fake, event)
		const invalidAt = new Date("2026-02-01T00:00:00Z")
		await fake
			.collection("events")
			.updateOne({ eventId: "m1" }, { $set: { invalidAt } })
		await fake
			.collection("chunks")
			.updateOne({ path: "events/m1" }, { $set: { invalidAt } })

		await project(fake, event)

		expect(fake.findDoc("chunks", { path: "events/m1" })?.invalidAt).toEqual(
			invalidAt,
		)
	})
})
