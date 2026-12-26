// What the agent receives from a query bundle. The search is stubbed with hits
// built by the real event mapper; slate, recent events and neighbor lookups run
// against the modeled Db.
import type { Document } from "mongodb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
	hits: [] as unknown[],
	asked: [] as number[],
}))
vi.mock("./mongodb-write-fence.js", () => ({
	captureAdmissionToken: vi.fn(async ({ agentId }: { agentId: string }) => ({
		kind: "admission",
		agentId,
		epoch: 1,
	})),
}))
vi.mock("./mongodb-recall-traces.js", () => ({
	recordRecallTrace: vi.fn(async () => "trace"),
}))
vi.mock("./mongodb-search-v2.js", () => ({
	searchV2: vi.fn(async (...args: unknown[]) => {
		const { maxResults } = args[4] as { maxResults: number }
		state.asked.push(maxResults)
		return {
			results: state.hits.slice(0, maxResults),
			metadata: { pathsExecuted: ["hybrid"], resultsByPath: {} },
		}
	}),
}))

import { findRoundPartners } from "./mongodb-context-expansion.js"
import { writeEventsBatch } from "./mongodb-events.js"
import { MongoDBManagerLifecycleOps } from "./mongodb-manager-lifecycle.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { mapEventSearchDocToResult } from "./mongodb-search-ranking.js"
import {
	createSearchModelDb,
	type SearchModelDb,
} from "./test-helpers/search-model-db.js"
import type {
	MemoryContextBundle,
	MemoryContextBundleRequest,
} from "./types.js"

const AGENT = "a1"
const START = Date.parse("2026-01-01T00:00:00Z")

let model: SearchModelDb
let events: Document[]

function ops() {
	const host = {
		db: model.db,
		prefix: "test_",
		agentId: AGENT,
		config: {
			mongodb: {
				kb: { enabled: false },
				episodes: { enabled: false },
				graph: { enabled: false, maxGraphDepth: 0 },
				relevance: { telemetry: { queryPrivacyMode: "none" } },
			},
		},
		buildV2AvailablePaths: () => new Set(),
		buildConversationChunkFilter: () => ({}),
		buildScopeAwareBridgeChunkFilter: () => ({}),
		getBridgeChunkBudget: () => 0,
		requestCapabilities: async () => ({}),
	}
	return new MongoDBManagerLifecycleOps(host as unknown as MongoDBManagerHost)
}

type Turn = { id: string; role: "user" | "assistant"; body: string }

/** One session of turns, one minute apart, in the given scope. */
async function session(
	sessionId: string,
	turns: Turn[],
	options: {
		minute?: number
		scope?: "agent" | "session"
		override?: Document
	} = {},
) {
	const scope = options.scope ?? "agent"
	const docs = turns.map((turn, index) => ({
		agentId: AGENT,
		scope,
		scopeRef: scope === "agent" ? `agent:${AGENT}` : `session:${sessionId}`,
		sessionId,
		eventId: turn.id,
		role: turn.role,
		body: turn.body,
		timestamp: new Date(START + ((options.minute ?? 0) + index) * 60_000),
		...options.override,
	}))
	events.push(...docs)
	await model.seed("events", docs)
}

function hits(...ids: string[]) {
	state.hits = ids.map((id) => {
		const doc = events.find((event) => event.eventId === id) as Document
		return mapEventSearchDocToResult(
			{ ...doc, score: 0.9 },
			"turn-fusion",
		) as unknown
	})
}

async function fullSlate() {
	await model.seed(
		"structured_mem",
		[1, 2, 3, 4].map((n) => ({
			agentId: AGENT,
			scope: "agent",
			scopeRef: `agent:${AGENT}`,
			type: "fact",
			key: `standing-fact-${n}`,
			value: `standing fact ${n} `.repeat(40),
			salience: "critical",
			state: "active",
			updatedAt: new Date(START),
		})),
	)
}

const bundle = (request: MemoryContextBundleRequest = {}) =>
	ops().buildContextBundle({ query: "what did I say?", ...request })

const tokensOf = (text: string) => Math.ceil(text.length / 4)
const shown = (result: MemoryContextBundle, id: string) =>
	result.rendered.split(`("events/${id}")`).length - 1
const evidenceItems = (result: MemoryContextBundle) =>
	result.sections
		.filter((section) => section.kind === "query-evidence")
		.reduce((total, section) => total + section.items.length, 0)
const words = (word: string, chars: number) =>
	`${word} `.repeat(Math.ceil(chars / (word.length + 1))).trim()

beforeEach(() => {
	model = createSearchModelDb()
	events = []
	state.hits = []
	state.asked = []
	vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
	model.expectNoModelErrors()
	vi.restoreAllMocks()
})

