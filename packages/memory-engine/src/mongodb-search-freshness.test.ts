import type { Collection, Db, Document } from "mongodb"
import { describe, expect, it, vi } from "vitest"
import { searchConversationEvidenceEvents } from "./mongodb-search-lanes.js"
import type { DetectedCapabilities } from "./mongodb-schema.js"

// Freshness revalidation — conversation-evidence lane.
//
// The inline Search stages run against the INDEXED copy, which can lag a
// majority-committed mutation: a live platform probe reproduced stale index
// admissions after owner/scope mutation and after invalidation. Every lane
// therefore revalidates, post-stage and against the hydrated document:
//   1. the FULL request predicate (owner/scope/scopeRef/session), and
//   2. the lifecycle window (validAt/invalidAt/expiresAt).
// These tests pin that contract behaviorally: every fixture carries a real
// agentId, and each case pairs an authorized positive control with a
// stale-admission negative control.

const CAPS: DetectedCapabilities = {
	vectorSearch: true,
	textSearch: true,
	scoreFusion: false,
	rankFusion: true,
	storedSource: false,
	vectorIndexMethod: false,
}

// Bounded pipeline-aware mock: applies a pipeline's $match/$limit stages to
// the candidate set the way mongod would, limited to the operators these
// tests use (equality, null equality, $in, $and/$or, $exists, $lte/$gt).
// It simulates the probe scenario: the Search stage admits a STALE index
// copy of a mutated event; the post-stage $match on the hydrated document
// is the corrective.
function matchesFilter(doc: Document, filter: Document): boolean {
	return Object.entries(filter).every(([key, value]) => {
		if (key === "$and" && Array.isArray(value)) {
			return value.every((entry) => matchesFilter(doc, entry as Document))
		}
		if (key === "$or" && Array.isArray(value)) {
			return value.some((entry) => matchesFilter(doc, entry as Document))
		}
		if (
			typeof value === "object" &&
			value !== null &&
			!Array.isArray(value) &&
			!(value instanceof Date)
		) {
			return Object.entries(value as Document).every(([op, operand]) => {
				switch (op) {
					case "$in":
						return (
							Array.isArray(operand) &&
							(operand as unknown[]).includes(doc[key])
						)
					case "$exists":
						return (doc[key] !== undefined) === operand
					case "$lte":
						return doc[key] <= operand
					case "$gt":
						return doc[key] > operand
					default:
						return false
				}
			})
		}
		// MQL null equality matches both explicit null and missing fields.
		if (value === null) {
			return doc[key] === null || doc[key] === undefined
		}
		return doc[key] === value
	})
}

