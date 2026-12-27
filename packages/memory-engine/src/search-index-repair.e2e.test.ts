/**
 * The search index repair against a real mongot. The gap is real: the
 * generated embeddings of some rows are deleted from this throwaway database's
 * internal collection, so READY indexes stop returning those rows.
 *
 * The clock runs ahead of real time: rows count as old enough at once, and a
 * wait of a minute takes seconds.
 */
import { randomUUID } from "node:crypto"
import { type Db, type Document, MongoClient, ObjectId } from "mongodb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { reconcileRequiredIndex } from "./mongodb-boot-contract.js"
import { deleteAllForAgent } from "./mongodb-erasure.js"
import { buildRequiredIndexManifest } from "./mongodb-required-index-manifest.js"
import { ensureCollections } from "./mongodb-schema.js"
import { REPAIR_SPECS } from "./mongodb-search-index-repair-types.js"
import {
	getSearchIndexRepairStatus,
	runSearchIndexRepairIfDue,
	searchIndexRepairStateId,
} from "./mongodb-search-index-repair-loop.js"
import { createSearchIndexRepairStore } from "./mongodb-search-index-repair-store.js"
import { captureAdmissionToken } from "./mongodb-write-fence.js"
import {
	hasAtlasModelKey,
	resolvePreviewMongoTestUri,
	resolvePreviewVoyageApiKey,
} from "./test-helpers/preview-env.js"
import { waitForSearchIndexesQueryable } from "./test-helpers/search-index-wait.js"

const describeLive = hasAtlasModelKey(resolvePreviewVoyageApiKey())
	? describe
	: describe.skip
const PREFIX = "rep_"
const HOUR = 3_600_000
const ROWS = 30
const COLLECTIONS = REPAIR_SPECS.map((spec) => `${PREFIX}${spec.collection}`)

let client: MongoClient
let db: Db
let version: number[]

const manifest = () =>
	buildRequiredIndexManifest({
		prefix: PREFIX,
		serverVersionArray: version,
	}).filter((entry) => COLLECTIONS.includes(entry.collectionName))

/** Passes quickly, except the wait for rewritten rows: that depends on MongoDB. */
function fastClock() {
	let ahead = HOUR
	return {
		now: () => Date.now() + ahead,
		sleep: async (ms: number) => {
			const real = ms > 5_000 ? 1_000 : ms
			await new Promise((resolve) => setTimeout(resolve, real))
			ahead += ms - real
		},
	}
}

function row(collection: string, agentId: string, i: number): Document {
	const text = REPAIR_SPECS.find((s) => s.collection === collection)!.text
	return {
		_id: new ObjectId(),
		agentId,
		scope: "agent",
		scopeRef: `agent:${agentId}`,
		[text]: `  note ${i} of ${agentId}: the blue kettle שלום 🙂 `,
		timestamp: new Date(Date.now() - i * 1000),
		path: `notes/${i}`,
		docId: `doc-${i % 3}`,
		startLine: i,
		updatedAt: new Date(),
		...(collection === "events" ? { eventId: `${agentId}-${i}` } : {}),
		...(collection === "structured_mem" ? { type: "fact", key: `k${i}` } : {}),
		...(collection === "procedures" ? { procedureId: `p${i}` } : {}),
	}
}

async function repair(
	agentId: string,
	options: {
		signal?: AbortSignal
		clock?: ReturnType<typeof fastClock>
		intervalMs?: number
	} = {},
) {
	return runSearchIndexRepairIfDue({
		host: {
			db,
			prefix: PREFIX,
			agentId,
			requiredManifest: manifest(),
			deploymentFacts: {} as never,
		},
		admission: await captureAdmissionToken({ db, prefix: PREFIX, agentId }),
		intervalMs: HOUR,
		clock: fastClock(),
		...options,
	})
}

const state = (agentId: string) =>
	db
		.collection<{ _id: string } & Document>(`${PREFIX}meta`)
		.findOne({ _id: searchIndexRepairStateId(agentId) })

const setState = (agentId: string, set: Document) =>
	db
		.collection<{ _id: string } & Document>(`${PREFIX}meta`)
		.updateOne({ _id: searchIndexRepairStateId(agentId) }, { $set: set })

/** Ids of the agent's rows that the collection's vector index holds. */
async function held(collection: string, agentId: string): Promise<Set<string>> {
	const spec = REPAIR_SPECS.find((s) => s.collection === collection)!
	const index = manifest().find(
		(entry) =>
			entry.collectionName === `${PREFIX}${collection}` &&
			entry.type === "vectorSearch",
	)!
	const store = createSearchIndexRepairStore({
		db,
		prefix: PREFIX,
		agentId,
		admission: { kind: "admission", agentId, epoch: 0 },
		keepClaim: async () => {},
		renewClaim: async () => {},
	})
	const ids = new Set<string>()
	for await (const page of store.pages(spec))
		for (const id of await store.indexedIds(spec, index, page)) ids.add(id)
	return ids
}

