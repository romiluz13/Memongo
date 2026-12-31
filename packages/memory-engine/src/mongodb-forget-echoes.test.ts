import { describe, expect, it } from "vitest"
import type { CanonicalEvent } from "./mongodb-events.js"
import {
	forgetMemories,
	type ForgetPreview,
	type ForgetReceipt,
} from "./mongodb-forget.js"
import { writeStructuredMemory } from "./mongodb-structured-memory.js"
import {
	admit,
	AGENT,
	fact,
	forgetFake,
	message,
	PARTITION,
	PREFIX,
} from "./test-helpers/forget-fixtures.js"
import type { StatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

const ECHO =
	"a later reply that uses words of a forgotten text and may repeat it"
// For an item with no time to start from, "later" would not be true.
const UNDATED = "a reply that uses words of a forgotten text and may repeat it"
const SECRET = "My door code is 4417, keep it"

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute))

const user = (
	id: string,
	body: string,
	minute: number,
	overrides: Partial<CanonicalEvent> = {},
) => message(id, body, { timestamp: at(minute), ...overrides })

const reply = (
	id: string,
	body: string,
	minute: number,
	overrides: Partial<CanonicalEvent> = {},
) => user(id, body, minute, { role: "assistant", ...overrides })

/** `count` rows, one a minute from `minute`, with ids that sort in that order. */
const many = (
	count: number,
	minute: number,
	row: typeof user,
	body: string,
	prefix: string,
) =>
	Array.from({ length: count }, (_, i) =>
		row(`${prefix}${String(i).padStart(4, "0")}`, body, minute + i),
	)

/** The secret, its immediate reply, and whatever a test adds after them. */
async function conversation(
	secret: string,
	...later: CanonicalEvent[]
): Promise<StatefulMongoFake> {
	const fake = forgetFake()
	for (const event of [
		user("m1", secret, 10),
		reply("m2", "Noted.", 11),
		...later,
	])
		await fake.collection("events").insertOne({ ...event })
	return fake
}

async function preview(fake: StatefulMongoFake, ids = ["events/m1"]) {
	return (await forgetMemories({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		...PARTITION,
		ids,
		admission: await admit(fake),
	})) as ForgetPreview
}

async function confirm(fake: StatefulMongoFake, ids: string[], token: string) {
	return (await forgetMemories({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		...PARTITION,
		ids,
		token,
		admission: await admit(fake),
	})) as ForgetReceipt
}

const stored = (fake: StatefulMongoFake) =>
	fake.all("events").map((row) => row.eventId)

const echoed = (result: ForgetPreview) =>
	result.related
		.filter((row) => row.reason === ECHO || row.reason === UNDATED)
		.map((row) => row.id)

const reasonOf = (result: ForgetPreview, id: string) =>
	result.related.find((row) => row.id === id)?.reason

/** The fact "pin" takes each value in turn, citing a message or none. */
async function writePin(
	fake: StatefulMongoFake,
	...versions: Array<[value: string, source?: string]>
) {
	for (const [index, [value, source]] of versions.entries()) {
		await writeStructuredMemory({
			db: fake.db,
			prefix: PREFIX,
			embeddingMode: "automated",
			entry: {
				type: "fact",
				key: "pin",
				value,
				agentId: AGENT,
				...PARTITION,
				...(source ? { sourceEventIds: [source] } : {}),
				validFrom: new Date(Date.UTC(2026, index, 1)),
			},
		})
		// Audit rows are ordered by their time, which two fake writes can share.
		await new Promise((resolve) => setTimeout(resolve, 2))
	}
}

// Forgetting the fact, or a message that it cites, which takes the fact too.
const ROUTES = [
	["the fact", "structured:fact:pin"],
	["a message it cites", "events/m5"],
] as const

/** A reply before every message the fact cites, and one between them. */
const doorConversation = () =>
	conversation(
		"Remember how I get in",
		reply("m0", "Room 4417 is booked, or try 9928.", 5),
		reply("m3", "Use 4417 at the side door", 30),
		user("m5", "It changed today", 500),
	)

