// When the search index repair of one agent runs, and what it remembers.
import { randomUUID } from "node:crypto"
import type { ClientSession, Collection, Db, Filter } from "mongodb"
import { createSubsystemLogger } from "@memongo/lib"
import {
	type DeploymentFacts,
	RequestIndexHealth,
} from "./mongodb-index-health.js"
import type { RequiredSearchIndex } from "./mongodb-required-index-manifest.js"
import { metaCollection } from "./mongodb-schema.js"
import { repairSearchIndexes } from "./mongodb-search-index-repair.js"
import {
	type RepairClock,
	type RepairTry,
	SearchIndexRepairClaimLostError,
	type SearchIndexRepairReport,
} from "./mongodb-search-index-repair-types.js"
import { createSearchIndexRepairStore } from "./mongodb-search-index-repair-store.js"
import {
	type AdmissionToken,
	isErasureGateConflictError,
	withFencedWrite,
} from "./mongodb-write-fence.js"
import { settledFailureMeta } from "./query-diagnostics.js"

const log = createSubsystemLogger("memory:mongodb:index-repair")

const DEFAULT_INTERVAL_MS = 6 * 60 * 60_000
const RETRY_MS = 30 * 60_000
const LEASE_MS = 15 * 60_000
const RENEW_MS = 60_000

/** Milliseconds between two checks; 0 turns them off. */
export function resolveSearchIndexRepairMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.MEMONGO_SEARCH_INDEX_REPAIR_MS?.trim()
	const parsed = raw ? Number(raw) : Number.NaN
	return Number.isFinite(parsed)
		? Math.max(0, Math.floor(parsed))
		: DEFAULT_INTERVAL_MS
}

export const searchIndexRepairStateId = (agentId: string): string =>
	`search_index_repair:${agentId}`

type RepairState = {
	_id: string
	agentId: string
	owner?: string
	leaseUntil?: Date
	nextRunAt?: Date
	finishedAt?: Date
	complete?: boolean
	indexes?: SearchIndexRepairReport[]
	tries?: RepairTry[]
	/** Unfinished runs in a row without a repaired row. */
	idleRuns?: number
}

/**
 * True while a stored time is ahead. One further ahead than it can be was
 * written with a wrong clock or another interval, and does not count; a lease
 * more is allowed for clocks that differ a little.
 */
const isAhead = (time: Date | undefined, longestMs: number): time is Date => {
	const wait = (time?.getTime() ?? 0) - Date.now()
	return wait > 0 && wait <= longestMs + LEASE_MS
}

/** After a finished run: the interval, or sooner for a row to try again. */
export function nextSearchIndexRepairAt(params: {
	tries: ReadonlyArray<Pick<RepairTry, "nextAt">>
	intervalMs: number
	now: number
}): number {
	const soonest = Math.min(...params.tries.map((row) => row.nextAt))
	return Math.min(
		params.now + params.intervalMs,
		Math.max(params.now + RETRY_MS, soonest),
	)
}

export type SearchIndexRepairStatus = {
	finishedAt: Date
	nextRunAt: Date
	complete: boolean
	indexes: SearchIndexRepairReport[]
}

const states = (db: Db, prefix: string) =>
	metaCollection(db, prefix) as unknown as Collection<RepairState>

/** The last finished check of this agent, or null before the first one. */
export async function getSearchIndexRepairStatus(
	db: Db,
	prefix: string,
	agentId: string,
): Promise<SearchIndexRepairStatus | null> {
	const state = await states(db, prefix).findOne({
		_id: searchIndexRepairStateId(agentId),
	})
	if (!state?.finishedAt || !state.nextRunAt) return null
	return {
		finishedAt: state.finishedAt,
		nextRunAt: state.nextRunAt,
		complete: state.complete ?? false,
		indexes: state.indexes ?? [],
	}
}

export type SearchIndexRepairHost = {
	db: Db
	prefix: string
	agentId: string
	requiredManifest: readonly RequiredSearchIndex[]
	deploymentFacts: DeploymentFacts
}

/**
 * Indexes that took in nothing after a rewrite. All agents share them, so the
 * others in this process do not each wait minutes to learn the same.
 */
const stuckUntil = new Map<string, number>()
const stuckKey = (host: SearchIndexRepairHost, index: string): string =>
	`${host.db.databaseName}\0${index}`

/**
 * Claims the agent's repair if it is due, runs it and stores the result.
 * Returns when the next run is due, whoever does it.
 */