async function loseEmbeddings(collection: string, ids: ObjectId[]) {
	const [index] = (await db
		.collection(`${PREFIX}${collection}`)
		.listSearchIndexes(`${PREFIX}${collection}_vector`)
		.toArray()) as Array<{ id: string }>
	const internal = client.db("__mdb_internal_search")
	const names = (await internal.listCollections().toArray()).map((c) => c.name)
	const generated = names.filter((name) => name.startsWith(`${index.id}-`))
	expect(generated).toHaveLength(1)
	const deleted = await internal
		.collection(generated[0])
		.deleteMany({ _id: { $in: ids } })
	expect(deleted.deletedCount).toBe(ids.length)
}

async function until(check: () => Promise<boolean>, timeoutMs = 90_000) {
	const deadline = Date.now() + timeoutMs
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("timed out")
		await new Promise((resolve) => setTimeout(resolve, 1_000))
	}
}

const all = (collection: string) =>
	db.collection(`${PREFIX}${collection}`).find().sort({ _id: 1 }).toArray()

describeLive("search index repair (live MongoDB)", () => {
	beforeAll(async () => {
		client = await new MongoClient(
			resolvePreviewMongoTestUri(
				"mongodb://127.0.0.1:27019/?directConnection=true",
			),
		).connect()
		db = client.db(`memongo_index_repair_${randomUUID().slice(0, 8)}`)
		version = (await db.admin().buildInfo()).versionArray
		await ensureCollections(db, PREFIX)
		for (const { collection } of REPAIR_SPECS) {
			await db.collection(`${PREFIX}${collection}`).insertMany(
				["ann", "bob"].flatMap((agent) =>
					Array.from({ length: ROWS }, (_, i) => row(collection, agent, i)),
				),
				{ bypassDocumentValidation: true },
			)
		}
		await db.collection(`${PREFIX}knowledge_base`).insertMany(
			["ann", "bob"].map((agentId) => ({
				agentId,
				scopeRef: `agent:${agentId}`,
			})),
			{ bypassDocumentValidation: true },
		)
		await Promise.all(
			manifest().map((entry) =>
				reconcileRequiredIndex(db.collection(entry.collectionName), entry),
			),
		)
		await Promise.all(
			manifest().map(async (entry) => {
				const wait = await waitForSearchIndexesQueryable(
					db.collection(entry.collectionName),
					{ indexNames: [entry.name], timeoutMs: 240_000 },
				)
				expect(wait.ready).toBe(true)
			}),
		)
		for (const { collection } of REPAIR_SPECS)
			await until(async () => (await held(collection, "ann")).size === ROWS)
	}, 300_000)

	afterAll(async () => {
		await db?.dropDatabase().catch(() => {})
		await client?.close()
	})

	it("finds every row of all five collections in both indexes and writes nothing", async () => {
		const before = await Promise.all(REPAIR_SPECS.map((s) => all(s.collection)))
		await repair("bob")
		const status = await getSearchIndexRepairStatus(db, PREFIX, "bob")
		expect(status?.complete).toBe(true)
		expect(status?.indexes).toHaveLength(10)
		for (const index of status?.indexes ?? [])
			expect(index).toMatchObject({ checked: ROWS, missing: 0, repaired: 0 })
		expect(
			await Promise.all(REPAIR_SPECS.map((s) => all(s.collection))),
		).toEqual(before)
	}, 120_000)

	it("is not due again before the interval is over", async () => {
		const before = await getSearchIndexRepairStatus(db, PREFIX, "bob")
		expect(await repair("bob")).toEqual(before?.nextRunAt)
	})

	it("brings lost rows back with their content unchanged, only for its own agent", async () => {
		const before = await Promise.all(REPAIR_SPECS.map((s) => all(s.collection)))
		const lost = new Map<string, ObjectId[]>()
		for (const [i, { collection }] of REPAIR_SPECS.entries()) {
			const ids = (agent: string, n: number) =>
				before[i]
					.filter((r) => r.agentId === agent)
					.slice(0, n)
					.map((r) => r._id)
			lost.set(collection, ids("ann", 12))
			await loseEmbeddings(collection, [...ids("ann", 12), ...ids("bob", 4)])
		}
		for (const { collection } of REPAIR_SPECS)
			await until(
				async () => (await held(collection, "ann")).size === ROWS - 12,
			)

		await repair("ann")

		const status = await getSearchIndexRepairStatus(db, PREFIX, "ann")
		expect(status?.complete).toBe(true)
		for (const { collection } of REPAIR_SPECS) {
			const vector = status?.indexes.find(
				(index) => index.index === `${PREFIX}${collection}_vector`,
			)
			expect(vector).toMatchObject({ missing: 12, repaired: 12, unresolved: 0 })
			expect((await held(collection, "ann")).size).toBe(ROWS)
			expect((await held(collection, "bob")).size).toBe(ROWS - 4)
		}
		expect(
			await Promise.all(REPAIR_SPECS.map((s) => all(s.collection))),
		).toEqual(before)
	}, 300_000)

	it("leaves the agent alone while another process holds the claim", async () => {
		const leaseUntil = new Date(Date.now() + 60_000)
		await setState("bob", { nextRunAt: new Date(0), leaseUntil, owner: "peer" })
		expect(await repair("bob")).toEqual(leaseUntil)
		expect(await state("bob")).toMatchObject({ owner: "peer" })
	})

	it("stops during a wait without writing, and is due again at once", async () => {
		await setState("bob", { nextRunAt: new Date(0), leaseUntil: new Date(0) })
		const before = await Promise.all(REPAIR_SPECS.map((s) => all(s.collection)))
		const controller = new AbortController()
		const clock = fastClock()
		await expect(
			repair("bob", {
				signal: controller.signal,
				clock: { ...clock, sleep: async () => controller.abort() },
			}),
		).rejects.toThrow()
		const after = await state("bob")
		expect(after?.owner).toBeUndefined()
		expect(after?.nextRunAt.getTime()).toBeLessThanOrEqual(Date.now())
		expect(
			await Promise.all(REPAIR_SPECS.map((s) => all(s.collection))),
		).toEqual(before)
	})

	it("waits longer after each run that could do nothing", async () => {
		const clock = {
			...fastClock(),
			sleep: async () => {
				throw new Error("server went away")
			},
		}
		const waits: number[] = []
		for (let i = 0; i < 4; i++) {
			await setState("bob", { nextRunAt: new Date(0) })
			const next = await repair("bob", { clock, intervalMs: 3 * HOUR })
			waits.push(Math.round((next.getTime() - Date.now()) / (HOUR / 2)))
		}
		expect(waits).toEqual([1, 2, 4, 6])
		expect(await state("bob")).toMatchObject({ complete: false, idleRuns: 4 })
	})

	it("does not trust times that a wrong clock put far ahead", async () => {
		const far = new Date(Date.now() + 365 * 24 * HOUR)
		await setState("bob", { nextRunAt: far, leaseUntil: far, owner: "peer" })
		const clock = {
			...fastClock(),
			sleep: async () => {
				throw new Error("server went away")
			},
		}
		const next = await repair("bob", { clock })
		expect(next.getTime()).toBeLessThanOrEqual(Date.now() + HOUR)
	})

	it("remembers what it rewrote when it is stopped right after", async () => {
		await setState("bob", { nextRunAt: new Date(0) })
		const before = await all("events")
		const controller = new AbortController()
		const clock = fastClock()
		await expect(
			repair("bob", {
				signal: controller.signal,
				clock: {
					...clock,
					sleep: async (ms) =>
						ms === 5_000 ? controller.abort() : clock.sleep(ms),
				},
			}),
		).rejects.toThrow()
		const lost = before.filter((r) => r.agentId === "bob").slice(0, 4)
		const tries: Array<{ id: string; tries: number }> = (await state("bob"))
			?.tries
		expect(tries.map((row) => row.id).sort()).toEqual(
			lost.map((r) => String(r._id)).sort(),
		)
		expect(await all("events")).toEqual(before)
	})

	it("repairs nothing for an index that was dropped, and says so", async () => {
		const events = db.collection(`${PREFIX}events`)
		await events.dropSearchIndex(`${PREFIX}events_text`)
		await until(
			async () =>
				(await events.listSearchIndexes(`${PREFIX}events_text`).toArray())
					.length === 0,
		)
		await setState("ann", { nextRunAt: new Date(0) })
		const before = await all("events")
		const next = await repair("ann")
		const status = await getSearchIndexRepairStatus(db, PREFIX, "ann")
		expect(status?.complete).toBe(false)
		expect(next.getTime() - Date.now()).toBeLessThanOrEqual(HOUR / 2)
		expect(
			status?.indexes.find((i) => i.index === `${PREFIX}events_text`),
		).toMatchObject({ checked: 0, repaired: 0, reason: "absent" })
		expect(await all("events")).toEqual(before)
	}, 120_000)

	it("erasing the agent removes what the repair remembers", async () => {
		await deleteAllForAgent({ db, prefix: PREFIX, agentId: "ann" })
		expect(await getSearchIndexRepairStatus(db, PREFIX, "ann")).toBeNull()
		expect(await getSearchIndexRepairStatus(db, PREFIX, "bob")).not.toBeNull()
	}, 60_000)
})
