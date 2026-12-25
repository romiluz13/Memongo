// P4.2 stateful consolidator-gate tests. mongodb-consolidator.test.ts mocks
// the collection accessors; these tests run consolidateMemory against the
// stateful Mongo fake with seeded events / structured_mem documents and
// assert post-run collection STATE: the gate lease document, dreamer-process
// markers, promoted/invalidated/pruned facts with provenance.
//
// Stubbed seams (not collection accessors):
//   - resolveEnrichmentProvider → a deterministic in-test LLM (no network);
//     contradiction detection, merge adjudication, and deduction/induction
//     all route through it.
//   - extractAndUpsertEntities (Phase 2.5 side effect; graph subsystem has
//     its own suites).
import { beforeEach, describe, expect, it, vi } from "vitest"
import { consolidateMemory } from "./mongodb-consolidator.js"
import { runWithIndexHealth } from "./mongodb-index-health.js"
import { createIndexHealthSource } from "./test-helpers/index-health-source.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

// ---------------------------------------------------------------------------
// Deterministic LLM provider. Routes on the system prompt: contradiction
// detection returns the test-programmed findings, merge adjudication never
// merges (P4.4.3 is off by default anyway), deduction/induction infer
// nothing. Every response is valid JSON in the shape the caller parses.
// ---------------------------------------------------------------------------
const llmState = {
	contradictions: [] as Array<{ key: string; rationale: string }>,
	failOn: undefined as undefined | "contradictions" | "merge" | "reasoning",
}

vi.mock("./mongodb-llm-enrichment.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>()
	return {
		...actual,
		resolveEnrichmentProvider: () => ({
			name: "stateful-fake-llm",
			chatCompletion: async (params: {
				messages: Array<{ role: string; content: string }>
			}) => {
				const system = params.messages
					.filter((message) => message.role === "system")
					.map((message) => message.content)
					.join("\n")
				const kind = system.includes("detect direct contradictions")
					? "contradictions"
					: system.includes("should be merged into one")
						? "merge"
						: "reasoning"
				if (llmState.failOn === kind) {
					throw new Error(`injected ${kind} provider failure`)
				}
				if (system.includes("detect direct contradictions")) {
					return {
						content: JSON.stringify({
							contradictions: llmState.contradictions.map((finding) => ({
								key: finding.key,
								rationale: finding.rationale,
							})),
						}),
					}
				}
				if (system.includes("should be merged into one")) {
					return { content: JSON.stringify({ verdict: "NO_MERGE" }) }
				}
				return { content: JSON.stringify({ facts: [] }) }
			},
		}),
	}
})

vi.mock("./mongodb-graph.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>()
	return {
		...actual,
		extractAndUpsertEntities: vi.fn(async () => ({ entities: [] })),
	}
})

const PREFIX = "test_"
const AGENT = "agent-1"
const SCOPE_REF = `agent:${AGENT}`

function seedEvent(
	fake: ReturnType<typeof createStatefulMongoFake>,
	event: { eventId: string; body: string; timestamp?: Date; role?: string },
) {
	return fake.collection("events").insertOne({
		eventId: event.eventId,
		agentId: AGENT,
		role: event.role ?? "user",
		body: event.body,
		scope: "agent",
		scopeRef: SCOPE_REF,
		timestamp: event.timestamp ?? new Date("2026-08-03T10:00:00.000Z"),
	})
}

function seedFact(
	fake: ReturnType<typeof createStatefulMongoFake>,
	fact: {
		key: string
		value: string
		type?: string
		state?: string
		updatedAt?: Date
		sourceEventIds?: string[]
	},
) {
	const now = new Date("2026-08-01T00:00:00.000Z")
	return fake.collection("structured_mem").insertOne({
		agentId: AGENT,
		scope: "agent",
		scopeRef: SCOPE_REF,
		type: fact.type ?? "fact",
		key: fact.key,
		value: fact.value,
		state: fact.state ?? "active",
		revision: 1,
		embeddingStatus: "pending",
		sourceEventIds: fact.sourceEventIds ?? [],
		createdAt: now,
		updatedAt: fact.updatedAt ?? now,
		validFrom: now,
	})
}

// B7: the unscoped gate key for AGENT under the length-prefixed JSON tuple
// encoding (see consolidationGateKey in mongodb-consolidator.ts).
const AGENT_GATE_KEY = '7:"agent-1"|0:""|0:""'

function gateDoc(fake: ReturnType<typeof createStatefulMongoFake>) {
	return fake.findDoc("consolidation_runs", { gateKey: AGENT_GATE_KEY })
}

beforeEach(() => {
	llmState.contradictions = []
	llmState.failOn = undefined
})

