// Where consolidation's facts come from: the configured model, or nothing.
// Runs consolidateMemory against the stateful Mongo fake.
import { beforeEach, describe, expect, it, vi } from "vitest"
import { consolidateMemory } from "./mongodb-consolidator.js"
import type { EnrichmentProvider } from "./mongodb-llm-enrichment.js"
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

function modelAnswering(factsFor: (body: string) => string[]) {
	const asked: string[] = []
	model.provider = {
		name: "fake",
		chatCompletion: async ({ messages }) => {
			const prompt = messages.at(-1)?.content ?? ""
			const body =
				/<transcript>\n([\s\S]*)\n<\/transcript>/.exec(prompt)?.[1] ?? ""
			// Deduction and induction reason over stored facts, not transcripts.
			if (!body) return { content: JSON.stringify({ facts: [] }) }
			asked.push(body)
			return { content: JSON.stringify({ facts: factsFor(body) }) }
		},
	}
	return asked
}

describe("consolidation with a model", () => {
	it("stores what the model states, and only asks it about user messages", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvents(fake, "user", [
			"Window seats, always, when flying",
			"I like those suggestions!",
		])
		await seedEvents(fake, "assistant", ["I prefer aisle seats"])
		const asked = modelAnswering((body) =>
			body.startsWith("Window") ? ["The user sits by the window"] : [],
		)

		const result = await run(fake)

		expect(asked.sort()).toEqual([
			"I like those suggestions!",
			"Window seats, always, when flying",
		])
		expect(result).toMatchObject({ factsPromoted: 1, eventsProcessed: 3 })
		expect(
			await fake.collection("structured_mem").find({}).toArray(),
		).toMatchObject([
			{
				type: "fact",
				value: "The user sits by the window",
				sourceEventIds: ["user-0"],
			},
		])
	})

	it("keeps a talkative model inside the run's search ledger", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedEvents(
			fake,
			"user",
			Array.from({ length: 4 }, (_, index) => `Trip number ${index}`),
		)
		// One word per value: the fake's similarity is shared words.
		modelAnswering((body) =>
			Array.from(
				{ length: 80 },
				(_, index) => `detail${index}of${body.replaceAll(" ", "")}`,
			),
		)

		const result = await consolidateMemory({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			options: { maxEvents: 4 },
		})

		expect(result).toMatchObject({ factsPromoted: 20, eventsProcessed: 4 })
	})
})
