/**
 * One placement rule for a key's timeline, checked against a live MongoDB:
 * named cases first, then random write sequences compared with a plain
 * in-memory model of the rule.
 *
 * Run: bun run --filter @memongo/memory-engine test:e2e
 */
import { randomUUID } from "node:crypto"
import { type Db, MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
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
	process.env.MEMONGO_TEST_DB ?? `memongo_factrule_${randomUUID().slice(0, 8)}`
const PREFIX = "factrule_"

const DATES = [1, 2, 3, 4, 5, 6].map((month) => Date.UTC(2025, month - 1, 1))
const [JAN, FEB, MAR, APR, MAY, JUN] = DATES as [
	number,
	number,
	number,
	number,
	number,
	number,
]
const VALUES = ["Paris", "Rome", "Lyon"] as const
/** An end that has not passed yet. */
const FUTURE = Date.UTC(2031, 0, 1)

type Kind = "direct" | "event" | "extracted"
type Write = {
	value: string
	from?: number
	until?: number
	kind: Kind
	newEvent?: boolean
}
type Op = Write | "retract"

// ---------------------------------------------------------------------------
// The model: written from the rule, not from the engine.
// ---------------------------------------------------------------------------

type Span = { value: string; from: number; to: number }
type Current = Span & {
	source: "stated" | "event" | "extracted" | "none"
	retracted: boolean
}

class Model {
	current: Current | undefined
	past: Span[] = []

	retract(now: number) {
		if (!this.current || this.current.retracted) return
		this.current.to = Math.min(this.current.to, now)
		this.current.retracted = true
	}

	write(write: Write, now: number) {
		const { value, kind } = write
		const source =
			write.from === undefined ? "none" : kind === "direct" ? "stated" : kind
		const from = write.from ?? now
		const to = write.until ?? Number.POSITIVE_INFINITY
		const next: Current = { value, from, to, source, retracted: false }
		const current = this.current
		if (!current) {
			this.current = next
			return
		}
		const live = !current.retracted && current.to > now
		const protectedStart =
			kind !== "direct" ||
			(live && (current.source === "stated" || current.source === "extracted"))
		const endsBefore = live && to <= current.from
		if (
			write.from !== undefined &&
			write.from < current.from &&
			(protectedStart || endsBefore)
		) {
			const otherBetween = this.past.some(
				(span) =>
					span.value !== value &&
					span.to > span.from &&
					span.from > from &&
					span.from < current.from,
			)
			const movesStartBack =
				live && value === current.value && to >= current.from && !otherBetween
			if (!movesStartBack) {
				this.place(value, from, to, current.from)
				return
			}
		}
		if (live && value === current.value && current.to > from) {
			if (from < current.from) {
				current.from = from
				current.source = source
			}
			if (
				current.to !== Number.POSITIVE_INFINITY &&
				write.until !== undefined
			) {
				current.to = Math.max(current.to, write.until)
			}
			this.cut(current.from, current.to)
			return
		}
		this.past.push({
			value: current.value,
			from: current.from,
			to:
				to <= current.from
					? current.to
					: Math.min(current.to, Math.max(current.from, from)),
		})
		this.cut(from, to)
		this.current = next
	}

	/** A value that goes on the timeline before the current one. */
	private place(value: string, from: number, to: number, currentFrom: number) {
		const end = Math.min(
			to,
			currentFrom,
			...this.past
				.filter((span) => span.to > span.from && span.from > from)
				.map((span) => span.from),
		)
		const known = this.past.some(
			(span) => span.value === value && span.from <= from && span.to >= end,
		)
		if (known) return
		for (const span of this.past) {
			if (span.from <= from && span.to > from) span.to = from
		}
		this.past.push({ value, from, to: end })
	}

	/** The current value holds [from, to): nothing recorded may run into it. */
	private cut(from: number, to: number) {
		for (const span of this.past) {
			if (span.from < to && span.to > from) {
				span.to = Math.max(span.from, from)
			}
		}
	}

	valuesAt(at: number): string[] {
		const spans = this.current ? [...this.past, this.current] : this.past
		return [
			...new Set(
				spans
					.filter((span) => span.from <= at && span.to > at)
					.map((span) => span.value),
			),
		].sort()
	}
}

// ---------------------------------------------------------------------------
// The engine, seen through its public reads.
// ---------------------------------------------------------------------------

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
	if (op === "retract") {
		const row = await structuredMemCollection(db, PREFIX).findOne({ agentId })
		if (!row) return
		await invalidateStructuredMemoryByHandle({
			db,
			prefix: PREFIX,
			handle: handleFor(agentId, row.revision),
			client,
		})
		return
	}
	const eventIds = op.newEvent ? [randomUUID()] : undefined
	await writeStructuredMemory({
		db,
		prefix: PREFIX,
		embeddingMode: "automated",
		client,
		entry: {
			agentId,
			type: "fact",
			key: "city",
			value: op.value,
			...(op.from !== undefined ? { validFrom: new Date(op.from) } : {}),
			...(op.until !== undefined ? { validTo: new Date(op.until) } : {}),
			...(op.kind === "direct"
				? {}
				: { provenance: { validTimeSource: op.kind } }),
			...(eventIds ? { sourceEventIds: eventIds } : {}),
		},
		...(eventIds ? { eventReceiptIds: eventIds } : {}),
	})
}