function mockEventsCollection(
	candidates: Document[],
	options: { applyTextFilter?: boolean } = {},
): {
	col: Collection
	pipelines: Document[][]
	finds: Document[]
} {
	const pipelines: Document[][] = []
	const finds: Document[] = []
	const run = (pipeline: Document[]): Document[] => {
		let docs = candidates
		for (const stage of pipeline) {
			// $rankFusion: run each input over the candidates, then fuse by
			// reciprocal rank (weight / (60 + rank)), de-duplicated by event.
			if (stage.$rankFusion) {
				const inputs = stage.$rankFusion.input.pipelines as Record<
					string,
					Document[]
				>
				const weights = (stage.$rankFusion.combination?.weights ??
					{}) as Record<string, number>
				const fused = new Map<string, { doc: Document; score: number }>()
				for (const [name, input] of Object.entries(inputs)) {
					run(input).forEach((doc, index) => {
						const entry = fused.get(doc.eventId) ?? { doc, score: 0 }
						entry.score += (weights[name] ?? 1) / (60 + index + 1)
						fused.set(doc.eventId, entry)
					})
				}
				docs = [...fused.values()]
					.sort((left, right) => right.score - left.score)
					.map(({ doc, score }) => ({ ...doc, score }))
				continue
			}
			// Opt-in native text semantics: a $search `must` text clause
			// matches when the body contains ANY query term (MongoDB text
			// OR semantics). Off by default so existing stale-index
			// simulations keep their admit-all Search stage.
			if (options.applyTextFilter && stage.$search) {
				const mustClauses = (stage.$search.compound?.must ?? []) as Document[]
				for (const clause of mustClauses) {
					const query = clause.text?.query
					const terms = (Array.isArray(query) ? query : [query]).filter(
						(term): term is string => typeof term === "string",
					)
					if (terms.length > 0) {
						docs = docs.filter((doc) => {
							const body =
								typeof doc.body === "string" ? doc.body.toLowerCase() : ""
							return terms.some((term) => body.includes(term.toLowerCase()))
						})
					}
				}
			}
			if (stage.$match) {
				docs = docs.filter((doc) => matchesFilter(doc, stage.$match))
			}
			if (typeof stage.$limit === "number") {
				docs = docs.slice(0, stage.$limit)
			}
		}
		return docs
	}
	const col = {
		aggregate: vi.fn((pipeline: Document[]) => {
			pipelines.push(pipeline)
			return { toArray: vi.fn(async () => run(pipeline)) }
		}),
		find: vi.fn((filter: Document, findOptions?: Document) => {
			finds.push(filter)
			let docs = candidates.filter((doc) => matchesFilter(doc, filter))
			if (findOptions?.sort && typeof findOptions.sort === "object") {
				const [sortKey, sortDir] = Object.entries(
					findOptions.sort as Record<string, number>,
				)[0] ?? ["timestamp", 1]
				docs = [...docs].sort((left, right) => {
					const leftMs =
						left[sortKey] instanceof Date ? left[sortKey].getTime() : 0
					const rightMs =
						right[sortKey] instanceof Date ? right[sortKey].getTime() : 0
					return sortDir === -1 ? rightMs - leftMs : leftMs - rightMs
				})
			}
			if (typeof findOptions?.limit === "number") {
				docs = docs.slice(0, findOptions.limit)
			}
			return { toArray: vi.fn(async () => docs) }
		}),
	} as unknown as Collection
	return { col, pipelines, finds }
}

function mockDb(col: Collection): Db {
	return { collection: () => col } as unknown as Db
}

// Authorized positive-control baseline: every event the lanes may lawfully
// return carries the request's owner/scope/scopeRef/session identity.
function eventDoc(
	overrides: Partial<Document> & { eventId: string },
): Document {
	return {
		agentId: "agent-1",
		scope: "agent",
		scopeRef: "agent:test",
		sessionId: "s1",
		body: `body of ${overrides.eventId}`,
		role: "user",
		timestamp: new Date("2026-01-02T00:00:00.000Z"),
		invalidAt: null,
		score: 0.9,
		...overrides,
	}
}

const SESSION_PARAMS = {
	prefix: "mem_",
	query: "what did the user say",
	agentId: "agent-1",
	scope: "agent",
	scopeRef: "agent:test",
	sessionIds: ["s1"],
	maxResults: 5,
	numCandidates: 100,
	capabilities: CAPS,
	embeddingMode: "automated",
	queryEmbeddingModel: undefined,
} as const

describe("searchConversationEvidenceEvents freshness revalidation", () => {
	it("excludes owner/scope-mutated stale admissions and keeps the authorized control", async () => {
		const ownerScopeDrifted = eventDoc({
			eventId: "ev-owner-drift",
			agentId: "synthetic-b",
			scopeRef: "agent:other",
			score: 0.99,
		})
		const control = eventDoc({ eventId: "ev-control" })
		const { col, pipelines } = mockEventsCollection([
			ownerScopeDrifted,
			control,
		])
		const results = await searchConversationEvidenceEvents({
			db: mockDb(col),
			prefix: "mem_",
			query: "we discussed the plan",
			agentId: "agent-1",
			scope: "agent",
			scopeRef: "agent:test",
			maxResults: 5,
			numCandidates: 100,
			capabilities: CAPS,
			embeddingMode: "automated",
			queryEmbeddingModel: undefined,
		})

		expect(results.map((result) => result.path)).toEqual(["events/ev-control"])
		// One native fusion; both inputs carry the same post-stage revalidation.
		expect(pipelines).toHaveLength(1)
		const inputs = pipelines[0]?.[0]?.$rankFusion?.input?.pipelines
		expect(inputs?.vector?.[0]?.$vectorSearch).toBeDefined()
		expect(inputs?.text?.[0]?.$search).toBeDefined()
	})
})
