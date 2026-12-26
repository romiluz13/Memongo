// Finds stored rows that a healthy search index does not hold, and rewrites
// them so MongoDB indexes them again. An index can report READY and still lack
// rows: mongot skipped them, lost them in a resync, or never embedded them.
//
// This file decides; mongodb-search-index-repair-store.ts reads and writes.
import { setTimeout as delay } from "node:timers/promises"
import { createSubsystemLogger } from "@memongo/lib"
import type {
	IndexHealthCause,
	IndexHealthVerdict,
} from "./mongodb-index-health.js"
import type { RequiredSearchIndex } from "./mongodb-required-index-manifest.js"
import { settledFailureMeta } from "./query-diagnostics.js"

const log = createSubsystemLogger("memory:mongodb:index-repair")

const MINUTE = 60_000
/** A younger row may simply not be indexed yet. */
const MIN_AGE_MS = 10 * MINUTE
const READ_SIZE = 1_000
/** Missing rows must have stopped arriving by themselves for this long. */
const QUIET_MS = MINUTE
const QUIET_POLL_MS = 15_000
const CATCH_UP_MS = 10 * MINUTE
const BATCH_ROWS = 200
const BATCH_BYTES = 4_000_000
const BATCH_WAIT_MS = 2 * MINUTE
const BATCH_POLL_MS = 5_000
const MAX_ROWS_PER_COLLECTION = 5_000
/** Wait before the 2nd, 3rd and every later rewrite of a row that stays out. */
const TRY_AGAIN_MS = [30 * MINUTE, 6 * 60 * MINUTE, 24 * 60 * MINUTE]
/** A smaller batch may be nothing but rows that can never be indexed. */
const STUCK_BATCH_ROWS = 20
/** Keeps the agent's state row small. */
const MAX_TRIES_KEPT = 1_000

export type RepairSpec = {
	collection:
		| "events"
		| "chunks"
		| "structured_mem"
		| "procedures"
		| "kb_chunks"
	/** The embedded text field. */
	text: string
	/** A field both indexes can filter on, used to look up a page of rows. */
	group: "scopeRef" | "path" | "docId"
}

export const REPAIR_SPECS: readonly RepairSpec[] = [
	{ collection: "events", text: "body", group: "scopeRef" },
	{ collection: "chunks", text: "text", group: "path" },
	{ collection: "structured_mem", text: "value", group: "scopeRef" },
	{ collection: "procedures", text: "searchText", group: "scopeRef" },
	{ collection: "kb_chunks", text: "text", group: "docId" },
]

export type RepairRow = {
	id: unknown
	group: string
	/** Events only: narrows the lookup inside a long conversation. */
	timestamp?: Date
	/** The latest of the insert and update times, in ms. */
	changedAt: number
	/** The text field is a non-empty string. */
	hasText: boolean
	bytes: number
}

export interface SearchIndexRepairStore {
	/** The agent's rows, at most 1,000 at a time. */
	pages(spec: RepairSpec): AsyncIterable<RepairRow[]>
	/** The ids the index holds among these rows (others may be included). */
	indexedIds(
		spec: RepairSpec,
		index: RequiredSearchIndex,
		rows: readonly RepairRow[],
	): Promise<Set<string>>
	/** The rows that still exist, as they are now. */
	reread(spec: RepairSpec, ids: unknown[]): Promise<RepairRow[]>
	/** Makes MongoDB index these rows again without changing their content. */
	rewrite(spec: RepairSpec, ids: unknown[]): Promise<void>
	/** Called often; throws when another process took this agent's repair over. */
	keepClaim(): Promise<void>
}

export type SearchIndexRepairReason =
	| IndexHealthCause
	/** Missing rows were still arriving by themselves. */
	| "catching-up"
	/** A whole batch was rewritten and none of it reached the index. */
	| "not-catching"
	| "row-limit"
	| "failed"

export type SearchIndexRepairReport = {
	index: string
	collection: string
	/** Rows that should be in the index. */
	checked: number
	missing: number
	repaired: number
	unresolved: number
	/** Why this index was not checked, or its repair not finished. */
	reason?: SearchIndexRepairReason
}