describe("budget", () => {
	it("shows the whole evidence turn although the slate is full", async () => {
		await fullSlate()
		const body = words("pelican", 1500)
		await session("s1", [{ id: "u1", role: "user", body }])
		hits("u1")

		const result = await bundle()

		expect(result.metadata.tokenBudget).toBe(4000)
		expect(result.rendered).toContain(body)
	})

	it.each([
		[undefined, 4000],
		[300, 300],
		[9000, 9000],
		[90_000, 16_000],
	])("tokenBudget %s reports %s and is not exceeded", async (asked, used) => {
		await fullSlate()
		await session(
			"s1",
			Array.from({ length: 60 }, (_, n) => ({
				id: `t${n}`,
				role: n % 2 ? ("assistant" as const) : ("user" as const),
				body: words(`turn${n}`, 100 + ((n * 977) % 3000)),
			})),
		)
		hits(...Array.from({ length: 50 }, (_, n) => `t${(n * 7) % 60}`))

		const result = await bundle({
			maxEvidenceItems: 50,
			...(asked ? { tokenBudget: asked } : {}),
		})

		expect(result.metadata.tokenBudget).toBe(used)
		expect(tokensOf(result.rendered)).toBeLessThanOrEqual(used)
		expect(result.metadata.estimatedTokensUsed).toBe(tokensOf(result.rendered))
	})

	it("keeps 450 for a bundle with neither query nor wake-up", async () => {
		const result = await ops().buildContextBundle({})
		expect(result.metadata.tokenBudget).toBe(450)
	})

	it("searches 50 candidates and lets the budget decide how many are shown", async () => {
		await session(
			"s1",
			Array.from({ length: 60 }, (_, n) => ({
				id: `t${n}`,
				role: "user" as const,
				body: `short note ${n}`,
			})),
		)
		hits(...events.map((event) => event.eventId as string))

		const result = await bundle()

		expect(state.asked).toEqual([50])
		expect(evidenceItems(result)).toBe(50)
	})

	it("caps the hits shown at an explicit maxEvidenceItems, at most 50, and searches the same 50 for any", async () => {
		await session(
			"s1",
			Array.from({ length: 60 }, (_, n) => ({
				id: `t${n}`,
				role: "user" as const,
				body: `short note ${n}`,
			})),
		)
		hits(...events.map((event) => event.eventId as string))

		expect(evidenceItems(await bundle({ maxEvidenceItems: 3 }))).toBe(3)
		expect(evidenceItems(await bundle({ maxEvidenceItems: 500 }))).toBe(50)
		expect(state.asked).toEqual([50, 50])
	})

	it("holds the other sections to a quarter when evidence needs the room", async () => {
		await fullSlate()
		await session(
			"s1",
			Array.from({ length: 20 }, (_, n) => ({
				id: `t${n}`,
				role: "user" as const,
				body: words(`note${n}`, 800),
			})),
		)
		hits(...events.map((event) => event.eventId as string))

		const result = await bundle({ tokenBudget: 2000 })
		const others = result.sections
			.filter((section) => section.kind !== "query-evidence")
			.reduce((total, section) => total + section.estimatedTokens, 0)

		expect(others).toBeGreaterThan(0)
		expect(others).toBeLessThanOrEqual(500)
	})

	it("gives the other sections the room evidence does not need", async () => {
		await fullSlate()
		await session("s1", [{ id: "u1", role: "user", body: "one short note" }])
		hits("u1")

		const result = await bundle({ tokenBudget: 2000 })
		const slate = result.sections.find((s) => s.kind === "active-slate")

		expect(slate?.items).toHaveLength(4)
		expect(slate?.estimatedTokens).toBeGreaterThan(500)
	})
})

/** Two sessions of two exchanges each, then six later turns that fill recent events. */
async function conversations(scope: "agent" | "session" = "agent") {
	const talk = (prefix: string): Turn[] => [
		{ id: `${prefix}-q1`, role: "user", body: `${prefix} first question` },
		{ id: `${prefix}-a1`, role: "assistant", body: `${prefix} first reply` },
		{ id: `${prefix}-q2`, role: "user", body: `${prefix} second question` },
		{ id: `${prefix}-a2`, role: "assistant", body: `${prefix} second reply` },
	]
	await session("older", talk("older"), { scope })
	await session("newer", talk("newer"), { scope, minute: 100 })
	await session(
		"later",
		Array.from({ length: 6 }, (_, n) => ({
			id: `later-${n}`,
			role: n % 2 ? ("assistant" as const) : ("user" as const),
			body: `later chatter ${n}`,
		})),
		{ scope, minute: 200 },
	)
}

const evidencePaths = (result: MemoryContextBundle) =>
	result.sections
		.filter((section) => section.kind === "query-evidence")
		.flatMap((section) => section.items.map((item) => item.path))
const paths = (...ids: string[]) => ids.map((id) => `events/${id}`)

