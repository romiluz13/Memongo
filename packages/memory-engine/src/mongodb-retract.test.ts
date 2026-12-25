import { describe, expect, it } from "vitest"
import { retractMemories } from "./mongodb-retract.js"
import {
	admit,
	AGENT,
	forgetFake,
	message,
	PARTITION,
	PREFIX,
	project,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"
import type { StatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

async function retract(fake: StatefulMongoFake, ids: string[]) {
	return retractMemories({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		...PARTITION,
		ids,
		admission: await admit(fake),
	})
}

describe("retract", () => {
	it("keeps a retracted message and hides it from a stale projector", async () => {
		const fake = forgetFake()
		const event = message("m1", "My locker code is 4411.")
		await seedMessages(fake, event)

		const receipt = await retract(fake, ["events/m1"])
		await project(fake, event)

		expect(receipt).toEqual({ retracted: ["events/m1"], missing: [] })
		expect(fake.findDoc("events", { eventId: "m1" })?.body).toBe(event.body)
		const invalidAt = fake.findDoc("events", { eventId: "m1" })?.invalidAt
		expect(invalidAt).toBeInstanceOf(Date)
		expect(fake.findDoc("chunks", { path: "events/m1" })?.invalidAt).toEqual(
			invalidAt,
		)
	})

	it("invalidates a fact and a procedure and keeps their history", async () => {
		const fake = forgetFake()
		await fake.collection("structured_mem").insertOne({
			agentId: AGENT,
			...PARTITION,
			type: "fact",
			key: "locker",
			value: "The locker code is 4411.",
			state: "active",
			revision: 1,
		})
		await fake.collection("procedures").insertOne({
			agentId: AGENT,
			...PARTITION,
			procedureId: "open-locker",
			name: "Open the locker",
			steps: ["enter 4411"],
			state: "active",
			revision: 1,
		})

		const receipt = await retract(fake, [
			"structured:fact:locker?scope=agent&scopeRef=agent%3Aa1",
			"procedure:open-locker",
		])

		expect(receipt.missing).toEqual([])
		expect(fake.findDoc("structured_mem", { key: "locker" })?.state).toBe(
			"invalidated",
		)
		expect(
			fake.findDoc("procedures", { procedureId: "open-locker" })?.state,
		).toBe("invalidated")
		expect(fake.all("structured_mem_revisions")).toHaveLength(1)
	})

	it("reports another scope's id as missing and changes nothing", async () => {
		const fake = forgetFake()
		await seedMessages(
			fake,
			message("m1", "Theirs.", { scope: "user", scopeRef: "user:b" }),
		)

		const receipt = await retract(fake, [
			"events/m1",
			"structured:fact:x?scope=user&scopeRef=user%3Ab",
		])

		expect(receipt.retracted).toEqual([])
		expect(receipt.missing).toHaveLength(2)
		expect(fake.findDoc("events", { eventId: "m1" })?.invalidAt).toBeUndefined()
	})

	it("refuses a memory file, whose source would restore it", async () => {
		const fake = forgetFake()

		await expect(retract(fake, ["memory/notes.md"])).rejects.toMatchObject({
			name: "UnsupportedMemoryIdError",
		})
	})
})
