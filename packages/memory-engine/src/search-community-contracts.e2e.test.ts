import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { MongoClient, type Document } from "mongodb"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { searchV2, type SearchV2Context } from "./mongodb-search-v2.js"
import { ensureCollections } from "./mongodb-schema.js"
import { detectCapabilities } from "./mongodb-schema-capabilities.js"
import { ensureSearchIndexes } from "./mongodb-schema-search-indexes.js"
import { ensureCoreStandardIndexes } from "./mongodb-schema-standard-indexes-core.js"
import type { DetectedCapabilities } from "./mongodb-schema-types.js"
import { INDEX_AUTOEMBED_MODEL } from "./mongodb-schema-search-definitions.js"
import { waitForSearchIndexesQueryable } from "./test-helpers/search-index-wait.js"

const uri = process.env.MEMONGO_TEST_MONGODB_URI
if (
	!uri ||
	new URL(uri).hostname !== "127.0.0.1" ||
	new URL(uri).port !== "27218"
)
	throw new Error("E221 explicit owned server only")
const client = new MongoClient(uri, { monitorCommands: true })
const name = `memongo_e221_search_${randomUUID().replaceAll("-", "")}`
const db = client.db(name),
	prefix = "test_"
const now = new Date(),
	past = new Date(now.getTime() - 3600000),
	future = new Date(now.getTime() + 3600000)