/** A row that was rewritten and did not reach the index. */
export type RepairTry = {
	collection: string
	id: string
	tries: number
	changedAt: number
	/** Not rewritten again before this time, unless the row changes. */
	nextAt: number
}

export type SearchIndexRepairRun = {
	/** False: an index was not checked or not finished, so try again soon. */
	complete: boolean
	indexes: SearchIndexRepairReport[]
	tries: RepairTry[]
	/** Indexes that took in nothing of a large batch: likely stuck for everyone. */
	stuck: string[]
}

export type RepairClock = {
	now(): number
	sleep(ms: number, signal?: AbortSignal): Promise<void>
}

const systemClock: RepairClock = {
	now: () => Date.now(),
	sleep: async (ms, signal) => {
		await delay(ms, undefined, { ref: false, ...(signal ? { signal } : {}) })
	},
}

type RunParams = {
	store: SearchIndexRepairStore
	manifest: readonly RequiredSearchIndex[]
	prefix: string
	/** Reads the index metadata anew on every call. */
	health: (
		entries: readonly RequiredSearchIndex[],
	) => Promise<IndexHealthVerdict[]>
	tries?: readonly RepairTry[]
	/** An index that recently took in nothing: not checked again yet. */
	stuck?: (index: string) => boolean
	signal?: AbortSignal
	clock?: RepairClock
}

/** Errors that end the whole run instead of one collection. */
export class SearchIndexRepairClaimLostError extends Error {
	constructor() {
		super("another process took over the search index repair")
		this.name = "SearchIndexRepairClaimLostError"
	}
}

export async function repairSearchIndexes(
	params: RunParams,
): Promise<SearchIndexRepairRun> {
	const reports: SearchIndexRepairReport[] = []
	const tries: RepairTry[] = []
	const stuck: string[] = []
	for (const spec of REPAIR_SPECS) {
		const collection = `${params.prefix}${spec.collection}`
		const entries = params.manifest.filter(
			(entry) => entry.collectionName === collection,
		)
		if (entries.length === 0) continue
		const work = new CollectionRepair(params, spec, entries)
		try {
			await work.run()
		} catch (err) {
			if (params.signal?.aborted || endsRun(err)) throw err
			log.warn(`search index check of ${collection} failed`, {
				...settledFailureMeta(err),
			})
			work.fail("failed")
		}
		reports.push(...work.reports.values())
		tries.push(...work.tries.values())
		stuck.push(...work.stuck)
	}
	return {
		complete: reports.every((report) => report.reason === undefined),
		indexes: reports,
		tries,
		stuck,
	}
}

function endsRun(err: unknown): boolean {
	return (
		err instanceof Error &&
		(err.name === "SearchIndexRepairClaimLostError" ||
			err.name === "ErasureGateConflictError")
	)
}

type Missing = { row: RepairRow; from: Set<string> }

class CollectionRepair {
	readonly reports: Map<string, SearchIndexRepairReport>
	readonly tries: Map<string, RepairTry>
	stuck: string[] = []
	private readonly clock: RepairClock
	private usable: RequiredSearchIndex[] = []
	/** More rows were missing than one run repairs. */
	private limited = false

	constructor(
		private readonly params: RunParams,
		private readonly spec: RepairSpec,
		private readonly entries: readonly RequiredSearchIndex[],
	) {
		this.clock = params.clock ?? systemClock
		this.reports = new Map(
			entries.map((entry) => [
				entry.name,
				{
					index: entry.name,
					collection: entry.collectionName,
					checked: 0,
					missing: 0,
					repaired: 0,
					unresolved: 0,
				},
			]),
		)
		this.tries = new Map(
			(params.tries ?? [])
				.filter((row) => row.collection === spec.collection)
				.map((row) => [row.id, row]),
		)
	}

	fail(reason: SearchIndexRepairReason): void {
		for (const entry of this.usable) this.report(entry.name).reason ??= reason
	}

	async run(): Promise<void> {
		const unstuck = this.entries.filter((entry) => {
			if (!this.params.stuck?.(entry.name)) return true
			this.report(entry.name).reason = "not-catching"
			return false
		})
		this.usable = await this.healthyOf(unstuck)
		if (this.usable.length === 0) return
		const found = await this.scan()
		const settled = await this.settle(found)
		for (const { from } of settled.values()) {
			for (const name of from) {
				this.report(name).missing += 1
				this.report(name).unresolved += 1
			}
		}
		if (!this.usable.some((entry) => this.report(entry.name).reason))
			await this.repair(settled)
		if (this.limited) this.fail("row-limit")
	}