describe("question-and-answer pairs", () => {
	it("delivers a user hit with the reply that follows it", async () => {
		await conversations()
		hits("older-q2")

		const result = await bundle()

		expect(evidencePaths(result)).toEqual(paths("older-q2", "older-a2"))
		expect(result.rendered).toContain("older second reply")
		expect(result.metadata.failures).toEqual([])
	})

	it("delivers an assistant hit with the question before it", async () => {
		await conversations()
		hits("older-a1")

		expect(evidencePaths(await bundle())).toEqual(paths("older-q1", "older-a1"))
	})

	it("pairs in session scope too, without the turns around the exchange", async () => {
		await conversations("session")
		hits("older-q2")

		const result = await bundle({ scope: "session", sessionId: "older" })

		expect(evidencePaths(result)).toEqual(paths("older-q2", "older-a2"))
	})

	it("leaves a hit alone when the neighbor on that side is not its counterpart", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: "first of two questions" },
			{ id: "u2", role: "user", body: "second of two questions" },
		])
		hits("u1")

		expect(evidencePaths(await bundle())).toEqual(paths("u1"))
	})

	it("never pairs with an expired turn or another tenant's turn", async () => {
		await session("s1", [{ id: "u1", role: "user", body: "question" }])
		await session("s1", [{ id: "gone", role: "assistant", body: "expired" }], {
			minute: 1,
			override: { expiresAt: new Date(START) },
		})
		await session("s2", [{ id: "u2", role: "user", body: "question" }])
		await session("s2", [{ id: "theirs", role: "assistant", body: "secret" }], {
			minute: 1,
			override: { agentId: "a2", scopeRef: "agent:a2" },
		})
		hits("u1", "u2")

		const result = await bundle()

		expect(evidencePaths(result)).toEqual(paths("u1", "u2"))
		expect(result.rendered).not.toContain("secret")
	})

	it("does not let a partner take a hit's place under maxEvidenceItems", async () => {
		await conversations()
		hits("newer-q1", "older-q1")

		const result = await bundle({ maxEvidenceItems: 2 })

		expect(evidencePaths(result)).toEqual(
			paths("older-q1", "older-a1", "newer-q1", "newer-a1"),
		)
	})

	it("drops the partner, not the hit, when only the hit fits", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: "the question" },
			{ id: "a1", role: "assistant", body: words("long", 4000) },
		])
		hits("u1")

		expect(evidencePaths(await bundle({ tokenBudget: 300 }))).toEqual(
			paths("u1"),
		)
	})

	it("cuts a reply hit that does not fit, and keeps its question with it", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: words("short", 390) },
			{ id: "a1", role: "assistant", body: words("reply", 900) },
		])
		hits("a1")

		const result = await bundle({ tokenBudget: 300 })

		expect(evidencePaths(result)).toEqual(paths("u1", "a1"))
		expect(result.rendered).not.toContain(words("reply", 900))
		expect(result.metadata.truncated).toBe(true)
	})

	it("admits every hit before any reply, leaving out the reply that does not fit", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: "the first question" },
			{ id: "a1", role: "assistant", body: words("reply", 600) },
		])
		await session(
			"s2",
			[{ id: "u2", role: "user", body: words("note", 400) }],
			{
				minute: 10,
			},
		)
		hits("u1", "u2")

		const result = await bundle({ tokenBudget: 300 })

		expect(evidencePaths(result)).toEqual(paths("u1", "u2"))
		expect(result.metadata.truncated).toBe(true)
	})

	it("delivers a later assistant turn with the user turn it answers", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: "the question" },
			{ id: "a1", role: "assistant", body: "let me check" },
			{ id: "a2", role: "assistant", body: "yes, the second one" },
		])
		hits("a2")

		expect(evidencePaths(await bundle())).toEqual(paths("u1", "a2"))
	})

	it("delivers alone an assistant turn that opens its session", async () => {
		await session("s0", [{ id: "u0", role: "user", body: "another talk" }])
		await session("s1", [{ id: "a1", role: "assistant", body: "welcome" }], {
			minute: 10,
		})
		hits("a1")

		expect(evidencePaths(await bundle())).toEqual(paths("a1"))
	})

	it("renders turns in time order with date and author, whatever the search order", async () => {
		await conversations()
		hits("newer-a2", "older-q1")

		const result = await bundle()

		expect(evidencePaths(result)).toEqual(
			paths("older-q1", "older-a1", "newer-q2", "newer-a2"),
		)
		expect(result.rendered).toContain(
			'- [user] [2026-01-01 00:00] "older first question" ("events/older-q1")\n- [agent] [2026-01-01 00:01] "Assistant: older first reply" {trust:medium} ("events/older-a1")\n',
		)
	})

	it("writes one line per turn whose id resolves to that turn's event", async () => {
		await conversations()
		hits("older-q1", "newer-a2")

		const result = await bundle()
		const lines = result.rendered
			.split("## Conversation Evidence\n")[1]
			.split("\n\n")[0]
			.split("\n")
			.filter((line) => line.startsWith("- "))
		const ids = lines.map((line) => {
			const [, id] = line.match(/\("events\/([^"]+)"\)$/) ?? []
			const event = events.find((doc) => doc.eventId === id)
			expect(line).toContain(event?.body)
			expect(line.split(id)).toHaveLength(2)
			expect(line).not.toContain("event:")
			return id
		})

		expect(ids).toEqual(["older-q1", "older-a1", "newer-q2", "newer-a2"])
	})

	it("renders no turn twice across sections", async () => {
		await conversations()
		hits("later-4", "later-5", "older-q1", "older-a1")

		const result = await bundle()
		const rendered = events.map((e) => shown(result, e.eventId))

		expect(Math.max(...rendered)).toBe(1)
		for (const id of ["later-4", "later-5", "older-q1", "older-a1"]) {
			expect(shown(result, id)).toBe(1)
		}
	})

	it("keeps facts apart from conversation turns, each with its author", async () => {
		await conversations()
		hits("older-q1")
		state.hits.push({
			path: "structured:fact:pet",
			startLine: 0,
			endLine: 0,
			score: 0.5,
			snippet: "has a pelican",
			source: "structured",
			derivation: "user-extracted",
		})

		const evidence = (await bundle()).sections.filter(
			(section) => section.kind === "query-evidence",
		)

		expect(evidence.map((section) => section.title)).toEqual([
			"Conversation Evidence",
			"Direct Evidence",
		])
		expect(evidence.map((section) => section.items.length)).toEqual([2, 1])
	})
})

