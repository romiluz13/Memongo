import type { Document } from "mongodb"
import { describe, expect, it } from "vitest"
import { expandSearchContext } from "./mongodb-context-expansion.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"
import type { MemorySearchResult } from "./types.js"

const TENANT = {
	agentId: "agent1",
	scope: "session" as const,
	scopeRef: "session:s1",
}
const START = Date.parse("2026-01-01T00:00:00Z")
const DAY = 86_400_000

const id = (n: number) => `e${String(n).padStart(3, "0")}`
const everyMinute = (n: number) => new Date(START + n * 60_000)

async function session(params: {
	length: number
	at?: (n: number) => Date
	override?: Record<number, Document>
}) {
	const at = params.at ?? everyMinute
	const fake = createStatefulMongoFake()
	// Inserted newest-first so equal timestamps cannot pass on insertion order.
	for (let n = params.length; n >= 1; n--) {
		await fake.collection("events").insertOne({
			...TENANT,
			eventId: id(n),
			sessionId: "s1",
			role: n % 2 ? "user" : "assistant",
			body: `turn ${n}`,
			timestamp: at(n),
			...params.override?.[n],
		})
	}
	return async (hits: number[], windowSize?: number) => {
		const results: MemorySearchResult[] = hits.map((n) => ({
			path: `events/${id(n)}`,
			startLine: 0,
			endLine: 0,
			score: 0.9,
			snippet: `turn ${n}`,
			source: "conversation",
			sessionId: "s1",
			timestamp: at(n),
		}))
		const expanded = await expandSearchContext({
			...TENANT,
			db: fake.db,
			prefix: "test_",
			results,
			maxResults: 100,
			...(windowSize ? { windowSize } : {}),
		})
		expect(expanded.failures).toEqual([])
		return expanded.results.slice(hits.length).map((result) => result.path)
	}
}

const paths = (...turns: number[]) => turns.map((n) => `events/${id(n)}`)

describe("context neighbors in long sessions", () => {
	it("returns the turns on either side of a hit past the 100th event", async () => {
		const expand = await session({ length: 150 })
		expect(await expand([130])).toEqual(paths(129, 131))
	})

	it("returns each hit's own neighbors for several hits in one session", async () => {
		const expand = await session({ length: 150 })
		expect(await expand([10, 70, 130])).toEqual(paths(9, 11, 69, 71, 129, 131))
	})

	// Stored newest-first, so the order stored is not the order of the ids.
	it("orders turns that share one timestamp as they were stored", async () => {
		const expand = await session({ length: 150, at: () => new Date(START) })
		expect(await expand([130], 2)).toEqual(paths(132, 131, 129, 128))
	})

	it("fills a side from a timestamp shared by more turns than the window", async () => {
		const expand = await session({
			length: 150,
			at: (n) => everyMinute(n < 120 ? n : n <= 140 ? 120 : n),
		})
		expect(await expand([119], 3)).toEqual(paths(116, 117, 118, 140, 139, 138))
		expect(await expand([141], 3)).toEqual(paths(122, 121, 120, 142, 143, 144))
	})

	it("finds neighbors however long the gap between turns", async () => {
		const expand = await session({
			length: 5,
			at: (n) => new Date(START + n * 30 * DAY),
		})
		expect(await expand([3])).toEqual(paths(2, 4))
	})

	it("returns one side only for the first and last event", async () => {
		const expand = await session({ length: 150 })
		expect(await expand([1])).toEqual(paths(2))
		expect(await expand([150])).toEqual(paths(149))
	})

	it("skips turns outside their lifecycle to the next valid one", async () => {
		const expand = await session({
			length: 150,
			override: {
				129: { expiresAt: new Date(START) },
				128: { invalidAt: new Date(START + DAY) },
				131: { validAt: new Date("2999-01-01T00:00:00Z") },
			},
		})
		expect(await expand([130])).toEqual(paths(127, 132))
	})

	it("never returns a turn from another tenant or scope", async () => {
		const expand = await session({
			length: 150,
			override: {
				129: { agentId: "agent2" },
				131: { scopeRef: "session:other" },
			},
		})
		expect(await expand([130])).toEqual(paths(128, 132))
	})
})