describe("consolidation gate + promotion — collection state", () => {
	it("claims the gate, stores no fact from an event, and marks every event dreamer-processed", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvent(fake, {
			eventId: "evt-decision",
			body: "We decided to use Biome for linting",
			timestamp: new Date("2026-08-03T10:00:00.000Z"),
		})
		await seedEvent(fake, {
			eventId: "evt-noise",
			role: "assistant",
			body: "the rain in spain stays mainly on the plain",
			timestamp: new Date("2026-08-03T11:00:00.000Z"),
		})

		const result = await consolidateMemory({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
		})

		expect(result.eventsProcessed).toBe(2)
		expect(result.factsPromoted).toBe(0)
		expect(fake.all("structured_mem")).toHaveLength(0)

		// --- events state: both acked with the run id ---
		const events = fake.all("events")
		for (const event of events) {
			expect(event.dreamerProcessedAt).toBeInstanceOf(Date)
			expect(event.dreamerRunId).toBe(result.runId)
		}

		// --- gate state: completed, lease released ---
		const gate = gateDoc(fake)
		expect(gate).not.toBeNull()
		expect(gate?.runId).toBe(result.runId)
		expect(gate?.status).toBe("completed")
		expect(gate?.eventsProcessed).toBe(2)
		expect(gate?.factsPromoted).toBe(0)
		expect(gate?.startedAt).toBeInstanceOf(Date)
		expect(gate?.completedAt).toBeInstanceOf(Date)
		expect(gate?.leaseToken).toBeUndefined()
		expect(gate?.leaseExpiresAt).toBeUndefined()

		// --- orient stats came from the real ($facet) aggregation ---
		expect(result.orientStats?.unprocessedCount).toBe(2)
		expect(result.orientStats?.byRole).toEqual(
			expect.arrayContaining([
				{ role: "user", count: 1 },
				{ role: "assistant", count: 1 },
			]),
		)
	})

	it("rate-limits an immediate second run at the gate (unique gateKey, empty result)", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvent(fake, {
			eventId: "evt-1",
			body: "We decided to use Biome for linting",
		})

		const first = await consolidateMemory({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
		})
		const second = await consolidateMemory({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
		})

		// The second claim collided on uq_consolidation_runs_gate: the run is
		// a no-op and the gate document still belongs to the first run.
		expect(second.eventsProcessed).toBe(0)
		expect(second.factsPromoted).toBe(0)
		expect(second.runId).not.toBe(first.runId)
		expect(fake.all("consolidation_runs")).toHaveLength(1)
		expect(gateDoc(fake)?.runId).toBe(first.runId)
		expect(gateDoc(fake)?.status).toBe("completed")
	})

	it("re-claims the gate when the previous holder's lease expired", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		// A crashed run: status running, lease long expired.
		await fake.collection("consolidation_runs").insertOne({
			gateKey: AGENT_GATE_KEY,
			agentId: AGENT,
			runId: "stale-run",
			status: "running",
			startedAt: new Date("2026-08-01T00:00:00.000Z"),
			leaseToken: "stale-token",
			leaseExpiresAt: new Date("2026-08-01T00:15:00.000Z"),
		})
		await seedEvent(fake, {
			eventId: "evt-1",
			body: "We decided to use Biome for linting",
		})

		const result = await consolidateMemory({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
		})

		expect(result.eventsProcessed).toBe(1)
		// The expired lease self-healed: the gate doc was claimed by this run.
		expect(fake.all("consolidation_runs")).toHaveLength(1)
		expect(gateDoc(fake)?.runId).toBe(result.runId)
		expect(gateDoc(fake)?.status).toBe("completed")
		expect(gateDoc(fake)?.leaseToken).toBeUndefined()
	})
})