describe("a reply is shown only under its own question", () => {
	const car: Turn[] = [
		{ id: "u0", role: "user", body: "Should I sell the car?" },
		{ id: "a0", role: "assistant", body: "No, keep it." },
	]
	const hidden = { override: { expiresAt: new Date(START) } }

	it("shows a reply alone when its question is hidden", async () => {
		await session("s1", car)
		await session("s1", [{ id: "u1", role: "user", body: "quit?" }], {
			minute: 5,
			...hidden,
		})
		await session("s1", [{ id: "a1", role: "assistant", body: "Yes." }], {
			minute: 6,
		})
		hits("a1")

		expect(evidencePaths(await bundle())).toEqual(paths("a1"))
	})

	it("shows a reply alone when it shares its time with the question", async () => {
		await session("s1", car)
		await session("s1", [{ id: "zz-u1", role: "user", body: "quit?" }], {
			minute: 5,
		})
		await session("s1", [{ id: "b-a1", role: "assistant", body: "Yes." }], {
			minute: 5,
		})
		hits("b-a1")

		expect(evidencePaths(await bundle())).toEqual(paths("b-a1"))
	})

	it("gives a user hit no reply that follows a hidden question", async () => {
		await session("s1", [{ id: "u0", role: "user", body: "sell?" }])
		await session("s1", [{ id: "u1", role: "user", body: "quit?" }], {
			minute: 5,
			...hidden,
		})
		await session("s1", [{ id: "a1", role: "assistant", body: "Yes." }], {
			minute: 6,
		})
		hits("u0")

		expect(evidencePaths(await bundle())).toEqual(paths("u0"))
	})

	it("gives a user hit no reply that shares its time with another question", async () => {
		await session("s1", [{ id: "u0", role: "user", body: "sell?" }])
		await session("s1", [{ id: "zz-u1", role: "user", body: "quit?" }], {
			minute: 5,
		})
		await session("s1", [{ id: "b-a1", role: "assistant", body: "Yes." }], {
			minute: 5,
		})
		hits("u0")

		expect(evidencePaths(await bundle())).toEqual(paths("u0"))
	})

	it.each([
		[8, ["u1", "a8"]],
		[9, ["a9"]],
	])("looks 8 turns back for the question of reply %i", async (n, shown) => {
		await session("s1", [
			{ id: "u1", role: "user", body: "fix the build" },
			...Array.from({ length: n }, (_, i) => ({
				id: `a${i + 1}`,
				role: "assistant" as const,
				body: `step ${i + 1}`,
			})),
		])
		hits(`a${n}`)

		expect(evidencePaths(await bundle())).toEqual(paths(...shown))
	})
})

describe("a question too long to show with its reply", () => {
	const paste = `${words("start", 395)} ${words("tail", 17_000)}`
	const talk: Turn[] = [
		{ id: "u1", role: "user", body: paste },
		{ id: "a1", role: "assistant", body: "the port is 8001" },
		{ id: "a2", role: "assistant", body: "the port is 8002" },
	]
	const cutLine = `- [user] [2026-01-01 00:00] "${paste.slice(0, 400)}" {cut} ("events/u1")`

	it("is cut to 400 characters so its replies are shown in full", async () => {
		await session("s1", talk)
		hits("a2", "a1")

		const result = await bundle()
		const items = result.sections
			.filter((section) => section.kind === "query-evidence")
			.flatMap((section) => section.items)

		expect(evidencePaths(result)).toEqual(paths("u1", "a1", "a2"))
		// A question read as a partner carries its role label and its own trust.
		expect(result.rendered).toContain(
			`- [user] [2026-01-01 00:00] "${`User: ${paste}`.slice(0, 400)}" {cut} {trust:medium} ("events/u1")\n`,
		)
		expect(result.rendered).toContain("the port is 8001")
		expect(items.map((item) => item.metadata?.cut)).toEqual([
			true,
			undefined,
			undefined,
		])
		expect(result.metadata.truncated).toBe(true)
	})

	it("is cut the same way when the question is the hit", async () => {
		await session("s1", talk.slice(0, 2))
		hits("u1")

		const result = await bundle()

		expect(evidencePaths(result)).toEqual(paths("u1", "a1"))
		expect(result.rendered).toContain(`${cutLine}\n`)
	})
})

/** mulberry32: a failing case is the same on every run. */
function random(seed: number) {
	let state = seed
	return (below: number) => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * below
	}
}