const PROBES = [
	Date.UTC(2024, 0, 1),
	...DATES,
	...DATES.map((date) => date + 15 * 86_400_000),
	Date.UTC(2030, 0, 1),
]

/** Fixed dates by name; anything taken from the clock is just "clock". */
function bound(at: number | undefined): string {
	if (at === undefined || at === Number.POSITIVE_INFINITY) return "open"
	if (at === FUTURE) return "future"
	return DATES.includes(at) ? new Date(at).toISOString().slice(5, 7) : "clock"
}

async function read(agentId: string) {
	const history = await getStructuredMemoryHistoryByHandle({
		db,
		prefix: PREFIX,
		handle: handleFor(agentId, 1),
		limit: 200,
	})
	const spans = history.map((item) => ({
		value: item.family === "structured" ? String(item.data.value) : "",
		from: item.handle.validFrom?.getTime() ?? Number.NEGATIVE_INFINITY,
		to: item.handle.validTo?.getTime() ?? Number.POSITIVE_INFINITY,
	}))
	const row = await structuredMemCollection(db, PREFIX).findOne({ agentId })
	return {
		current: row
			? [
					row.value,
					row.state,
					bound(row.validFrom?.getTime()),
					bound(row.validTo?.getTime()),
				].join(" ")
			: "none",
		asOf: PROBES.map((at) =>
			[
				...new Set(
					spans
						.filter((span) => span.from <= at && span.to > at)
						.map((span) => span.value),
				),
			].sort(),
		),
	}
}

function expected(model: Model) {
	const current = model.current
	return {
		current: current
			? [
					current.value,
					current.retracted ? "invalidated" : "active",
					bound(current.from),
					bound(current.to),
				].join(" ")
			: "none",
		asOf: PROBES.map((at) => model.valuesAt(at)),
	}
}

// ---------------------------------------------------------------------------
// Named cases
// ---------------------------------------------------------------------------

const direct = (value: string, from?: number, extra: Partial<Write> = {}) =>
	({
		value,
		kind: "direct",
		...(from !== undefined ? { from } : {}),
		...extra,
	}) satisfies Write
const event = (value: string, from: number, extra: Partial<Write> = {}) =>
	({
		value,
		from,
		kind: "event",
		newEvent: true,
		...extra,
	}) satisfies Write

async function run(ops: Op[]) {
	const agentId = `agent-${randomUUID()}`
	for (const op of ops) await apply(agentId, op)
	return read(agentId)
}

const on = (result: Awaited<ReturnType<typeof read>>, at: number) =>
	result.asOf[PROBES.indexOf(at)]

describe("structured fact placement rule (live MongoDB)", () => {
	it("keeps a value recorded between two mentions of the same one", async () => {
		const result = await run([
			direct("Lyon", MAR),
			direct("Rome", JUN),
			direct("Rome", FEB, { newEvent: true }),
		])

		expect([on(result, FEB), on(result, APR), on(result, JUN)]).toEqual([
			["Rome"],
			["Lyon"],
			["Rome"],
		])
		expect(result.current).toBe("Rome active 06 open")
	})

	it.each([true, false])(
		"never ends the current value with a bounded mention of it (new event: %s)",
		async (newEvent) => {
			const result = await run([
				direct("Lyon", MAR),
				direct("Rome", JUN),
				direct("Rome", FEB, { until: MAR, newEvent }),
			])

			expect([on(result, FEB), on(result, APR), on(result, JUN)]).toEqual([
				["Rome"],
				["Lyon"],
				["Rome"],
			])
			expect(result.current).toBe("Rome active 06 open")
		},
	)

	it("makes a direct statement after a retraction current", async () => {
		const result = await run([
			direct("Rome", JUN),
			"retract",
			direct("Paris", JAN),
		])

		expect(result.current).toBe("Paris active 01 open")
		expect(on(result, JUN)).toEqual(["Paris"])
	})

	it("keeps an older event value in history after a retraction", async () => {
		const result = await run([
			direct("Rome", JUN),
			"retract",
			event("Paris", JAN),
		])

		expect(result.current).toBe("Rome invalidated 06 clock")
		expect(on(result, MAR)).toEqual(["Paris"])
	})

	it("lets a direct dated statement beat a value only seen in an event", async () => {
		const result = await run([event("Rome", JUN), direct("Lyon", MAR)])

		expect(result.current).toBe("Lyon active 03 open")
	})

	it("makes a direct statement current after a value's end has passed", async () => {
		const result = await run([
			direct("Rome", MAR, { until: MAY }),
			direct("Lyon", JAN),
		])

		expect(result.current).toBe("Lyon active 01 open")
	})

	it("keeps an older event value in history after a value's end has passed", async () => {
		const result = await run([
			direct("Rome", MAR, { until: MAY }),
			event("Paris", JAN),
		])

		expect(result.current).toBe("Rome active 03 05")
		expect(on(result, FEB)).toEqual(["Paris"])
	})

	it("records a stated start for a value nobody had dated", async () => {
		const result = await run([direct("Paris"), direct("Paris", JAN)])

		expect(result.current).toBe("Paris active 01 open")
	})
})

