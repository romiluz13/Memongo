import { describe, expect, it } from "vitest"
import type { MemorySearchResult } from "../../packages/memory-engine/src/types.js"
import { buildReaderUnits } from "./reader-units.js"

// custom-v3 reader units from searched results. Fictional data only.

const evidence = {
	sessionIds: new Map([
		["e-u2", "sess-pond"],
		["e-a2", "sess-pond"],
		["e-u7", "sess-reeds"],
	]),
	turnIds: new Map([
		["e-u2", "sess-pond::turn_3"],
		["e-a2", "sess-pond::turn_4"],
		["e-u7", "sess-reeds::turn_1"],
	]),
}

const DATES: Record<string, string[]> = {
	"sess-pond": ["2031/01/20 (Mon) 10:00"],
	"sess-reeds": ["2030/11/02 (Sat) 18:45"],
}

function event(
	eventId: string,
	role: "user" | "assistant",
	text: string,
	score: number,
): MemorySearchResult {
	return {
		path: `events/${eventId}`,
		startLine: 0,
		endLine: 0,
		score,
		snippet: text.slice(0, 10),
		text,
		source: "conversation",
		canonicalId: `event:${eventId}`,
		role,
		sourceEventIds: [eventId],
	}
}

const resolve = (map: Map<string, string>) => (result: MemorySearchResult) => [
	...new Set(
		(result.sourceEventIds ?? []).flatMap((id) => {
			const value = map.get(id)
			return value ? [value] : []
		}),
	),
]

function build(results: MemorySearchResult[]) {
	return buildReaderUnits({
		results,
		evidence,
		collectSourceEventIds: (result) => result.sourceEventIds ?? [],
		resolveSessionIds: resolve(evidence.sessionIds),
		resolveTurnIds: resolve(evidence.turnIds),
		sessionDates: (sessionId) => DATES[sessionId] ?? [],
	})
}

describe("buildReaderUnits", () => {
	it("turns ranked results into units with rank, session, dates, turn order and lineage", () => {
		const { units, lineage } = build([
			event("e-u2", "user", "Where did the heron nest?", 0.9),
			event("e-a2", "assistant", "By Quillmarsh pond.", 0.8),
			event("e-u7", "user", "User: Brindlewick reeds are tall.", 0.7),
			{
				path: "chunks/c8",
				startLine: 0,
				endLine: 0,
				score: 0.6,
				snippet: "   ",
				source: "reference",
				canonicalId: "chunk:c8",
			},
			{
				path: "chunks/c9",
				startLine: 0,
				endLine: 0,
				score: 0.5,
				snippet: "Ferry timetable, spring edition.",
				source: "reference",
				canonicalId: "chunk:c9",
			},
		])
		expect(units).toEqual([
			{
				id: "single:event:e-u2",
				passage: "User: Where did the heron nest?",
				rank: 1,
				sessionId: "sess-pond",
				sessionDates: ["2031/01/20 (Mon) 10:00"],
				turnOrder: 3,
			},
			{
				id: "single:event:e-a2",
				passage: "Assistant: By Quillmarsh pond.",
				rank: 2,
				sessionId: "sess-pond",
				sessionDates: ["2031/01/20 (Mon) 10:00"],
				turnOrder: 4,
			},
			{
				id: "single:event:e-u7",
				passage: "User: Brindlewick reeds are tall.",
				rank: 3,
				sessionId: "sess-reeds",
				sessionDates: ["2030/11/02 (Sat) 18:45"],
				turnOrder: 1,
			},
			{
				id: "single:chunk:c9",
				passage: "Ferry timetable, spring edition.",
				rank: 5,
				sessionId: "single:chunk:c9",
				sessionDates: [],
				turnOrder: null,
			},
		])
		expect(lineage).toEqual([
			{
				retrievedRank: 1,
				memoryId: "single:event:e-u2",
				score: 0.9,
				sessionIds: ["sess-pond"],
				turnIds: ["sess-pond::turn_3"],
				provenance: "complete",
			},
			{
				retrievedRank: 2,
				memoryId: "single:event:e-a2",
				score: 0.8,
				sessionIds: ["sess-pond"],
				turnIds: ["sess-pond::turn_4"],
				provenance: "complete",
			},
			{
				retrievedRank: 3,
				memoryId: "single:event:e-u7",
				score: 0.7,
				sessionIds: ["sess-reeds"],
				turnIds: ["sess-reeds::turn_1"],
				provenance: "complete",
			},
			{
				retrievedRank: 5,
				memoryId: "single:chunk:c9",
				score: 0.5,
				sessionIds: [],
				turnIds: [],
				provenance: "none",
			},
		])
	})

	it("makes one unit of a result returned twice, at its first place", () => {
		const { units } = build([
			event("e-u2", "user", "Where did the heron nest?", 0.9),
			event("e-a2", "assistant", "By Quillmarsh pond.", 0.8),
			event("e-u2", "user", "Where did the heron nest?", 0.7),
		])
		expect(units.map((unit) => [unit.id, unit.rank])).toEqual([
			["single:event:e-u2", 1],
			["single:event:e-a2", 2],
		])
	})
})
