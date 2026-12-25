// Consolidation takes no fact from a message: the extraction job behind each
// saved message does that.
// Runs consolidateMemory against the stateful Mongo fake.
import { beforeEach, describe, expect, it, vi } from "vitest"
import { consolidateMemory } from "./mongodb-consolidator.js"
import { extractAndUpsertEntities } from "./mongodb-graph.js"
import type { EnrichmentProvider } from "./mongodb-llm-enrichment.js"
import { quietModel } from "./test-helpers/quiet-model.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

const model = vi.hoisted(() => ({
	provider: null as EnrichmentProvider | null,
}))
vi.mock("./mongodb-llm-enrichment.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	resolveEnrichmentProvider: () => model.provider,
}))

vi.mock("./mongodb-graph.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	extractAndUpsertEntities: vi.fn(async () => ({
		entities: [],
		diagnostics: {
			durationMs: 1,
			extractionMethod: "regex",
			entitiesExtracted: 0,
			relationsCreated: 0,
		},
	})),
}))

const PREFIX = "test_"
const AGENT = "agent-1"

type Fake = ReturnType<typeof createStatefulMongoFake>

async function seedEvents(fake: Fake, role: string, bodies: string[]) {
	for (const [index, body] of bodies.entries())
		await fake.collection("events").insertOne({
			eventId: `${role}-${index}`,
			agentId: AGENT,
			role,
			body,
			scope: "agent",
			scopeRef: `agent:${AGENT}`,
			timestamp: new Date(Date.UTC(2026, 7, 3, 10, index)),
		})
}

const run = (fake: Fake) =>
	consolidateMemory({ db: fake.db, prefix: PREFIX, agentId: AGENT })

beforeEach(() => {
	model.provider = null
})

describe("consolidation without a model", () => {
	it("stores no fact from a sentence and still acknowledges the events", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvents(fake, "user", [
			"I like those suggestions!",
			"I want to send you chapter 18",
			"You should try the quesadilla",
		])

		const result = await run(fake)

		expect(result).toMatchObject({ factsPromoted: 0, eventsProcessed: 3 })
		expect(await fake.collection("structured_mem").find({}).toArray()).toEqual(
			[],
		)
		const events = await fake.collection("events").find({}).toArray()
		expect(events.map((event) => event.dreamerRunId)).toEqual([
			result.runId,
			result.runId,
			result.runId,
		])
	})
})

describe("consolidation with a model", () => {
	it("asks it nothing about messages and stores no fact from them", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvents(fake, "user", ["Window seats, always, when flying"])
		await seedEvents(fake, "assistant", ["I prefer aisle seats"])
		const asked = vi.fn(quietModel.chatCompletion)
		model.provider = { name: "quiet", chatCompletion: asked }

		const result = await run(fake)

		expect(asked).not.toHaveBeenCalled()
		expect(result).toMatchObject({
			factsPromoted: 0,
			conflictsResolved: 0,
			eventsProcessed: 2,
		})
		expect(await fake.collection("structured_mem").find({}).toArray()).toEqual(
			[],
		)
	})
})

describe("consolidation and the graph", () => {
	it("leaves entities to the extraction job and acknowledges a screened event", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvents(fake, "user", ["Talked to @mongodb about Atlas"])

		const result = await run(fake)

		expect(result.eventsProcessed).toBe(1)
		expect(extractAndUpsertEntities).not.toHaveBeenCalled()
		expect(await fake.collection("projection_runs").find({}).toArray()).toEqual(
			[],
		)
	})
})