export async function runSearchIndexRepairIfDue(params: {
	host: SearchIndexRepairHost
	admission: AdmissionToken
	intervalMs: number
	signal?: AbortSignal
	clock?: RepairClock
}): Promise<Date> {
	const { host, admission, signal } = params
	const { db, prefix, agentId } = host
	const owner = randomUUID()
	const _id = searchIndexRepairStateId(agentId)
	const now = () => new Date()
	const lease = () => new Date(Date.now() + LEASE_MS)

	const claim = await withFencedWrite({
		db,
		prefix,
		token: admission,
		fn: async (session) => {
			const known = await states(db, prefix).findOne({ _id }, { session })
			if (isAhead(known?.leaseUntil, LEASE_MS))
				return { busyUntil: known.leaseUntil }
			if (isAhead(known?.nextRunAt, params.intervalMs))
				return { busyUntil: known.nextRunAt }
			await states(db, prefix).updateOne(
				{ _id },
				{ $set: { agentId, owner, leaseUntil: lease() } },
				{ session, upsert: true },
			)
			return { tries: known?.tries ?? [], idleRuns: known?.idleRuns ?? 0 }
		},
	})
	if (claim.busyUntil) return claim.busyUntil

	let renewedAt = Date.now()
	const renew = async (rewrite?: {
		session: ClientSession
		tries: readonly RepairTry[]
	}) => {
		const mine: Filter<RepairState> = { _id, owner }
		const renewed = await states(db, prefix).updateOne(
			mine,
			{
				$set: {
					leaseUntil: lease(),
					...(rewrite ? { tries: [...rewrite.tries] } : {}),
				},
			},
			rewrite ? { session: rewrite.session } : {},
		)
		if (renewed.matchedCount === 0) throw new SearchIndexRepairClaimLostError()
		renewedAt = Date.now()
	}
	const finish = async (state: Partial<RepairState> & { nextRunAt: Date }) => {
		await withFencedWrite({
			db,
			prefix,
			token: admission,
			fn: (session) =>
				states(db, prefix).updateOne(
					{ _id, owner },
					{ $set: state, $unset: { owner: "", leaseUntil: "" } },
					{ session },
				),
		})
		return state.nextRunAt
	}
	// Every run reads the whole history, so fruitless ones become rarer.
	const retryAt = (idleRuns: number) =>
		new Date(Date.now() + Math.min(RETRY_MS * 2 ** idleRuns, params.intervalMs))

	try {
		const { stuck, ...run } = await repairSearchIndexes({
			store: createSearchIndexRepairStore({
				db,
				prefix,
				agentId,
				admission,
				...(signal ? { signal } : {}),
				keepClaim: async () => {
					if (Date.now() - renewedAt >= RENEW_MS) await renew()
				},
				renewClaim: (session, tries) => renew({ session, tries }),
			}),
			manifest: host.requiredManifest,
			prefix,
			// Not the active request's snapshot: a repair needs the status of now.
			health: (entries) =>
				new RequestIndexHealth({
					db,
					prefix,
					manifest: host.requiredManifest,
					facts: host.deploymentFacts,
				}).check(entries),
			tries: claim.tries,
			stuck: (index) =>
				(stuckUntil.get(stuckKey(host, index)) ?? 0) > Date.now(),
			...(signal ? { signal } : {}),
			...(params.clock ? { clock: params.clock } : {}),
		})
		const gaps = run.indexes.filter((index) => index.missing > 0)
		if (gaps.length > 0)
			log.warn("documents were missing from a search index", {
				indexes: gaps.map(
					({ index, missing, repaired, unresolved, reason }) =>
						`${index}: missing=${missing} repaired=${repaired} unresolved=${unresolved}${reason ? ` (${reason})` : ""}`,
				),
			})
		for (const index of stuck)
			stuckUntil.set(stuckKey(host, index), Date.now() + RETRY_MS)
		const idleRuns =
			run.complete || gaps.some((index) => index.repaired > 0)
				? 0
				: claim.idleRuns + 1
		return await finish({
			...run,
			idleRuns,
			finishedAt: now(),
			nextRunAt: run.complete
				? new Date(
						nextSearchIndexRepairAt({
							tries: run.tries,
							intervalMs: params.intervalMs,
							now: Date.now(),
						}),
					)
				: retryAt(Math.max(0, idleRuns - 1)),
		})
	} catch (err) {
		if (
			isErasureGateConflictError(err) ||
			err instanceof SearchIndexRepairClaimLostError
		)
			throw err
		// Stopped or failed: free the claim, so the next process can start over.
		await finish(
			signal?.aborted
				? { nextRunAt: now() }
				: { nextRunAt: retryAt(claim.idleRuns), idleRuns: claim.idleRuns + 1 },
		)
		throw err
	}
}

/** At most one repair per process: a repair may wait minutes for an index. */
let running = false

/** Starts the agent's repair when it is due; the job worker never waits for it. */
export class SearchIndexRepairLoop {
	private nextLookAt = new Date(0)
	private active: { controller: AbortController; done: Promise<void> } | null =
		null

	constructor(private readonly host: SearchIndexRepairHost) {}

	startIfDue(admission: AdmissionToken): void {
		const intervalMs = resolveSearchIndexRepairMs()
		if (intervalMs === 0 || running || isAhead(this.nextLookAt, intervalMs))
			return
		running = true
		const controller = new AbortController()
		const work = async () => {
			try {
				const next = await runSearchIndexRepairIfDue({
					host: this.host,
					admission,
					intervalMs,
					signal: controller.signal,
				})
				this.nextLookAt = next
			} catch (err) {
				this.nextLookAt = new Date(Date.now() + Math.min(RETRY_MS, intervalMs))
				if (!controller.signal.aborted)
					log.warn("search index repair failed", settledFailureMeta(err))
			} finally {
				running = false
				this.active = null
			}
		}
		this.active = { controller, done: work() }
	}

	async stop(): Promise<void> {
		const active = this.active
		active?.controller.abort()
		await active?.done
		this.nextLookAt = new Date(0)
	}
}