describe("structured fact lifecycle edits (live MongoDB)", () => {
	async function edit(
		start: number,
		patch: Parameters<typeof updateStructuredMemoryByHandle>[0]["patch"],
		until?: number,
	) {
		const agentId = `agent-${randomUUID()}`
		await apply(
			agentId,
			direct("Paris", start, until === undefined ? {} : { until }),
		)
		await updateStructuredMemoryByHandle({
			db,
			prefix: PREFIX,
			handle: handleFor(agentId, 1),
			patch,
			embeddingMode: "automated",
			client,
		})
		return structuredMemCollection(db, PREFIX).findOne({ agentId })
	}

	it("ends a fact where the edit says, keeping its start", async () => {
		const row = await edit(JAN, { validTo: new Date(JUN) })

		expect([row?.validFrom, row?.validTo]).toEqual([
			new Date(JAN),
			new Date(JUN),
		])
	})

	it("does not reopen an ended fact on an edit that does not date it", async () => {
		const row = await edit(MAR, { tags: ["moved"] }, MAY)

		expect([row?.validFrom, row?.validTo]).toEqual([
			new Date(MAR),
			new Date(MAY),
		])
	})

	it("keeps a future start through an edit that does not date it", async () => {
		const nextYear = Date.UTC(2027, 0, 1)
		const row = await edit(nextYear, { tags: ["planned"] })

		expect(row?.validFrom).toEqual(new Date(nextYear))
	})
})

// ---------------------------------------------------------------------------
// Random sequences against the model
// ---------------------------------------------------------------------------

function sequence(pick: (below: number) => number): Op[] {
	return Array.from({ length: 2 + pick(6) }, (): Op => {
		const roll = pick(20)
		if (roll < 3) return "retract"
		const value = VALUES[pick(VALUES.length)] as string
		if (roll < 7) return direct(value, undefined, { newEvent: pick(2) === 0 })
		const kind: Kind = roll < 14 ? "direct" : roll < 18 ? "event" : "extracted"
		const at = pick(DATES.length)
		const ends = [...DATES.slice(at + 1), FUTURE]
		return {
			value,
			kind,
			from: DATES[at] as number,
			...(pick(3) === 0 ? { until: ends[pick(ends.length)] as number } : {}),
			newEvent: kind !== "direct" || pick(2) === 0,
		}
	})
}

function describeOp(op: Op): string {
	if (op === "retract") return op
	return `${op.kind} ${op.value} ${op.from === undefined ? "undated" : bound(op.from)}${
		op.until === undefined ? "" : `..${bound(op.until)}`
	}${op.newEvent ? " +event" : ""}`
}

it("matches the model on random write sequences", async () => {
	const seed = Number(process.env.MEMONGO_FACT_SEED ?? 20261225)
	const count = Number(process.env.MEMONGO_FACT_SEQUENCES ?? 400)
	const pick = seededPick(seed)
	const failures: string[][] = []
	for (let n = 0; n < count; n++) {
		const ops = sequence(pick)
		const agentId = `agent-${n}-${randomUUID()}`
		const model = new Model()
		for (let step = 0; step < ops.length; step++) {
			const op = ops[step] as Op
			await new Promise((resolve) => setTimeout(resolve, 2))
			const now = Date.now()
			if (op === "retract") model.retract(now)
			else model.write(op, now)
			await apply(agentId, op)
			const actual = await read(agentId)
			const wanted = expected(model)
			// The second check does not lean on the model: a date has one value.
			if (
				JSON.stringify(actual) !== JSON.stringify(wanted) ||
				actual.asOf.some((values) => values.length > 1)
			) {
				failures.push([
					...ops.slice(0, step + 1).map(describeOp),
					`engine: ${actual.current} ${JSON.stringify(actual.asOf)}`,
					`model:  ${wanted.current} ${JSON.stringify(wanted.asOf)}`,
				])
				break
			}
		}
	}
	const shortest = failures.toSorted((a, b) => a.length - b.length)
	expect({ failed: failures.length, shortest: shortest.slice(0, 3) }).toEqual({
		failed: 0,
		shortest: [],
	})
}, 600_000)