	private report(name: string): SearchIndexRepairReport {
		const report = this.reports.get(name)
		if (!report) throw new Error(`no report for index ${name}`)
		return report
	}

	private async healthyOf(
		entries: readonly RequiredSearchIndex[],
	): Promise<RequiredSearchIndex[]> {
		const verdicts = await this.params.health(entries)
		return entries.filter((entry, position) => {
			const verdict = verdicts[position]
			if (verdict.healthy) return true
			this.report(entry.name).reason = verdict.cause
			return false
		})
	}

	private async pause(ms: number): Promise<void> {
		await this.clock.sleep(ms, this.params.signal)
		await this.step()
	}

	private async step(): Promise<void> {
		this.params.signal?.throwIfAborted()
		await this.params.store.keepClaim()
	}

	private isExpected(row: RepairRow): boolean {
		return row.hasText && this.clock.now() - row.changedAt >= MIN_AGE_MS
	}

	private triedLately(row: RepairRow): boolean {
		const known = this.tries.get(String(row.id))
		return (
			known !== undefined &&
			known.changedAt === row.changedAt &&
			this.clock.now() < known.nextAt
		)
	}

	private readonly lookUp = (
		rows: readonly RepairRow[],
	): Promise<Set<string>[]> =>
		Promise.all(
			this.usable.map((entry) =>
				this.params.store.indexedIds(this.spec, entry, rows),
			),
		)

	/** An agent's facts are mostly one group: look it up once, not per page. */
	private lookUpOncePerGroup(): typeof this.lookUp {
		let last: { group: string; held: Set<string>[] } | undefined
		return async (rows) => {
			const { group } = rows[0]
			if (rows.some((row) => row.timestamp || row.group !== group))
				return this.lookUp(rows)
			if (last?.group !== group) last = { group, held: await this.lookUp(rows) }
			return last.held
		}
	}

	/** Which of these rows the usable indexes lack. */
	private async missingOf(
		rows: readonly RepairRow[],
		lookUp = this.lookUp,
	): Promise<Map<string, Missing>> {
		const missing = new Map<string, Missing>()
		if (rows.length === 0) return missing
		const held = await lookUp(rows)
		for (const row of rows) {
			const key = String(row.id)
			const from = this.usable.filter((_, i) => !held[i].has(key))
			if (from.length > 0)
				missing.set(key, { row, from: new Set(from.map((e) => e.name)) })
		}
		return missing
	}

	private async scan(): Promise<Map<string, Missing>> {
		const found = new Map<string, Missing>()
		const seenTries = new Set<string>()
		const lookUp = this.lookUpOncePerGroup()
		const sample: string[] = []
		let seen = 0
		for await (const page of this.params.store.pages(this.spec)) {
			await this.step()
			const rows = page.filter((row) => this.isExpected(row))
			for (const entry of this.usable)
				this.report(entry.name).checked += rows.length
			for (const [key, missing] of await this.missingOf(rows, lookUp)) {
				if (this.tries.has(key)) seenTries.add(key)
				if (this.triedLately(missing.row)) {
					for (const name of missing.from) {
						this.report(name).missing += 1
						this.report(name).unresolved += 1
					}
					continue
				}
				seen += 1
				found.set(key, missing)
				if (found.size <= MAX_ROWS_PER_COLLECTION) {
					sample.push(key)
					continue
				}
				// Keep an even sample, so the wait below sees all parts of the gap.
				this.limited = true
				const drop = Math.floor(Math.random() * seen)
				found.delete(drop < sample.length ? sample[drop] : key)
				if (drop < sample.length) sample[drop] = key
			}
		}
		if (this.usable.length === this.entries.length)
			for (const key of this.tries.keys())
				if (!seenTries.has(key)) this.tries.delete(key)
		return found
	}