/** Sessions of exchanges of very different lengths, and hits on any of them. */
async function randomSearch(seed: number) {
	const next = random(seed)
	const pick = (below: number) => Math.floor(next(below))
	const length = () =>
		[20 + pick(200), 200 + pick(600), 800 + pick(3000), 4000 + pick(16_000)][
			pick(4)
		]
	model = createSearchModelDb()
	events = []
	for (let s = 0; s < 1 + pick(4); s++) {
		await session(
			`s${s}`,
			Array.from({ length: 2 + pick(8) }, (_, n) => ({
				id: `s${s}-t${n}`,
				role: next(1) < 0.5 ? ("user" as const) : ("assistant" as const),
				body: words(`s${s}t${n}`, length()),
			})),
			{ minute: s * 100 },
		)
	}
	const ids = events
		.map((event) => [next(1), event.eventId as string] as const)
		.sort(([a], [b]) => a - b)
		.map(([, id]) => id)
	hits(...ids.slice(0, 1 + pick(ids.length)))
	return { maxEvidenceItems: 1 + pick(30) }
}

// A short turn that only filled the room of a truncated bundle is whole too, so
// what a larger budget must keep is told by length.
const shownInFull = (result: MemoryContextBundle) =>
	result.sections
		.filter((section) => section.kind === "query-evidence")
		.flatMap((section) => section.items)
		.filter(
			(item) =>
				!item.metadata?.cut &&
				(!result.metadata.truncated || item.summary.length > 400),
		)
		.map((item) => item.path as string)

describe("a larger budget", () => {
	const budgets = [
		128, 200, 300, 450, 700, 1000, 1500, 2000, 2500, 3000, 4000, 5500, 8000,
		12_000, 16_000,
	]

	// The other sections take up to a quarter of the budget, in whole items, so
	// with them the room for evidence is sure to grow only from 4/3 the budget.
	it.each([
		["shows in full every turn a smaller one showed", false, 1],
		["does so from four thirds up beside the other sections", true, 4 / 3],
	])("%s", async (_name, withSlate, step) => {
		let compared = 0
		for (let seed = 1; seed <= 60; seed++) {
			const request = await randomSearch(seed)
			if (withSlate) await fullSlate()
			const shownAt: Array<[number, string[]]> = []
			for (const tokenBudget of budgets) {
				const result = await bundle({ ...request, tokenBudget })
				expect(tokensOf(result.rendered)).toBeLessThanOrEqual(tokenBudget)
				shownAt.push([tokenBudget, shownInFull(result)])
			}
			for (const [small, before] of shownAt) {
				for (const [large, after] of shownAt) {
					if (large <= small || large < small * step) continue
					compared += before.length
					const lost = before.filter((path) => !after.includes(path))
					expect({ seed, small, large, lost }).toEqual({
						seed,
						small,
						large,
						lost: [],
					})
				}
			}
		}
		expect(compared).toBeGreaterThan(1000)
	})

	// A user turn found needs no other turn, so it is left out only when not
	// even its cut line fits what the other sections' quarter leaves.
	it("fills the room with what is left of the search", async () => {
		let left = 0
		for (let seed = 1; seed <= 60; seed++) {
			const request = await randomSearch(seed)
			for (const tokenBudget of budgets) {
				const result = await bundle({ ...request, tokenBudget })
				const shown = evidencePaths(result)
				const missing = state.hits
					.slice(0, request.maxEvidenceItems)
					.some((hit) => hit.role === "user" && !shown.includes(hit.path))
				if (!missing) continue
				left++
				const filled = tokensOf(result.rendered) > tokenBudget * 0.75 - 200
				expect({ seed, tokenBudget, filled }).toEqual({
					seed,
					tokenBudget,
					filled: true,
				})
			}
		}
		expect(left).toBeGreaterThan(100)
	})

	it("is not filled by one long turn ahead of the short ones after it", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: words("paste", 7000) },
			...Array.from({ length: 8 }, (_, n) => ({
				id: `u${n + 2}`,
				role: "user" as const,
				body: `short note ${n}`,
			})),
		])
		hits("u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9")

		const small = shownInFull(await bundle({ tokenBudget: 2000 }))
		const large = shownInFull(await bundle({ tokenBudget: 3000 }))

		expect(small).toEqual(
			paths("u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9"),
		)
		expect(large).toEqual(small)
	})

	it("keeps a long turn ranked first, however many short ones follow", async () => {
		await session(
			"s1",
			[
				{ id: "a1", role: "assistant", body: words("answer", 4000) },
				...Array.from({ length: 40 }, (_, n) => ({
					id: `u${n}`,
					role: "user" as const,
					body: words(`note${n}`, 300),
				})),
			],
			{ minute: 0 },
		)
		hits("a1", ...Array.from({ length: 19 }, (_, n) => `u${n + 1}`))

		expect(shownInFull(await bundle({ tokenBudget: 3000 }))).toContain(
			"events/a1",
		)
	})
})

type Sent = {
	id: string
	role: "user" | "assistant"
	body?: string
	/** Minutes after the start; left out, the writer sends no time. */
	at?: number
}

/** One call to the batch writer, in the order given. */
async function send(sessionId: string, turns: Sent[]) {
	await writeEventsBatch({
		db: model.db,
		prefix: "test_",
		events: turns.map((turn) => ({
			eventId: turn.id,
			agentId: AGENT,
			role: turn.role,
			body: turn.body ?? `turn ${turn.id}`,
			scope: "agent",
			sessionId,
			...(turn.at === undefined
				? {}
				: { timestamp: new Date(START + turn.at * 60_000) }),
		})),
	})
	events = model.fake.collection("events").docs
}

