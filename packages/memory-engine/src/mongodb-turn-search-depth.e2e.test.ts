/**
 * Turn search depth against a real mongot with automated embedding.
 *
 * A turn's score adds its word match to its similarity. The word match was read
 * from a list four times the number of results asked for, so a turn close in
 * meaning but far down that list lost the match when few results were asked
 * for, and turns sharing only "how many ... in total" passed it.
 *
 * Needs an embedding key; every query and turn is a paid embedding.
 */
import { randomUUID } from "node:crypto"
import { type Db, type Document, MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { reconcileRequiredIndex } from "./mongodb-boot-contract.js"
import { buildRequiredIndexManifest } from "./mongodb-required-index-manifest.js"
import { chunksCollection } from "./mongodb-schema.js"
import { detectServerVersionArray } from "./mongodb-schema-search-readiness.js"
import { mongoSearch } from "./mongodb-search.js"
import {
	resolvePreviewMongoTestUri,
	resolvePreviewVoyageApiKey,
} from "./test-helpers/preview-env.js"
import { waitForSearchIndexesQueryable } from "./test-helpers/search-index-wait.js"

const TEST_URI = resolvePreviewMongoTestUri(
	"mongodb://127.0.0.1:27019/?directConnection=true",
)
const PREFIX = "depth_"
const QUERY = "How many fish are there in total in both of my aquariums?"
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
const TURNS = [
	TANK,
	"Bubbles the betta swims alone in the old 10-gallon aquarium.",
	...TOPICS.flatMap((topic) => [
		`How many ${topic} are there in total?`,
		`Are there many ${topic}, and how many in total in both of my lists?`,
		`In total, how many ${topic} are there in both of my notes?`,
	]),
]

let client: MongoClient
let db: Db

const search = async (maxResults: number) =>
	(
		await mongoSearch(chunksCollection(db, PREFIX), QUERY, null, {
			maxResults,
			minScore: 0.1,
			fusionMethod: "scoreFusion",
			vectorIndexName: `${PREFIX}chunks_vector`,
			textIndexName: `${PREFIX}chunks_text`,
			filter: { agentId: "depth" },
		})
	).map(({ snippet, score }) => ({ snippet, score }))

describe.skipIf(!resolvePreviewVoyageApiKey())(
	"turn search depth on a real server",
	() => {
		beforeAll(async () => {
			client = new MongoClient(TEST_URI)
			await client.connect()
			db = client.db(`memongo_turn_depth_${randomUUID().slice(0, 8)}`)
			const chunks = chunksCollection(db, PREFIX)
			await db.createCollection(chunks.collectionName)
			const indexes = buildRequiredIndexManifest({
				prefix: PREFIX,
				serverVersionArray: await detectServerVersionArray(db),
			}).filter((entry) => entry.collectionName === chunks.collectionName)
			for (const entry of indexes) await reconcileRequiredIndex(chunks, entry)
			const ready = await waitForSearchIndexesQueryable(chunks, {
				indexNames: indexes.map((entry) => entry.name),
				timeoutMs: 180_000,
			})
			if (!ready.ready) throw new Error("turn search indexes never ready")
			await chunks.insertMany(
				TURNS.map((text, index) => ({
					path: `events/${index}`,
					agentId: "depth",
					source: "conversation",
					text,
				})),
			)
			const deadline = Date.now() + 120_000
			// The word index and the vector index catch up separately, and a search
			// returns a turn as soon as either has it.
			const found = async (stage: Document) =>
				(await chunks.aggregate([stage]).toArray()).length
			const inBoth = async () =>
				Math.min(
					await found({
						$search: {
							index: `${PREFIX}chunks_text`,
							equals: { path: "agentId", value: "depth" },
						},
					}),
					await found({
						$vectorSearch: {
							index: `${PREFIX}chunks_vector`,
							path: "text",
							query: { text: QUERY },
							filter: { agentId: "depth" },
							numCandidates: 500,
							limit: 500,
						},
					}),
				)
			while ((await inBoth()) < TURNS.length) {
				if (Date.now() > deadline) throw new Error("turns never searchable")
				await new Promise((resolve) => setTimeout(resolve, 500))
			}
		}, 360_000)

		afterAll(async () => {
			await db?.dropDatabase()
			await client?.close()
		})

		it("scores a turn the same when five results are asked for as when fifty are", async () => {
			const tank = async (maxResults: number) =>
				(await search(maxResults)).find((hit) => hit.snippet === TANK)?.score
			const fifty = await tank(50)
			const five = await tank(5)
			// One query embedded twice moves a score by about 0.001.
			expect(Math.abs((fifty ?? 0) - (five ?? 0))).toBeLessThan(0.003)
			expect(five).toBeGreaterThan(0.6)
		})
	},
)
