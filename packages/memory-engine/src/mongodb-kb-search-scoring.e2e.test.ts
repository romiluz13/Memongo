/**
 * KB hybrid scoring against a real mongot with automated embedding.
 *
 * A KB result must not depend on how many other chunks the tenant has:
 * `$scoreFusion` with minMaxScaler scored the lowest chunk of each input 0, so
 * a tenant's only matching chunk was dropped by minScore.
 *
 * Nor on how many results are asked for: the word match was read from a list
 * four times that number, so a chunk far down it lost the match in a short
 * answer and kept it in a long one.
 *
 * Each case is its own tenant in one collection, so one index build serves all.
 * Needs an embedding key; every query and chunk is a paid embedding.
 */
import { randomUUID } from "node:crypto"
import { type Db, MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { hashText } from "./internal.js"
import { reconcileRequiredIndex } from "./mongodb-boot-contract.js"
import { ingestToKB } from "./mongodb-kb.js"
import { searchKB } from "./mongodb-kb-search.js"
import { buildRequiredIndexManifest } from "./mongodb-required-index-manifest.js"
import {
	ensureCollections,
	ensureStandardIndexes,
	kbChunksCollection,
} from "./mongodb-schema.js"
import { detectServerVersionArray } from "./mongodb-schema-search-readiness.js"
import {
	resolvePreviewMongoTestUri,
	resolvePreviewVoyageApiKey,
} from "./test-helpers/preview-env.js"
import { waitForSearchIndexesQueryable } from "./test-helpers/search-index-wait.js"

const TEST_URI = resolvePreviewMongoTestUri(
	"mongodb://127.0.0.1:27019/?directConnection=true",
)
const TEST_DB =
	process.env.MEMONGO_TEST_KB_DB?.trim() ||
	`memongo_kb_scoring_${randomUUID().slice(0, 8)}`
const PREFIX = "kbscore_"
const VECTOR_INDEX = `${PREFIX}kb_chunks_vector`
const TEXT_INDEX = `${PREFIX}kb_chunks_text`

const ROTATE =
	"Rotate the production database credentials every 90 days using the vault rotation job."
const LEAK =
	"When a secret leaks, revoke it at once and issue a new password before investigating."
const EXPIRY =
	"Service account keys expire after one quarter; renew them through the platform portal."
const RESTORE =
	"The database backup is restored to a staging cluster monthly to prove it works."
const FAILOVER =
	"Incident runbook for database outages: fail over to the secondary, then verify writes."
const CARD_READER =
	"Lunch allowance changes: see note ERR_4471 about the new cafeteria card reader."

// Many chunks share the question's common words; the one that answers it does not.
const DEPTH_QUERY = "How many fish are there in total in both of my aquariums?"
const TANK =
	"There are ten neon tetras, five golden honey gouramis and a small pleco catfish in my 20-gallon tank."
const TOPICS = [
	"chairs in the hall",
	"pages in this report",
	"stairs in the tower",
	"songs on the album",
	"invoices for March",
	"players in the squad",
	"parking spaces downtown",
	"tiles for the kitchen",
	"seats on the coach",
	"lessons in the course",
	"stops on the bus line",
	"letters in the alphabet",
]

const TENANTS = {
	one: [ROTATE],
	two: [ROTATE, LEAK],
	three: [ROTATE, LEAK, EXPIRY],
	order: [RESTORE, LEAK],
	exact: [ROTATE, LEAK, EXPIRY, RESTORE, FAILOVER, CARD_READER],
	depth: [
		TANK,
		"Bubbles the betta swims alone in the old 10-gallon aquarium.",
		...TOPICS.flatMap((topic) => [
			`How many ${topic} are there in total?`,
			`Are there many ${topic}, and how many in total in both of my lists?`,
			`In total, how many ${topic} are there in both of my notes?`,
		]),
	],
}

let client: MongoClient
let db: Db

async function search(
	tenant: keyof typeof TENANTS,
	query: string,
	depth: { maxResults?: number; numCandidates?: number } = {},
) {
	const results = await searchKB(kbChunksCollection(db, PREFIX), query, null, {
		maxResults: 5,
		...depth,
		minScore: 0.1,
		scopeRef: `agent:${tenant}`,
		vectorIndexName: VECTOR_INDEX,
		textIndexName: TEXT_INDEX,
		embeddingMode: "automated",
	})
	const scored = results.map(({ snippet, score }) => ({
		text: snippet,
		score,
	}))
	console.log(JSON.stringify({ tenant, query, ...depth, scored }))
	return scored
}

function vectorOrder(tenant: keyof typeof TENANTS, query: string) {
	return kbChunksCollection(db, PREFIX)
		.aggregate<{ text: string }>([
			{
				$vectorSearch: {
					index: VECTOR_INDEX,
					path: "text",
					query: { text: query },
					filter: { scopeRef: `agent:${tenant}` },
					numCandidates: 100,
					limit: 100,
				},
			},
		])
		.map((doc) => doc.text)
		.toArray()
}

async function waitUntilSearchable(tenant: keyof typeof TENANTS) {
	const expected = TENANTS[tenant].length
	const deadline = Date.now() + 120_000
	let seen = { vector: 0, text: 0 }
	while (Date.now() < deadline) {
		const text = await kbChunksCollection(db, PREFIX)
			.aggregate([
				{
					$search: {
						index: TEXT_INDEX,
						equals: { path: "scopeRef", value: `agent:${tenant}` },
					},
				},
			])
			.toArray()
		seen = {
			vector: (await vectorOrder(tenant, "policy")).length,
			text: text.length,
		}
		if (seen.vector === expected && seen.text === expected) return
		await new Promise((resolve) => setTimeout(resolve, 1_000))
	}
	throw new Error(`${tenant} never became searchable: ${JSON.stringify(seen)}`)
}

describe.skipIf(!resolvePreviewVoyageApiKey())(
	"KB hybrid scoring on a real server",
	() => {
		beforeAll(async () => {
			client = new MongoClient(TEST_URI)
			await client.connect()
			db = client.db(TEST_DB)
			await ensureCollections(db, PREFIX)
			await ensureStandardIndexes(db, PREFIX)
			const chunks = kbChunksCollection(db, PREFIX)
			const indexes = buildRequiredIndexManifest({
				prefix: PREFIX,
				serverVersionArray: await detectServerVersionArray(db),
			}).filter((entry) => entry.collectionName === chunks.collectionName)
			for (const entry of indexes) {
				await reconcileRequiredIndex(chunks, entry)
			}
			const ready = await waitForSearchIndexesQueryable(chunks, {
				indexNames: [VECTOR_INDEX, TEXT_INDEX],
				timeoutMs: 180_000,
			})
			if (!ready.ready) throw new Error("KB search indexes never ready")
			for (const [agentId, contents] of Object.entries(TENANTS)) {
				const ingested = await ingestToKB({
					db,
					prefix: PREFIX,
					embeddingMode: "automated",
					scope: { agentId, scope: "agent" },
					documents: contents.map((content, i) => ({
						title: `${agentId}-${i}`,
						content,
						source: { type: "manual", importedBy: "api" },
						hash: hashText(content),
					})),
				})
				expect(ingested.errors).toEqual([])
			}
			for (const tenant of Object.keys(TENANTS)) {
				await waitUntilSearchable(tenant as keyof typeof TENANTS)
			}
		})

		afterAll(async () => {
			await db?.dropDatabase()
			await client?.close()
		})

		it.each(["one", "two", "three"] as const)(
			"returns every matching chunk of a knowledge base of %s",
			async (tenant) => {
				const results = await search(
					tenant,
					"how often do we rotate database credentials and passwords",
				)

				expect(results.map((result) => result.text).toSorted()).toEqual(
					TENANTS[tenant].toSorted(),
				)
			},
		)

		it("ranks a strong semantic-only hit above a weak double hit", async () => {
			const results = await search(
				"order",
				"what to do if an API token is exposed publicly",
			)

			expect(results.map((result) => result.text)).toEqual([LEAK, RESTORE])
		})

		it("returns an exact-name text hit that the vector input alone would cut", async () => {
			const query = "database password rotation ERR_4471"
			const byVector = await vectorOrder("exact", query)
			expect(byVector.indexOf(CARD_READER)).toBeGreaterThanOrEqual(5)

			const results = await search("exact", query)

			expect(results.map((result) => result.text)).toContain(CARD_READER)
		})

		it("scores a chunk the same when five results are asked for as when fifty are", async () => {
			const tank = async (maxResults: number) =>
				(
					await search("depth", DEPTH_QUERY, {
						maxResults,
						// What the manager passes by default.
						numCandidates: 500,
					})
				).find((result) => result.text === TANK)?.score

			const fifty = await tank(50)
			const five = await tank(5)

			console.log(JSON.stringify({ tankScore: { five, fifty } }))
			expect(five).toBeDefined()
			// One query embedded twice moves a score by about 0.001.
			expect(Math.abs((fifty ?? 0) - (five ?? 0))).toBeLessThan(0.003)
		})

		it("does not give the only chunk of an irrelevant query a high score", async () => {
			const [result] = await search("one", "banana bread recipe with walnuts")

			expect(result?.score).toBeLessThan(0.65)
		})
	},
)