describe("turns sent in one batch at one time", () => {
	// Ids that sort against the order sent, as random ids do half the time.
	const talk: Sent[] = [
		{ id: "d-q1", role: "user" },
		{ id: "c-a1", role: "assistant" },
		{ id: "b-q2", role: "user" },
		{ id: "a-a2", role: "assistant" },
	]
	const sent = paths("d-q1", "c-a1", "b-q2", "a-a2")

	it.each([
		["one shared time", talk.map((turn) => ({ ...turn, at: 0 }))],
		["no times", talk],
	])(
		"are shown as sent, each reply under its question: %s",
		async (_, turns) => {
			vi.useFakeTimers({ toFake: ["Date"], now: START })
			await send("s1", turns)
			vi.useRealTimers()

			hits("b-q2", "d-q1")
			expect(evidencePaths(await bundle())).toEqual(sent)
			hits("a-a2")
			expect(evidencePaths(await bundle())).toEqual(paths("b-q2", "a-a2"))
			hits("c-a1")
			expect(evidencePaths(await bundle())).toEqual(paths("d-q1", "c-a1"))
		},
	)

	it("keep their pairs when they are sent newest first with their own times", async () => {
		await send("s1", talk.map((turn, n) => ({ ...turn, at: n })).toReversed())

		hits("a-a2")
		expect(evidencePaths(await bundle())).toEqual(paths("b-q2", "a-a2"))
		hits("d-q1")
		expect(evidencePaths(await bundle())).toEqual(paths("d-q1", "c-a1"))
	})

	it("are listed newest first where the newest are listed", async () => {
		await send(
			"s1",
			talk.map((turn) => ({ ...turn, at: 0 })),
		)

		const result = await ops().buildContextBundle({ maxRecentEvents: 3 })
		const recent = result.sections.find((s) => s.kind === "recent-events")
		const slate = result.sections.find((s) => s.kind === "active-slate")

		expect(recent?.items.map((item) => item.path)).toEqual(
			paths("a-a2", "b-q2", "c-a1"),
		)
		expect(slate?.items.map((item) => item.path)).toEqual(
			paths("a-a2", "b-q2", "c-a1", "d-q1").slice(0, slate?.items.length),
		)
	})

	it("keeps a reply alone when another write shares its time", async () => {
		await send("s1", [{ id: "u0", role: "user", at: 0 }])
		await send("s1", [{ id: "u1", role: "user", at: 0 }])
		await send("s1", [{ id: "a1", role: "assistant", at: 0 }])
		await send("s2", [
			{ id: "u2", role: "user", at: 0 },
			{ id: "a2", role: "assistant", at: 0 },
		])
		await send("s2", [{ id: "u3", role: "user", at: 0 }])

		hits("a1")
		expect(evidencePaths(await bundle())).toEqual(paths("a1"))
		// Within one batch the order is the caller's, whatever else was written.
		hits("a2")
		expect(evidencePaths(await bundle())).toEqual(paths("u2", "a2"))
	})

	const forget = (id: string) => {
		const stored = model.fake.collection("events").docs
		stored.splice(
			stored.findIndex((doc) => doc.eventId === id),
			1,
		)
	}

	it.each([
		["one shared time", () => 0],
		["their own times", (n: number) => n],
	])(
		"never moves the reply of a deleted question to the one before: %s",
		async (_, at) => {
			await send(
				"s1",
				talk.map((turn, n) => ({ ...turn, at: at(n) })),
			)
			forget("b-q2")

			hits("a-a2")
			expect(evidencePaths(await bundle())).toEqual(paths("a-a2"))
			hits("d-q1")
			expect(evidencePaths(await bundle())).toEqual(paths("d-q1", "c-a1"))
		},
	)

	it("never gives a question the reply that a later write left without its own", async () => {
		await send("s1", [{ id: "a-q1", role: "user", at: 0 }])
		await send("s1", [
			{ id: "b-q2", role: "user", at: 1 },
			{ id: "a-a2", role: "assistant", at: 2 },
		])
		forget("b-q2")

		hits("a-q1")
		expect(evidencePaths(await bundle())).toEqual(paths("a-q1"))
	})

	it("never moves the reply of a refused question to the one before", async () => {
		await writeEventsBatch({
			db: model.db,
			prefix: "test_",
			events: talk.map(({ id, role }) => ({
				eventId: id,
				agentId: AGENT,
				role,
				body: `turn ${id}`,
				scope: "agent",
				sessionId: "s1",
				timestamp: new Date(START),
				...(id === "b-q2" ? { invalidAt: new Date(START - 1) } : {}),
			})),
		})
		events = model.fake.collection("events").docs

		hits("a-a2")
		expect(evidencePaths(await bundle())).toEqual(paths("a-a2"))
	})

	it("counts places per session, so a mixed batch has no gaps", async () => {
		await writeEventsBatch({
			db: model.db,
			prefix: "test_",
			events: [
				["m-q1", "user", "s1"],
				["m-q2", "user", "s2"],
				["m-a1", "assistant", "s1"],
				["m-a2", "assistant", "s2"],
			].map(([eventId, role, sessionId]) => ({
				eventId,
				agentId: AGENT,
				role: role as "user" | "assistant",
				body: `turn ${eventId}`,
				scope: "agent",
				sessionId,
				timestamp: new Date(START),
			})),
		})
		events = model.fake.collection("events").docs

		hits("m-a2", "m-a1")
		expect(evidencePaths(await bundle()).sort()).toEqual(
			paths("m-a1", "m-a2", "m-q1", "m-q2"),
		)
	})

	it("reads the turns of one time once, however many hits share it", async () => {
		await send(
			"s1",
			Array.from({ length: 200 }, (_, n) => ({
				id: `t${n}`,
				role: n % 2 ? ("assistant" as const) : ("user" as const),
				at: 0,
			})),
		)
		hits(...Array.from({ length: 20 }, (_, n) => `t${n * 10 + 1}`))
		const collection = model.fake.collection("events")
		const find = collection.find.bind(collection)
		let ofThatTime = 0
		collection.find = (...args: Parameters<typeof find>) => {
			const filter = args[0] as { timestamp?: unknown }
			if (filter.timestamp instanceof Date) ofThatTime++
			return find(...args)
		}

		const { partners } = await findRoundPartners({
			db: model.db,
			prefix: "test_",
			agentId: AGENT,
			scope: "agent",
			scopeRef: `agent:${AGENT}`,
			results: state.hits as Parameters<typeof findRoundPartners>[0]["results"],
		})

		expect(partners.size).toBe(20)
		expect(ofThatTime).toBe(1)
	})

	it("pairs a long batch at one time past the turns a lookup reads", async () => {
		await send(
			"s1",
			Array.from({ length: 60 }, (_, n) => ({
				id: `t${String(99 - n)}`,
				role: n % 2 ? ("assistant" as const) : ("user" as const),
				at: 0,
			})),
		)

		hits("t60")
		expect(evidencePaths(await bundle())).toEqual(paths("t61", "t60"))
		hits("t59")
		expect(evidencePaths(await bundle())).toEqual(paths("t59", "t58"))
	})

	it("never puts a reply under a question that may not be its own", async () => {
		let paired = 0
		let deleted = 0
		for (let seed = 1; seed <= 600; seed++) {
			const next = random(seed)
			const pick = (below: number) => Math.floor(next(below))
			model = createSearchModelDb()
			events = []
			const written = new Map<
				string,
				{ write: number; at: number; time: number; role: string }
			>()
			for (let write = 0; write < 1 + pick(5); write++) {
				const turns: Sent[] = Array.from(
					{ length: 1 + pick(next(1) < 0.2 ? 30 : 5) },
					(_, at) => ({
						id: `${Math.floor(next(1e6))}-${write}-${at}`,
						role: next(1) < 0.5 ? ("user" as const) : ("assistant" as const),
						at: pick(3),
					}),
				)
				// Half the writes come with their own times in the order sent.
				if (next(1) < 0.5) turns.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
				await send("s1", turns)
				for (const [at, turn] of turns.entries()) {
					written.set(turn.id, {
						write,
						at,
						time: turn.at ?? 0,
						role: turn.role,
					})
				}
			}
			// Order is known from the caller's times, and within one write.
			const precedes = (a: string, b: string) => {
				const x = written.get(a) as { write: number; at: number; time: number }
				const y = written.get(b) as typeof x
				return (
					x.time < y.time ||
					(x.time === y.time && x.write === y.write && x.at < y.at)
				)
			}

			const gone = new Set<string>()
			for (const id of written.keys()) {
				if (next(1) < 0.15) {
					forget(id)
					gone.add(id)
				}
			}
			events = model.fake.collection("events").docs
			deleted += gone.size
			hits(...[...written.keys()].filter((id) => !gone.has(id)))
			const results = state.hits as Parameters<
				typeof findRoundPartners
			>[0]["results"]
			const { partners } = await findRoundPartners({
				db: model.db,
				prefix: "test_",
				agentId: AGENT,
				scope: "agent",
				scopeRef: `agent:${AGENT}`,
				results,
			})

			for (const [path, partner] of partners) {
				const pair = [path, partner.path].map((each) => each.slice(7))
				const [question, reply] =
					written.get(pair[0])?.role === "user" ? pair : pair.reverse()
				const q = written.get(question) as { write: number; time: number }
				const r = written.get(reply) as typeof q & { at: number }
				// One write at one time is the caller's own sequence. A turn gone
				// from another write leaves no trace, and neither does one gone
				// from the end of the question's write.
				const oneBatch = q.write === r.write && q.time === r.time
				const between = [...written].filter(([id, turn]) => {
					if (turn.role !== "user" || id === question) return false
					if (precedes(id, question) || precedes(reply, id)) return false
					if (!gone.has(id)) return !oneBatch
					return turn.write === r.write && turn.at < r.at
				})
				expect({
					seed,
					ordered: precedes(question, reply),
					between: between.map(([id]) => id),
				}).toEqual({ seed, ordered: true, between: [] })
				paired++
			}
		}
		expect(paired).toBeGreaterThan(600)
		expect(deleted).toBeGreaterThan(100)
	})
})