// The structured lane is refused without Search; the other two run on it.
let searchCapabilities: DetectedCapabilities
const withoutSearch = {
	vectorSearch: false,
	textSearch: false,
	scoreFusion: false,
	rankFusion: false,
	storedSource: false,
	vectorIndexMethod: false,
}
const commands: Document[] = []
client.on("commandStarted", (event) => {
	if (event.databaseName === name && event.commandName === "aggregate")
		commands.push(event.command)
})
function evidence(label: string, value: unknown) {
	const dir = process.env.E22_FETCH_EVIDENCE_DIR
	if (!dir) throw new Error("E221 evidence directory required")
	writeFileSync(`${dir}/community-search-${label}.json`, JSON.stringify(value))
}
beforeAll(async () => {
	evidence("fixture-worker", { fixturePid: process.pid })
	await client.connect()
	await ensureCollections(db, prefix)
	await ensureCoreStandardIndexes(db, prefix)
	// Without the TTL index the seeded expired row outlives the indexing wait,
	// so only the query can keep it out of the results.
	await db.collection(`${prefix}chunks`).dropIndex("idx_chunks_ttl_expires_at")
	await ensureSearchIndexes(db, prefix, "atlas-local-preview", "automated")
	for (const collection of ["chunks", "kb_chunks"]) {
		await waitForSearchIndexesQueryable(
			db.collection(`${prefix}${collection}`),
			{
				indexNames: [
					`${prefix}${collection}_text`,
					`${prefix}${collection}_vector`,
				],
				timeoutMs: 90_000,
			},
		)
	}
	searchCapabilities = await detectCapabilities(db, `${prefix}chunks`)
	const indexes: Record<string, Document[]> = {}
	for (const collection of await db
		.listCollections({}, { nameOnly: true })
		.toArray())
		indexes[collection.name] = await db
			.collection(collection.name)
			.listIndexes()
			.toArray()
	// #101 R7: structured search no longer uses $text, so its index is gone.
	expect(
		indexes[`${prefix}structured_mem`].some(
			(entry) => entry.name === "idx_structured_text",
		),
	).toBe(false)
	evidence("indexes", {
		name,
		indexes,
		searchCapabilities,
		server: await db.command({ buildInfo: 1 }),
	})
	commands.length = 0
}, 180_000)
afterAll(async () => {
	try {
		evidence("commands", commands)
		await db.dropDatabase()
		const listed = await client
			.db("admin")
			.admin()
			.listDatabases({ nameOnly: true, filter: { name } })
		evidence("cleanup", { name, databases: listed.databases })
		expect(listed.databases).toEqual([])
		// One native fusion per text lane, plus the hybrid lane's count; the
		// refused structured lane sends nothing, and no lane uses $text.
		expect(
			commands
				.map((c) => `${c.aggregate} ${Object.keys(c.pipeline[0])[0]}`)
				.sort(),
		).toEqual([
			`${prefix}chunks $match`,
			`${prefix}chunks $scoreFusion`,
			`${prefix}kb_chunks $scoreFusion`,
		])
		expect(JSON.stringify(commands)).not.toContain('"$text"')
	} finally {
		await client.close()
	}
})
function identity(agentId: string) {
	return { agentId, scope: "agent", scopeRef: `agent:${agentId}` }
}
function search(
	agentId: string,
	query: string,
	path: "structured" | "hybrid" | "kb",
	options: SearchV2Context["searchOptions"] = {},
) {
	return searchV2(db, prefix, query, agentId, {
		availablePaths: new Set([path]),
		maxResults: 20,
		searchOptions: {
			capabilities: withoutSearch,
			conversationEvidenceMode: "disabled",
			allowHybridBackstop: false,
			questionDate: now,
			...options,
		},
	})
}
// Every seeded row must be indexed, or a row that "did not come back" proves
// nothing. These probes are not part of the commands under test.
// Auto-embedding can take more than a minute on a busy server.
async function indexed(name: "chunks" | "kb_chunks", text: string) {
	const mark = commands.length
	const collection = db.collection(`${prefix}${name}`)
	await vi.waitFor(
		async () => {
			const total = await collection.countDocuments()
			const lexical = await collection
				.aggregate([
					{
						$search: {
							index: `${prefix}${name}_text`,
							text: { query: text, path: "text" },
						},
					},
				])
				.toArray()
			const semantic = await collection
				.aggregate([
					{
						$vectorSearch: {
							index: `${prefix}${name}_vector`,
							path: "text",
							query: { text },
							model: INDEX_AUTOEMBED_MODEL,
							numCandidates: 100,
							limit: 100,
						},
					},
				])
				.toArray()
			expect([lexical.length, semantic.length]).toEqual([total, total])
		},
		{ timeout: 150_000, interval: 1_000 },
	)
	commands.length = mark
}
async function structured(agentId: string, rows: Document[]) {
	await db.collection(`${prefix}structured_mem`).insertMany(
		rows.map((row) => ({
			...identity(agentId),
			type: "fact",
			state: "active",
			updatedAt: now,
			...row,
		})),
	)
}
it("community structured search is lane-unavailable, never $text or a silent empty", async () => {
	const agentId = randomUUID(),
		value = "preference graphite"
	await structured(agentId, [{ key: "chosen", value }])
	const result = await search(agentId, value, "structured", {
		structuredScope: { type: "fact" },
	})
	expect(result.results).toEqual([])
	expect(result.metadata.laneOutcomes).toContainEqual({
		lane: "structured",
		stage: "lane",
		outcome: "failed",
		reason: "lane-unavailable",
	})
	expect(result.metadata.outcomeStatus).toBe("failed")
	evidence("structured-unavailable", result)
})
it("hybrid ordinary text applies identity, lifecycle and validity predicates", async () => {
	const agentId = randomUUID(),
		text = "graphite amber"
	const rows = [
		{ id: "chosen" },
		{ id: "foreign", ...identity(randomUUID()) },
		{ id: "expired", expiresAt: past },
		{ id: "closed", invalidAt: past },
		{ id: "future", validAt: future },
		{ id: "deleted", status: "deleted" },
	]
	await db.collection(`${prefix}chunks`).insertMany(
		rows.map(({ id, ...row }) => ({
			...identity(agentId),
			path: `events/${id}`,
			hash: randomUUID(),
			text,
			startLine: 1,
			endLine: 1,
			source: "conversation",
			status: "active",
			updatedAt: now,
			...row,
		})),
	)
	await indexed("chunks", text)
	const result = await search(agentId, text, "hybrid", {
		capabilities: searchCapabilities,
	})
	expect(result.results.map((hit) => hit.canonicalId)).toEqual(["event:chosen"])
	expect(result.results[0].snippet).toBe(text)
	expect(
		await db
			.collection(`${prefix}chunks`)
			.countDocuments({ agentId, path: "events/expired" }),
	).toBe(1)
	evidence("hybrid", result)
}, 180_000)
it("explicit KB source and category override conflicting inferred filters", async () => {
	const agentId = randomUUID(),
		text = "file API endpoint graphite"
	const rows = [
		{ id: "chosen", type: "url", category: "research" },
		{ id: "file", type: "file", category: "research" },
		{ id: "api", type: "url", category: "api" },
		{
			id: "foreign",
			type: "url",
			category: "research",
			...identity(randomUUID()),
		},
	]
	for (const { id, type, category, ...row } of rows) {
		const scope = { ...identity(agentId), ...row },
			docId = randomUUID()
		await db
			.collection<Document & { _id: string }>(`${prefix}knowledge_base`)
			.insertOne({
				_id: docId,
				...scope,
				hash: randomUUID(),
				title: id,
				source: { type },
				category,
				updatedAt: now,
			})
		await db.collection(`${prefix}kb_chunks`).insertOne({
			...scope,
			docId,
			path: id,
			text,
			startLine: 1,
			endLine: 1,
			updatedAt: now,
		})
	}
	await indexed("kb_chunks", text)
	const result = await search(agentId, text, "kb", {
		capabilities: searchCapabilities,
		referenceScope: { source: "url", category: "research" },
	})
	expect(result.metadata.plan.constraints?.kb).toMatchObject({
		category: "api",
	})
	expect(result.results.map((hit) => hit.path)).toEqual(["kb:chosen"])
	evidence("kb-precedence", result)
}, 180_000)
