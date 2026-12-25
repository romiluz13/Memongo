import { randomUUID } from "node:crypto"
import { MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { hydrateActiveSlate } from "./mongodb-active-slate.js"
import { prepareDerivedMemoryPromotion } from "./mongodb-derived-memory.js"
import type { EnrichmentProvider } from "./mongodb-llm-enrichment.js"
import { detectCapabilities } from "./mongodb-schema-capabilities.js"
import { ensureSearchIndexes } from "./mongodb-schema-search-indexes.js"
import { ensureCollections, ensureStandardIndexes } from "./mongodb-schema.js"
import { searchV2 } from "./mongodb-search-v2.js"
import { resolvePreviewMongoTestUri } from "./test-helpers/preview-env.js"
import { waitForSearchIndexesQueryable } from "./test-helpers/search-index-wait.js"

const client = new MongoClient(
	resolvePreviewMongoTestUri(
		"mongodb://127.0.0.1:27017/?directConnection=true",
	),
)
const name = `memongo_junk_facts_${randomUUID().slice(0, 8)}`
const db = client.db(name)
const prefix = "junk_"
const agentId = "agent-junk"
const tenant = {
	agentId,
	scope: "agent" as const,
	scopeRef: `agent:${agentId}`,
}
const words = Array.from({ length: 1100 }, (_, i) => `item${i}`).join(" ")

function row(key: string, value: string, tags: string[]) {
	return {
		...tenant,
		type: "fact",
		key,
		value,
		tags,
		salience: "critical",
		state: "active",
		updatedAt: new Date(),
	}
}

beforeAll(async () => {
	vi.stubEnv("MEMONGO_TELEMETRY_ENABLED", "false")
	await client.connect()
	await ensureCollections(db, prefix)
	await ensureStandardIndexes(db, prefix)
	await ensureSearchIndexes(db, prefix, "atlas-local-preview", "automated")
	for (const [collection, indexNames] of [
		["events", [`${prefix}events_text`]],
		[
			"structured_mem",
			[`${prefix}structured_mem_vector`, `${prefix}structured_mem_text`],
		],
	] as const) {
		const ready = await waitForSearchIndexesQueryable(
			db.collection(`${prefix}${collection}`),
			{ indexNames: [...indexNames], timeoutMs: 180_000 },
		)
		expect(ready.ready).toBe(true)
	}
	await db
		.collection(`${prefix}structured_mem`)
		.insertMany([
			row("active-context-0123456789ab", "there is an outage right now", [
				"active-context",
				"outage",
			]),
			row("release-outage", "the release is blocked by an outage right now", [
				"release",
			]),
		])
})

afterAll(async () => {
	try {
		await db.dropDatabase()
	} finally {
		vi.unstubAllEnvs()
		await client.close()
	}
})

describe("rows stored by the critical-word rule", () => {
	it("stay out of the Active Slate and stay stored", async () => {
		const slate = await hydrateActiveSlate({ db, prefix, ...tenant })
		expect(slate.items.map((item) => item.title)).toEqual(["release-outage"])
		expect(
			await db
				.collection(`${prefix}structured_mem`)
				.countDocuments({ key: "active-context-0123456789ab" }),
		).toBe(1)
	})

	it("stay out of the active-critical search lane", async () => {
		const capabilities = await detectCapabilities(db, `${prefix}structured_mem`)
		const keys = async () => {
			const response = await searchV2(
				db,
				prefix,
				"what outage is happening right now",
				agentId,
				{
					availablePaths: new Set(["active-critical"]),
					scope: tenant.scope,
					agentScopeRef: tenant.scopeRef,
					searchOptions: {
						conversationEvidenceMode: "disabled",
						allowHybridBackstop: false,
						capabilities,
					},
				},
			)
			expect(response.metadata.pathsExecuted).toContain("active-critical")
			return response.results.map((result) => result.canonicalId)
		}
		await expect
			.poll(keys, { timeout: 90_000, interval: 2_000 })
			.toContain("structured:fact:release-outage")
		expect(await keys()).toEqual(["structured:fact:release-outage"])
	})
})

describe("derived memory from a message past the 1,024-clause limit", () => {
	const body = `I prefer ${words}`
	function event(role: "user" | "assistant" = "user") {
		return {
			...tenant,
			eventId: randomUUID(),
			role,
			body,
			timestamp: new Date(),
		}
	}

	it("completes for a long fact and still finds its support", async () => {
		await db.collection(`${prefix}events`).insertOne(event())
		await expect
			.poll(
				async () =>
					(
						await prepareDerivedMemoryPromotion({
							db,
							prefix,
							event: event(),
							prefetchedLlmFacts: [words],
						})
					).structuredCandidates.map((candidate) => candidate.type),
				{ timeout: 90_000, interval: 2_000 },
			)
			.toEqual(["fact"])
	})

	it.each([
		["fact", "assistant", words, body],
		["whole-message claim", "user", `My ${words}`, `My ${words}`],
	] as const)("completes for a provider %s of that size", async (_, role, fact, text) => {
		const provider: EnrichmentProvider = {
			name: "stub",
			chatCompletion: async (params) =>
				JSON.stringify(params.messages).includes("validFrom")
					? { content: JSON.stringify({ validFrom: null, validTo: null }) }
					: { content: JSON.stringify({ facts: [fact] }) },
		}
		await expect(
			prepareDerivedMemoryPromotion({
				db,
				prefix,
				event: { ...event(role), body: text },
				provider,
				model: "stub",
			}),
		).resolves.toBeTruthy()
	})
})
