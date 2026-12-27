// Finds stored rows that a healthy search index does not hold, and rewrites
// them so MongoDB indexes them again. An index can report READY and still lack
// rows: mongot skipped them, lost them in a resync, or never embedded them.
//
// This file decides; mongodb-search-index-repair-store.ts reads and writes.
import { setTimeout as delay } from "node:timers/promises"
import { createSubsystemLogger } from "@memongo/lib"
import type { IndexHealthVerdict } from "./mongodb-index-health.js"
import type { RequiredSearchIndex } from "./mongodb-required-index-manifest.js"
import {
	type RepairSpec,
	REPAIR_SPECS,
	type RepairRow,
	type SearchIndexRepairStore,
	type SearchIndexRepairReason,
	type SearchIndexRepairReport,
	type RepairTry,
	type SearchIndexRepairRun,
	type RepairClock,
	SearchIndexRepairClaimLostError,
} from "./mongodb-search-index-repair-types.js"
import { isErasureGateConflictError } from "./mongodb-write-fence.js"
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
/** An index is stuck after this many rewrites in a row came to nothing. Fewer
 * may be nothing but rows that can never be indexed. */
const STUCK_ROWS = 20
const STUCK_BATCHES = 3
/** Keeps the agent's state row small. */
const MAX_TRIES_KEPT = 1_000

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

export async function repairSearchIndexes(
	params: RunParams,
): Promise<SearchIndexRepairRun> {
	const all: CollectionRepair[] = []
	const tries = () => all.flatMap((work) => [...work.tries.values()])
	for (const spec of REPAIR_SPECS) {
		const collection = `${params.prefix}${spec.collection}`
		const entries = params.manifest.filter(
			(entry) => entry.collectionName === collection,
		)
		if (entries.length > 0)
			all.push(new CollectionRepair(params, spec, entries, tries))
	}
	for (const work of all) {
		try {
			await work.run()
		} catch (err) {
			if (
				params.signal?.aborted ||
				err instanceof SearchIndexRepairClaimLostError ||
				isErasureGateConflictError(err)
			)
				throw err
			log.warn(`search index check of ${work.spec.collection} failed`, {
				...settledFailureMeta(err),
			})
			work.fail("failed")
		}
	}
	const indexes = all.flatMap((work) => [...work.reports.values()])
	return {
		complete: indexes.every((report) => report.reason === undefined),
		indexes,
		tries: tries(),
		stuck: all.flatMap((work) => work.stuck),
	}
}

type Missing = { row: RepairRow; from: Set<string> }

class CollectionRepair {
	readonly reports: Map<string, SearchIndexRepairReport>
	readonly tries: Map<string, RepairTry>
	stuck: string[] = []
	private readonly clock: RepairClock
	private usable: RequiredSearchIndex[] = []
	/** Missing rows that are not due for another try. */
	private readonly passedOver: Missing[] = []
	/** Indexes that lack more rows than one run repairs. */
	private readonly limited = new Set<string>()
	/** Rewrites in a row, per index, that came to nothing. */
	private readonly misses = new Map<string, { rows: number; batches: number }>()

	constructor(
		private readonly params: RunParams,
		readonly spec: RepairSpec,
		private readonly entries: readonly RequiredSearchIndex[],
		private readonly triesOfRun: () => RepairTry[],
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
		// An index dropped since the first look answers "nothing", not an error.
		if (settled.size > 0 || this.passedOver.length > 0)
			this.usable = await this.healthyOf(this.usable)
		for (const missing of [...settled.values(), ...this.passedOver])
			this.reportMissing(missing)
		if (!this.usable.some((entry) => this.report(entry.name).reason))
			await this.repair(settled)
		for (const name of this.limited) this.report(name).reason ??= "row-limit"
	}

	private report(name: string): SearchIndexRepairReport {
		const report = this.reports.get(name)
		if (!report) throw new Error(`no report for index ${name}`)
		return report
	}