describe("room the order leaves", () => {
	const answers = [2300, 1700, 1500, 1300, 900, 800]

	it.each([500, 1000])(
		"is filled with the other hits cut, at %i tokens",
		async (tokenBudget) => {
			for (const [n, chars] of answers.entries()) {
				await session(
					`s${n}`,
					[{ id: `u${n}`, role: "user", body: words(`answer${n}`, chars) }],
					{ minute: n * 10 },
				)
			}
			hits(...answers.map((_, n) => `u${n}`))

			const result = await bundle({ tokenBudget })

			expect(tokensOf(result.rendered)).toBeGreaterThan(tokenBudget * 0.7)
			expect(tokensOf(result.rendered)).toBeLessThanOrEqual(tokenBudget)
			expect(result.rendered).toContain("{cut}")
		},
	)

	it("does not mark a short turn cut, though a larger budget may not show it", async () => {
		const lengths = [800, 1200, 1200, 1200, 1200, 1200, 1200, 300]
		await session(
			"s1",
			lengths.map((chars, n) => ({
				id: `u${n}`,
				role: "user" as const,
				body: words(`note${n}`, chars),
			})),
		)
		hits(...lengths.map((_, n) => `u${n}`))

		const result = await bundle({ tokenBudget: 430 })

		expect(evidencePaths(result)).toContain("events/u7")
		expect(
			result.sections
				.flatMap((section) => section.items)
				.find((item) => item.path === "events/u7")?.metadata,
		).not.toHaveProperty("cut")
		expect(
			result.rendered
				.split("\n")
				.filter((line) => line.includes("note7") && line.includes("{cut}")),
		).toEqual([])
	})

	it("does not cut a user's long statement while there is room for it", async () => {
		const statement = words("statement", 5000)
		await session("s0", [
			{ id: "u0", role: "user", body: statement },
			{ id: "a0", role: "assistant", body: "noted" },
		])
		for (let n = 1; n <= 6; n++) {
			await session(
				`s${n}`,
				[{ id: `a${n}`, role: "assistant", body: words(`long${n}`, 1700) }],
				{ minute: n * 10 },
			)
		}
		hits("u0", "a1", "a2", "a3", "a4", "a5", "a6")

		const result = await bundle({ tokenBudget: 3000 })

		expect(result.rendered).toContain(statement)
		expect(result.rendered).toContain("noted")
	})
})

