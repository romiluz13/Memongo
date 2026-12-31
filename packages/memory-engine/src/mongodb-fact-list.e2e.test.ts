// A fact the model read once, on a live replica set with mongot: the real
// validators and indexes, the real job runner and real search. Only the model
// is stood in for. The database is disposable and dropped afterwards.

import { randomUUID } from "node:crypto"
import { type Db, MongoClient } from "mongodb"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import { buildRequiredIndexManifest } from "./mongodb-required-index-manifest.js"
import {
	ensureCollections,
	ensureSchemaValidation,
	ensureStandardIndexes,
} from "./mongodb-schema.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"
import { resolvePreviewMongoTestUri } from "./test-helpers/preview-env.js"
import { waitForSearchIndexesQueryable } from "./test-helpers/search-index-wait.js"

const FACT = "The user moved to Berlin last month"

vi.mock("./mongodb-llm-enrichment.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-llm-enrichment.js")>()),
	resolveEnrichmentProvider: () => ({
		name: "test",
		chatCompletion: async (params: { messages: unknown }) => ({
			content: JSON.stringify(params.messages).includes("validFrom")
				? '{"validFrom":null,"validTo":null}'
				: JSON.stringify({
						facts: ["The user moved to Berlin last month"],
					}),
		}),
	}),
}))

captureManagerPrototype(MongoDBMemoryManager)

const PREFIX = "facts_"
const agentId = "agent-facts"
const OWNER = {
	agentId,
	scope: "agent" as const,
	scopeRef: `agent:${agentId}`,
}
const client = new MongoClient(
	resolvePreviewMongoTestUri(
		"mongodb://127.0.0.1:27017/?directConnection=true",
	),
	{ monitorCommands: true },
)
let db: Db
let manifest: ReturnType<typeof buildRequiredIndexManifest>

beforeAll(async () => {
	vi.stubEnv("MEMONGO_TELEMETRY_ENABLED", "false")
	vi.stubEnv("MEMONGO_EXTRACTION_LLM", "")
	vi.stubEnv("MEMONGO_AUTO_CONSOLIDATION_MS", "0")
	await client.connect()
	db = client.db(
		`memongo_facts_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
	)
	await ensureCollections(db, PREFIX)
	await ensureSchemaValidation(db, PREFIX)
	await ensureStandardIndexes(db, PREFIX)
	// Text indexes only: the vector ones need an embedding key.
	const names = [`${PREFIX}chunks_text`, `${PREFIX}structured_mem_text`]
	manifest = buildRequiredIndexManifest({ prefix: PREFIX }).filter((index) =>
		names.includes(index.name),
	)
	expect(manifest).toHaveLength(names.length)
	for (const index of manifest) {
		const collection = db.collection(index.collectionName)
		await collection.createSearchIndex({
			name: index.name,
			definition: index.definition,
		})
		const ready = await waitForSearchIndexesQueryable(collection, {
			indexNames: [index.name],
			timeoutMs: 120_000,
		})
		expect(ready.ready).toBe(true)
	}
}, 150_000)

afterAll(async () => {
	try {
		await db?.dropDatabase()
	} finally {
		vi.unstubAllEnvs()
		await client.close()
	}
}, 60_000)

it("a statement made once is listed, not returned as a fact by search, then confirmed", async () => {
	const manager = buildMockManager({
		client,
		db,
		prefix: PREFIX,
		agentId,
		agentScopeRef: OWNER.scopeRef,
		requiredManifest: manifest,
		closed: false,
		writeQueueDepth: 0,
		memoryJobWorkerId: "worker-facts",
		memoryJobWorkerStopped: false,
		memoryJobOperationContexts: new Map(),
		shouldRunPostWriteDerivedWork: () => true,
		startMemoryJobWorker: () => {},
		wakeMemoryJobWorker: () => {},
		schedulePostWriteDerivations: async () => {},
		scheduleQueryCacheInvalidation: () => {},
	}) as MongoDBMemoryManager
	const search = () =>
		manager.search("Where did the user move to? Berlin", {
			scope: OWNER.scope,
			scopeRef: OWNER.scopeRef,
		})
	const factResults = async () =>
		(await search()).filter((result) => result.source === "structured")

	const { eventId } = await manager.writeConversationEvent({
		role: "user",
		body: "I moved to Berlin last month",
	})
	await (
		Reflect.get(manager, "drainMemoryJobQueue") as () => Promise<void>
	).call(manager)

	// The owner's other messages, newer and with no proposal. Without them this
	// index and the one with the same keys tie.
	const events = db.collection(`${PREFIX}events`)
	const { _id, unconfirmedFacts, ...message } =
		(await events.findOne({ eventId })) ?? {}
	expect(unconfirmedFacts).toHaveLength(1)
	await events.insertMany(
		Array.from({ length: 500 }, (_, index) => ({
			...message,
			eventId: `filler-${index}`,
			body: `Lunch order ${index}`,
			timestamp: new Date(Date.now() + index * 1000),
		})),
	)

	const commands: Array<Record<string, unknown>> = []
	client.on("commandStarted", (event) => {
		if (event.commandName === "find") commands.push(event.command)
	})
	const { items } = await manager.listLifecycleItems({ state: "unconfirmed" })
	client.removeAllListeners("commandStarted")

	expect(items).toEqual([
		expect.objectContaining({
			...OWNER,
			value: FACT,
			sourceEventIds: [eventId],
		}),
	])

	// The list's own read of the messages, explained as it was sent.
	const read = commands.find(
		(command) => command.find === `${PREFIX}events`,
	) as { filter: Record<string, unknown>; sort: Record<string, 1 | -1> }
	const plan = await events
		.find(read.filter)
		.sort(read.sort)
		.explain("executionStats")
	expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain(
		"idx_events_unconfirmed_facts",
	)
	expect(plan.executionStats.totalDocsExamined).toBe(1)

	// The message itself is found, so search is working, and it says nothing new.
	await expect
		.poll(async () => (await search()).length, {
			timeout: 60_000,
			interval: 2_000,
		})
		.toBeGreaterThan(0)
	const before = await search()
	expect(before.filter((result) => result.source === "structured")).toEqual([])
	expect(JSON.stringify(before)).not.toContain("unconfirmedFacts")
	expect(JSON.stringify(before)).not.toContain(FACT)

	await manager.writeStructuredMemory({
		...(items[0] as Parameters<typeof manager.writeStructuredMemory>[0]),
	})

	await expect
		.poll(async () => JSON.stringify(await factResults()), {
			timeout: 60_000,
			interval: 2_000,
		})
		.toContain(FACT)
	expect(
		(await manager.listLifecycleItems({ state: "unconfirmed" })).items,
	).toEqual([])
	expect((await manager.listLifecycleItems({})).items).toEqual([
		expect.objectContaining({
			data: expect.objectContaining({
				value: FACT,
				sourceEventIds: [eventId],
			}),
		}),
	])
}, 240_000)
