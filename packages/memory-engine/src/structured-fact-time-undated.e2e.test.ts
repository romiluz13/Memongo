/**
 * A user who never sends a date must see the history they saw before valid-time
 * ordering. The expected file was recorded once from the engine at 3f36a8cec3;
 * MEMONGO_FACT_RECORD=1 rewrites it from whatever engine is checked out.
 *
 * Run: bun run --filter @memongo/memory-engine test:e2e
 */
import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { type Db, MongoClient } from "mongodb"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import {
	getStructuredMemoryHistoryByHandle,
	invalidateStructuredMemoryByHandle,
	updateStructuredMemoryByHandle,
	writeStructuredMemory,
} from "./mongodb-structured-memory.js"
import {
	ensureCollections,
	ensureStandardIndexes,
	structuredMemCollection,
} from "./mongodb-schema.js"
import { resolvePreviewMongoTestUri } from "./test-helpers/preview-env.js"
import { seededPick } from "./test-helpers/seeded-pick.js"
import type { MemoryStructuredStableHandle } from "./types.js"

const TEST_URI = resolvePreviewMongoTestUri(
	"mongodb://127.0.0.1:27019/?directConnection=true",
)
const TEST_DB =
	process.env.MEMONGO_TEST_DB ??
	`memongo_factundated_${randomUUID().slice(0, 8)}`
const PREFIX = "factundated_"
const EXPECTED = new URL(
	"./test-helpers/undated-fact-history.json",
	import.meta.url,
)

type Op =
	| "retract"
	| { edit: string }
	| {
			value: string
			context?: string
			confidence?: number
			newEvent: boolean
	  }

let client: MongoClient
let db: Db

beforeAll(async () => {
	vi.stubEnv("MEMONGO_TELEMETRY_ENABLED", "false")
	client = new MongoClient(TEST_URI)
	await client.connect()
	db = client.db(TEST_DB)
	await ensureCollections(db, PREFIX)
	await ensureStandardIndexes(db, PREFIX)
})

afterAll(async () => {
	try {
		await db.dropDatabase()
	} finally {
		vi.unstubAllEnvs()
		await client.close()
	}
})

function handleFor(
	agentId: string,
	revision: number,
): MemoryStructuredStableHandle {
	return {
		family: "structured",
		id: "structured:fact:city",
		agentId,
		scope: "agent",
		scopeRef: `agent:${agentId}`,
		revision,
		state: "active",
		structured: { type: "fact", key: "city" },
	}
}

async function apply(agentId: string, op: Op) {
	const row = await structuredMemCollection(db, PREFIX).findOne({ agentId })
	const shared = { db, prefix: PREFIX, client }
	if (op === "retract") {
		if (!row) return
		await invalidateStructuredMemoryByHandle({
			...shared,
			handle: handleFor(agentId, row.revision),
		})
		return
	}
	if ("edit" in op) {
		if (!row || row.state === "invalidated") return
		await updateStructuredMemoryByHandle({
			...shared,
			handle: handleFor(agentId, row.revision),
			patch: { context: op.edit },
			embeddingMode: "automated",
		})
		return
	}
	const { newEvent, ...fields } = op
	const eventIds = newEvent ? [randomUUID()] : undefined
	await writeStructuredMemory({
		...shared,
		embeddingMode: "automated",
		entry: {
			agentId,
			type: "fact",
			key: "city",
			...fields,
			...(eventIds ? { sourceEventIds: eventIds } : {}),
		},
		...(eventIds ? { eventReceiptIds: eventIds } : {}),
	})
}

/** History oldest first; every time is named by the step it happened in. */
async function run(ops: Op[]): Promise<string> {
	const agentId = `agent-${randomUUID()}`
	const started: number[] = []
	for (const op of ops) {
		await new Promise((resolve) => setTimeout(resolve, 3))
		started.push(Date.now())
		await apply(agentId, op)
	}
	const step = (at: Date | undefined) =>
		at ? started.findLastIndex((time) => time <= at.getTime()) : "open"
	const history = await getStructuredMemoryHistoryByHandle({
		db,
		prefix: PREFIX,
		handle: handleFor(agentId, 1),
		limit: 200,
	})
	return history
		.map((item) => {
			if (item.family !== "structured") return ""
			const { value, context } = item.data
			const { revision, state, validFrom, validTo } = item.handle
			return `${revision} ${value}/${context ?? ""}/${state} ${step(validFrom)}-${step(validTo)}`
		})
		.join("; ")
}

function sequence(pick: (below: number) => number): Op[] {
	const contexts = ["renting", "owns"]
	return Array.from({ length: 2 + pick(6) }, (): Op => {
		const roll = pick(20)
		if (roll < 2) return "retract"
		if (roll < 5) return { edit: contexts[pick(2)] as string }
		const context = pick(3)
		return {
			value: ["Rome", "Rome", "Rome", "Paris", "Lyon"][pick(5)] as string,
			...(context < 2 ? { context: contexts[context] as string } : {}),
			...(pick(5) === 0 ? { confidence: 0.5 } : {}),
			newEvent: pick(3) === 0,
		}
	})
}

it("keeps the old window when only the context changes", async () => {
	const rome = { value: "Rome", newEvent: false }

	expect(await run([{ ...rome, context: "renting" }, { edit: "owns" }])).toBe(
		"1 Rome/renting/active 0-1; 2 Rome/owns/active 0-open",
	)
	expect(
		await run([
			{ ...rome, context: "renting" },
			{ ...rome, context: "owns" },
		]),
	).toBe("1 Rome/renting/active 0-1; 2 Rome/owns/active 0-open")
})

it("gives an undated user the history the base engine gave", async () => {
	const pick = seededPick(20261225)
	const sequences = Array.from({ length: 150 }, () => sequence(pick))
	const actual: string[] = []
	for (const ops of sequences) actual.push(await run(ops))
	if (process.env.MEMONGO_FACT_RECORD) {
		writeFileSync(EXPECTED, `${JSON.stringify(actual, null, "\t")}\n`)
	}
	const base = JSON.parse(readFileSync(EXPECTED, "utf8")) as string[]
	const differing = actual.flatMap((history, index) =>
		history === base[index]
			? []
			: [{ ops: sequences[index], engine: history, base: base[index] }],
	)

	expect({ count: differing.length, first: differing.slice(0, 2) }).toEqual({
		count: 0,
		first: [],
	})
}, 300_000)