describe("bundles without a query", () => {
	it("takes no author for a fact from its provenance", async () => {
		await model.seed("structured_mem", [
			{
				agentId: AGENT,
				scope: "agent",
				scopeRef: `agent:${AGENT}`,
				type: "fact",
				key: "diet",
				value: "Dana is vegan",
				salience: "critical",
				state: "active",
				updatedAt: new Date(START),
				provenance: { role: "user" },
			},
		])

		const result = await ops().buildContextBundle({})

		expect(result.rendered).toContain('- [unattributed] "diet"')
	})

	it("writes turns of the other sections compactly, keeping who spoke", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: "the question" },
			{ id: "a1", role: "assistant", body: "the answer" },
		])

		const result = await ops().buildContextBundle({})
		const turns = [
			'- [agent] [2026-01-01 00:01] "the answer" ("events/a1")',
			'- [user] [2026-01-01 00:00] "the question" ("events/u1")',
		]

		expect(
			result.rendered.split("\n").filter((line) => line.startsWith("- ")),
		).toEqual([...turns, ...turns])
	})

	it("renders without a query byte for byte as before", async () => {
		await session("s1", [
			{ id: "u1", role: "user", body: words("paste", 900) },
			{ id: "a1", role: "assistant", body: "the answer" },
		])

		const result = await ops().buildContextBundle({})

		expect(result.rendered).toMatchInlineSnapshot(`
			"## Active Slate
			"Highest-salience durable state assembled from structured memory, procedures, and recent anchors."
			- [agent] [2026-01-01 00:01] "the answer" ("events/a1")
			- [user] [2026-01-01 00:00] "paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste past" ("events/u1")

			## Recent Events
			"Most recent conversation anchors in the requested scope."
			- [agent] [2026-01-01 00:01] "the answer" ("events/a1")
			- [user] [2026-01-01 00:00] "paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste paste past" ("events/u1")"
		`)
	})

	it("renders the wake-up context byte for byte as before", async () => {
		await fullSlate()
		await session("s1", [
			{ id: "u1", role: "user", body: "my pelican is called Kevin" },
		])

		const result = await ops().buildContextBundle({ mode: "wake-up" })

		expect(result.metadata.tokenBudget).toBe(250)
		expect(result.rendered).toMatchInlineSnapshot(`
			"## Active Slate
			"Highest-salience durable state assembled from structured memory, procedures, and recent anchors."
			- [unattributed] "standing-fact-1" [2026-01-01T00:00:00Z]: "standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1 standing fact 1" ("structured:fact:standing-fact-1?scope=agent&scopeRef=agent%3Aa1")

			## Recent Events
			"Most recent conversation anchors in the requested scope.""
		`)
	})
})