describe.each(ROUTES)("a forget preview of %s", (_, id) => {
	it("gives a fact no bound when an earlier value cited no message", async () => {
		const fake = await doorConversation()
		await writePin(fake, ["Door code 4417"], ["Door code 9928", "m5"])

		const result = await preview(fake, [id])

		expect(echoed(result)).toContain("events/m3")
		expect(reasonOf(result, "events/m3")).toBe(UNDATED)
	})

	it("looks from the earliest message that any value cites", async () => {
		const fake = await doorConversation()
		await writePin(fake, ["Door code 4417", "m1"], ["Door code 9928", "m5"])

		const result = await preview(fake, [id])

		expect(echoed(result)).toEqual(["events/m3"])
		expect(reasonOf(result, "events/m3")).toBe(ECHO)
	})
})

describe("later replies in a forget preview", () => {
	// The stored fact keeps the earlier citation; only the audit row of the
	// write says that the new value had none.
	it("gives a fact no bound when a later value cited no message", async () => {
		const fake = await doorConversation()
		await writePin(fake, ["Door code 4417", "m1"], ["Door code 9928"])

		const result = await preview(fake, ["structured:fact:pin"])

		expect(echoed(result)).toEqual(["events/m3", "events/m0"])
		expect(reasonOf(result, "events/m0")).toBe(UNDATED)
	})

	it("lists a later reply that uses the forgotten door code", async () => {
		const fake = await conversation(
			SECRET,
			user("m3", "How do I get in tonight?", 20),
			reply("m4", "Use 4417 at the side door", 21),
		)

		const result = await preview(fake)

		expect(result.related).toContainEqual({
			id: "events/m4",
			kind: "message",
			text: "Use 4417 at the side door",
			reason: ECHO,
		})
		expect(result.items.map((row) => row.id)).toEqual(["events/m1"])
		expect(result.moreRelated).toBe(false)
	})

	it("leaves out a reply that shares only one ordinary long word", async () => {
		const fake = await conversation(
			"The spare key is under the greenhouse",
			reply("m4", "The greenhouse opens at nine.", 21),
		)

		expect(echoed(await preview(fake))).toEqual([])
	})

	it("lists a reply that shares two distinct long words", async () => {
		const fake = await conversation(
			"The spare key is under the greenhouse, beside the wheelbarrow",
			reply("m4", "Look in the Greenhouse, by the WHEELBARROW.", 21),
		)

		expect(echoed(await preview(fake))).toEqual(["events/m4"])
	})

	it("does not count a stop word as a long word", async () => {
		const fake = await conversation(
			"You should water the greenhouse",
			reply("m4", "You should see the greenhouse.", 21),
		)

		expect(echoed(await preview(fake))).toEqual([])
	})

	it("leaves out a reply that shares only a number of two characters", async () => {
		const fake = await conversation(
			"My seat is 42",
			reply("m4", "Chapter 42 is next.", 21),
		)

		expect(echoed(await preview(fake))).toEqual([])
	})

	it.each([
		["another scope ref", { scopeRef: "agent:other" }],
		["another scope", { scope: "user" as const }],
		["another agent", { agentId: "a2" }],
	])("leaves out a reply of %s", async (_, owner) => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Use 4417 at the side door", 21, owner),
		)

		expect(echoed(await preview(fake))).toEqual([])
	})

	it("leaves out a reply from before the forgotten message", async () => {
		const fake = await conversation(
			SECRET,
			reply("m0", "Room 4417 is booked.", 5),
			reply("m3", "Understood.", 10),
			reply("m4", "Use 4417 at the side door", 10),
		)

		expect(echoed(await preview(fake))).toEqual(["events/m4"])
	})

	it("looks from the time of the earliest forgotten message", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Use 4417 at the side door", 20),
			user("m5", "The alarm word is bluebird", 30),
			reply("m6", "Understood.", 31),
		)

		const result = await preview(fake, ["events/m5", "events/m1"])

		expect(echoed(result)).toEqual(["events/m4"])
	})

	it("takes no words from a forgotten assistant message", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Your booking reference is XK993", 20),
			reply("m5", "XK993 is confirmed.", 30),
		)

		const result = await preview(fake, ["events/m1", "events/m4"])

		expect(echoed(result)).toEqual([])
	})

	it("uses the words of a forgotten fact's value", async () => {
		const fake = await conversation(
			"Remember how I get in",
			reply("m4", "Use 4417 at the side door", 21),
		)
		await fake
			.collection("structured_mem")
			.insertOne(fact("door", "Door code 4417", ["m1"]))

		const result = await preview(fake, ["structured:fact:door"])

		expect(echoed(result)).toEqual(["events/m4"])
	})

	// "The spare key is under the porch, near the greenhouse."
	it("compares words of another script without regard to case", async () => {
		const fake = await conversation(
			"Запасной ключ лежит под крыльцом, возле теплицы",
			reply("m4", "Посмотрите под КРЫЛЬЦОМ и у Теплицы.", 21),
		)

		expect(echoed(await preview(fake))).toEqual(["events/m4"])
	})

	it("matches a word however its accents are encoded", async () => {
		const secret = "La clé est derrière la bibliothèque, près de la cafétéria"
		const fake = await conversation(
			secret.normalize("NFC"),
			reply("m4", "Derrière la bibliothèque.".normalize("NFD"), 21),
		)

		expect(echoed(await preview(fake))).toEqual(["events/m4"])
	})

	it("lists the 20 newest, newest first, and says more exist", async () => {
		const fake = await conversation(
			SECRET,
			...many(21, 20, reply, "Use 4417 at the side door", "r"),
		)

		const result = await preview(fake)

		const newest = Array.from(
			{ length: 20 },
			(_, i) => `events/r${String(20 - i).padStart(4, "0")}`,
		)
		expect(echoed(result)).toEqual(newest)
		expect(result.moreRelated).toBe(true)
	})

	it.each([
		[99, false],
		[130, true],
	])("keeps room of its own beside %i repeats", async (count, more) => {
		const fake = await conversation(
			SECRET,
			...many(count, 20, user, `Again: ${SECRET}`, "c"),
			...many(20, 500, reply, "Use 4417 at the side door", "z"),
		)

		const result = await preview(fake)

		expect(echoed(result)).toHaveLength(20)
		// The repeats and the immediate reply keep the 100 places they had.
		expect(result.related).toHaveLength(120)
		expect(result.moreRelated).toBe(more)
	})

	it("lists a reply once, under the reason it already had", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", `You said: ${SECRET}`, 21),
		)

		const result = await preview(fake)

		expect(result.related.map((row) => row.id)).toEqual(
			["events/m4", "events/m2"].sort(),
		)
		expect(echoed(result)).toEqual([])
	})

	it("does not list a reply that is being forgotten", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Use 4417 at the side door", 21),
		)

		const result = await preview(fake, ["events/m1", "events/m4"])

		expect(result.related.map((row) => row.id)).toEqual(["events/m2"])
	})

	// With "old" and the immediate reply, 998 newer replies make 1000.
	it.each([
		[998, ["events/old"], false],
		[999, ["events/old"], true],
		[1000, [], true],
	])(
		"reads the newest 1000 replies (%i newer ones)",
		async (newer, found, more) => {
			const fake = await conversation(
				SECRET,
				reply("old", "Use 4417 at the side door", 20),
			)
			await fake
				.collection("events")
				.insertMany(many(newer, 30, reply, "Nothing to add.", "n"))

			const result = await preview(fake)

			expect(echoed(result)).toEqual(found)
			expect(result.moreRelated).toBe(more)
		},
	)

	it("compares whole words", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Order 44170 shipped as A4417.", 21),
		)

		expect(echoed(await preview(fake))).toEqual([])
	})

	it("keeps a listed reply that the confirm does not name", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Use 4417 at the side door", 21),
		)
		const { token } = await preview(fake)

		const receipt = await confirm(fake, ["events/m1"], token)

		expect(receipt.forgotten).toEqual(["events/m1"])
		expect(stored(fake)).toContain("m4")
	})

	it("forgets a listed reply that a second preview and confirm name", async () => {
		const fake = await conversation(
			SECRET,
			reply("m4", "Use 4417 at the side door", 21),
		)
		const chosen = ["events/m1", "events/m4"]
		const { token } = await preview(fake, chosen)

		const receipt = await confirm(fake, chosen, token)

		expect(receipt.forgotten.sort()).toEqual(chosen)
		expect(stored(fake)).toEqual(["m2"])
	})

	it("reads the newest replies for a fact that no message is forgotten with", async () => {
		const fake = await conversation(
			"Hello there",
			reply("m4", "Use 4417 at the side door", 21),
		)
		await fake
			.collection("structured_mem")
			.insertOne(fact("door", "Door code 4417"))

		const result = await preview(fake, ["structured:fact:door"])

		expect(result.items.map((row) => row.id)).toEqual(["structured:fact:door"])
		expect(echoed(result)).toEqual(["events/m4"])
	})

	it.each([
		["has no source", undefined],
		["cites a message that is gone", ["gone"]],
	])(
		"gives a fact that %s no bound, whatever else is forgotten",
		async (_, sources) => {
			const fake = await conversation(
				"Hello there",
				reply("m3", "Use 4417 at the side door", 30),
				user("m5", "The alarm word is bluebird", 500),
			)
			await fake
				.collection("structured_mem")
				.insertOne(fact("door", "Door code 4417", sources))

			const result = await preview(fake, ["structured:fact:door", "events/m5"])

			expect(echoed(result)).toEqual(["events/m3"])
			expect(reasonOf(result, "events/m3")).toBe(UNDATED)
		},
	)

	it("looks for a fact's words from the message it cites", async () => {
		const fake = await conversation(
			"Remember how I get in",
			reply("m0", "Room 4417 is booked.", 5),
			reply("m3", "Use 4417 at the side door", 30),
			user("m5", "The alarm word is bluebird", 500),
		)
		await fake
			.collection("structured_mem")
			.insertOne(fact("door", "Door code 4417", ["m1"]))

		const result = await preview(fake, ["structured:fact:door", "events/m5"])

		expect(echoed(result)).toEqual(["events/m3"])
		expect(reasonOf(result, "events/m3")).toBe(ECHO)
	})

	// The bound of one forgotten item says nothing about another's words.
	it("looks for a message's words only after that message", async () => {
		const fake = await conversation(
			SECRET,
			reply("m3", "The bluebird sanctuary closes early.", 20),
			user("m5", "Alarm phrase: bluebird sanctuary", 500),
		)

		const result = await preview(fake, ["events/m1", "events/m5"])

		expect(echoed(result)).toEqual([])
	})

	it("says nothing more exists when there is no word to look for", async () => {
		const fake = await conversation(
			"Hello there",
			...many(1001, 30, reply, "Nothing to add.", "n"),
		)
		await fake.collection("structured_mem").insertOne(fact("color", "Blue"))

		const result = await preview(fake, ["structured:fact:color"])

		expect(result.related).toEqual([])
		expect(result.moreRelated).toBe(false)
	})

	it("does not take please and remember for a repeat", async () => {
		const fake = await conversation(
			"Please remember my door code is 4417",
			reply("m4", "Please remember to lock up", 21),
			reply("m5", "Use 4417 at the side door", 22),
		)

		expect(echoed(await preview(fake))).toEqual(["events/m5"])
	})

	it.each([
		["Do not forget the greenhouse", "Do not forget to see the greenhouse."],
		["I forgot the greenhouse", "You forgot the greenhouse."],
	])("does not count forget or forgot: %s", async (secret, answer) => {
		const fake = await conversation(secret, reply("m4", answer, 21))

		expect(echoed(await preview(fake))).toEqual([])
	})
})
