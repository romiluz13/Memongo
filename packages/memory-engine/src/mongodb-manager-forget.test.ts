import { describe, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import {
	AGENT,
	forgetFake,
	message,
	PREFIX,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"

captureManagerPrototype(MongoDBMemoryManager)

async function managerWithMessages() {
	const fake = forgetFake()
	await seedMessages(
		fake,
		message("mine", "My locker code is 4411."),
		message("theirs", "Their locker code is 7700.", {
			scope: "user",
			scopeRef: "user:b",
		}),
	)
	const manager = buildMockManager({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		closed: false,
		scheduleQueryCacheInvalidation: vi.fn(),
	}) as MongoDBMemoryManager
	return { fake, manager }
}

describe("manager forget and retract", () => {
	it("forgets own ids after a preview and calls another scope's id missing", async () => {
		const { fake, manager } = await managerWithMessages()
		const ids = ["events/mine", "events/theirs"]

		const preview = await manager.forget({ scope: "agent", ids })
		if (preview.kind !== "preview") throw new Error("expected a preview")
		const receipt = await manager.forget({
			scope: "agent",
			ids,
			token: preview.token,
		})

		expect(preview.missing).toEqual(["events/theirs"])
		expect(receipt).toMatchObject({
			kind: "forgotten",
			forgotten: ["events/mine"],
			missing: ["events/theirs"],
		})
		expect(fake.all("events").map((row) => row.eventId)).toEqual(["theirs"])
	})

	it("retracts own ids and calls another scope's id missing", async () => {
		const { manager } = await managerWithMessages()

		const receipt = await manager.retract({
			scope: "agent",
			ids: ["events/mine", "events/theirs"],
		})

		expect(receipt).toEqual({
			retracted: ["events/mine"],
			missing: ["events/theirs"],
		})
	})
})