	private async stillMissing(
		rows: ReadonlyMap<string, Missing>,
	): Promise<Map<string, Missing>> {
		const ids = [...rows.values()].map(({ row }) => row.id)
		const left = new Map<string, Missing>()
		for (let at = 0; at < ids.length; at += READ_SIZE) {
			const now = await this.params.store.reread(
				this.spec,
				ids.slice(at, at + READ_SIZE),
			)
			const missing = await this.missingOf(
				now.filter((row) => this.isExpected(row)),
			)
			for (const [key, value] of missing) left.set(key, value)
		}
		return left
	}

	/** Waits, touching nothing, until no missing row arrives by itself. */
	private async settle(
		found: Map<string, Missing>,
	): Promise<Map<string, Missing>> {
		let missing = found
		const started = this.clock.now()
		let quietSince = started
		while (missing.size > 0 && this.clock.now() - quietSince < QUIET_MS) {
			if (this.clock.now() - started >= CATCH_UP_MS) {
				this.fail("catching-up")
				break
			}
			await this.pause(QUIET_POLL_MS)
			const left = await this.stillMissing(missing)
			if (left.size < missing.size) quietSince = this.clock.now()
			missing = left
		}
		return missing
	}

	private async repair(missing: Map<string, Missing>): Promise<void> {
		for (const batch of batches(shuffled([...missing.entries()]))) {
			await this.step()
			// An index dropped since the last look answers "nothing", not an error.
			this.usable = await this.healthyOf(this.usable)
			const wanted = new Map(
				batch.filter(([, { from }]) =>
					this.usable.some((entry) => from.has(entry.name)),
				),
			)
			if (this.usable.length === 0) return
			if (wanted.size === 0) continue
			await this.params.store.rewrite(
				this.spec,
				[...wanted.values()].map(({ row }) => row.id),
			)
			const deadline = this.clock.now() + BATCH_WAIT_MS
			let left = wanted
			while (left.size > 0 && this.clock.now() < deadline) {
				await this.pause(BATCH_POLL_MS)
				left = await this.stillMissing(left)
			}
			// An index lost during the wait cannot vouch for its rows.
			this.usable = await this.healthyOf(this.usable)
			await this.count(wanted, left)
			if (left.size === wanted.size) {
				this.fail("not-catching")
				if (wanted.size >= STUCK_BATCH_ROWS)
					this.stuck = [
						...new Set([...left.values()].flatMap((m) => [...m.from])),
					]
				return
			}
		}
	}

	private async count(
		batch: ReadonlyMap<string, Missing>,
		left: ReadonlyMap<string, Missing>,
	): Promise<void> {
		const stored = new Set(
			(
				await this.params.store.reread(
					this.spec,
					[...batch.values()].map(({ row }) => row.id),
				)
			).map((row) => String(row.id)),
		)
		for (const [key, { row, from }] of batch) {
			for (const { name } of this.usable) {
				if (!from.has(name) || left.get(key)?.from.has(name)) continue
				this.report(name).unresolved -= 1
				if (stored.has(key)) this.report(name).repaired += 1
			}
			if (!left.has(key)) this.tries.delete(key)
			else if (this.tries.has(key) || this.tries.size < MAX_TRIES_KEPT) {
				const known = this.tries.get(key)
				const tries = known?.changedAt === row.changedAt ? known.tries + 1 : 1
				const wait = TRY_AGAIN_MS[Math.min(tries, TRY_AGAIN_MS.length) - 1]
				this.tries.set(key, {
					collection: this.spec.collection,
					id: key,
					tries,
					changedAt: row.changedAt,
					nextAt: this.clock.now() + wait,
				})
			}
		}
	}
}

/** Random order, so rows that can never be indexed do not block the others. */
function shuffled<T>(items: T[]): T[] {
	for (let i = items.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1))
		;[items[i], items[j]] = [items[j], items[i]]
	}
	return items
}

function* batches(
	rows: Array<[string, Missing]>,
): Generator<Array<[string, Missing]>> {
	let batch: Array<[string, Missing]> = []
	let bytes = 0
	for (const row of rows) {
		const size = row[1].row.bytes
		if (
			batch.length === BATCH_ROWS ||
			(batch.length > 0 && bytes + size > BATCH_BYTES)
		) {
			yield batch
			batch = []
			bytes = 0
		}
		batch.push(row)
		bytes += size
	}
	if (batch.length > 0) yield batch
}