describe("prune probe — a failed or stale similarity index", () => {
	async function seedPrunable(
		fake: ReturnType<typeof createStatefulMongoFake>,
	) {
		await seedEvent(fake, {
			eventId: "evt-noise",
			role: "assistant",
			body: "the rain in spain stays mainly on the plain",
		})
		await seedFact(fake, {
			key: "deploy window",
			value: "the deploy window starts at 4pm",
		})
		await seedFact(fake, {
			key: "release window",
			value: "the deploy window starts at 4pm",
		})
	}

	it("a failed similarity probe fails the run typed: event unacknowledged, no fact invalidated", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedPrunable(fake)
		const structured = fake.collection("structured_mem")
		const original = structured.aggregate.bind(structured)
		vi.spyOn(structured, "aggregate").mockImplementation((pipeline) => {
			if (!pipeline[0]?.$vectorSearch) return original(pipeline)
			throw new Error("owned probe failure")
		})

		await expect(
			consolidateMemory({ db: fake.db, prefix: PREFIX, agentId: AGENT }),
		).rejects.toMatchObject({
			name: "SearchLaneError",
			stage: "vector",
			reason: "internal-error",
		})
		for (const fact of fake.all("structured_mem"))
			expect(fact.state).toBe("active")
		expect(
			fake.findDoc("events", { eventId: "evt-noise" })?.dreamerProcessedAt,
		).toBeUndefined()
		expect(gateDoc(fake)?.status).toBe("failed")
		expect(gateDoc(fake)?.error).toContain("search")
	})

	it("a STALE structured-memory vector index in the run's snapshot fails the run typed: no probe, event unacknowledged (#122 R2)", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedPrunable(fake)
		const probe = vi.spyOn(fake.collection("structured_mem"), "aggregate")
		const health = createIndexHealthSource({
			prefix: PREFIX,
			patch: { structured_mem_vector: { status: "STALE" } },
		})

		await expect(
			runWithIndexHealth(health, () =>
				consolidateMemory({ db: fake.db, prefix: PREFIX, agentId: AGENT }),
			),
		).rejects.toMatchObject({
			name: "SearchLaneError",
			stage: "index-health",
			reason: "index-stale",
		})
		expect(probe).not.toHaveBeenCalled()
		expect(
			fake.findDoc("events", { eventId: "evt-noise" })?.dreamerProcessedAt,
		).toBeUndefined()
		expect(gateDoc(fake)?.status).toBe("failed")
	})
})

describe("write-decision failures fail the run and leave state untouched", () => {
	it("a reasoning-phase provider failure fails the run and acknowledges no event", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvent(fake, {
			eventId: "evt-noise",
			role: "assistant",
			body: "the rain in spain stays mainly on the plain",
		})
		await seedFact(fake, { key: "alpha", value: "the alpha value is 1" })
		await seedFact(fake, { key: "beta", value: "the beta value is 2" })
		llmState.failOn = "reasoning"

		await expect(
			consolidateMemory({ db: fake.db, prefix: PREFIX, agentId: AGENT }),
		).rejects.toThrow("injected reasoning provider failure")

		expect(
			fake.findDoc("events", { eventId: "evt-noise" })?.dreamerProcessedAt,
		).toBeUndefined()
		expect(fake.all("structured_mem")).toHaveLength(2)
		expect(gateDoc(fake)?.status).toBe("failed")
	})

	it("a merge-adjudication provider failure fails the run and invalidates no fact", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvent(fake, {
			eventId: "evt-noise",
			role: "assistant",
			body: "the rain in spain stays mainly on the plain",
		})
		await seedFact(fake, {
			key: "deploy window",
			value: "the deploy window starts at 4pm",
			updatedAt: new Date("2026-07-01T00:00:00.000Z"),
		})
		await seedFact(fake, {
			key: "release window",
			value: "the deploy window starts at 4pm EST",
			updatedAt: new Date("2026-08-01T00:00:00.000Z"),
		})
		llmState.failOn = "merge"

		await expect(
			consolidateMemory({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				options: { llmDedup: true },
			}),
		).rejects.toThrow("injected merge provider failure")

		for (const fact of fake.all("structured_mem")) {
			expect(fact.state).toBe("active")
		}
		expect(gateDoc(fake)?.status).toBe("failed")
	})
})

describe("prune — near-duplicate merge against stored state", () => {
	it("invalidates the older near-duplicate and keeps the newer fact active", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		// An unprocessed event so the run reaches Phase 5 (an assistant message).
		await seedEvent(fake, {
			eventId: "evt-noise",
			role: "assistant",
			body: "the rain in spain stays mainly on the plain",
		})
		await seedFact(fake, {
			key: "deploy window",
			value: "the deploy window starts at 4pm",
			updatedAt: new Date("2026-07-01T00:00:00.000Z"),
		})
		await seedFact(fake, {
			key: "release window",
			value: "the deploy window starts at 4pm",
			updatedAt: new Date("2026-08-01T00:00:00.000Z"),
		})

		const result = await consolidateMemory({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
		})

		expect(result.factsPruned).toBe(1)
		expect(result.factsPromoted).toBe(0)

		// Older duplicate invalidated; newer fact survives.
		expect(
			fake.findDoc("structured_mem", { key: "deploy window" })?.state,
		).toBe("invalidated")
		expect(
			fake.findDoc("structured_mem", { key: "release window" })?.state,
		).toBe("active")

		// The pattern-less event was still acked as processed.
		expect(fake.findDoc("events", { eventId: "evt-noise" })?.dreamerRunId).toBe(
			result.runId,
		)
		expect(gateDoc(fake)?.factsPruned).toBe(1)
	})
})