	private reportMissing({ from }: Missing): void {
		for (const { name } of this.usable) {
			if (!from.has(name)) continue
			this.report(name).missing += 1
			this.report(name).unresolved += 1
		}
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
		if (known?.changedAt !== row.changedAt) return false
		const wait = known.nextAt - this.clock.now()
		// Longer than any wait: written while a clock was wrong.
		return wait > 0 && wait <= Math.max(...TRY_AGAIN_MS)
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
					this.passedOver.push(missing)
					continue
				}
				seen += 1
				found.set(key, missing)
				if (found.size <= MAX_ROWS_PER_COLLECTION) {
					sample.push(key)
					continue
				}
				// Keep an even sample, so the wait below sees all parts of the gap.
				const at = Math.floor(Math.random() * seen)
				const dropped = at < sample.length ? sample[at] : key
				for (const name of found.get(dropped)?.from ?? [])
					this.limited.add(name)
				found.delete(dropped)
				if (at < sample.length) sample[at] = key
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
			const wanted = new Map(
				batch.filter(([, { from }]) =>
					this.usable.some((entry) => from.has(entry.name)),
				),
			)
			if (this.usable.length === 0) return
			if (wanted.size === 0) continue
			const rows = [...wanted.values()].map(({ row }) => row)
			this.rememberTries(rows)
			await this.params.store.rewrite(
				this.spec,
				rows.map((row) => row.id),
				this.triesOfRun(),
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
			this.dropNotCatching(wanted, left)
		}
	}

	private rememberTries(rows: readonly RepairRow[]): void {
		for (const row of rows) {
			const id = String(row.id)
			const known = this.tries.get(id)
			if (!known && this.tries.size >= MAX_TRIES_KEPT) continue
			const tries = known?.changedAt === row.changedAt ? known.tries + 1 : 1
			const wait = TRY_AGAIN_MS[Math.min(tries, TRY_AGAIN_MS.length) - 1]
			this.tries.set(id, {
				collection: this.spec.collection,
				id,
				tries,
				changedAt: row.changedAt,
				nextAt: this.clock.now() + wait,
			})
		}
	}

	/** The run goes on for the indexes that did take rows in. */
	private dropNotCatching(
		batch: ReadonlyMap<string, Missing>,
		left: ReadonlyMap<string, Missing>,
	): void {
		this.usable = this.usable.filter(({ name }) => {
			const wanted = [...batch].filter(([, { from }]) => from.has(name))
			if (wanted.length === 0) return true
			if (wanted.some(([key]) => !left.get(key)?.from.has(name))) {
				this.misses.delete(name)
				return true
			}
			const before = this.misses.get(name) ?? { rows: 0, batches: 0 }
			const rows = before.rows + wanted.length
			const batches = before.batches + 1
			this.misses.set(name, { rows, batches })
			if (rows < STUCK_ROWS && batches < STUCK_BATCHES) return true
			this.report(name).reason = "not-catching"
			if (rows >= STUCK_ROWS) this.stuck.push(name)
			return false
		})
	}

	private async count(
		batch: ReadonlyMap<string, Missing>,
		left: ReadonlyMap<string, Missing>,
	): Promise<void> {
		const now = await this.params.store.reread(
			this.spec,
			[...batch.values()].map(({ row }) => row.id),
		)
		const current = new Map(now.map((row) => [String(row.id), row]))
		for (const [key, { row, from }] of batch) {
			// A row edited meanwhile is new to the index: neither lost nor repaired.
			const same =
				current.get(key)?.hasText === true &&
				current.get(key)?.changedAt === row.changedAt
			let open = from.size
			for (const { name } of this.usable) {
				if (!from.has(name) || left.get(key)?.from.has(name)) continue
				open -= 1
				this.report(name).unresolved -= 1
				if (same) this.report(name).repaired += 1
			}
			if (open === 0) this.tries.delete(key)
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
