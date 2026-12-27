// Extraction jobs of one agent commit together when no model is configured,
// and the writes a single job and a group share.

import { createSubsystemLogger, type MemoryScope } from "@memongo/lib"
import type { ClientSession, Db } from "mongodb"
import {
	promoteDerivedMemoryFromEvent,
	prepareDerivedMemoryPromotion,
	type PreparedDerivedMemoryPromotion,
} from "./mongodb-derived-memory.js"
import {
	isExtractionLlmDisabled,
	resolveEnrichmentProvider,
} from "./mongodb-llm-enrichment.js"
import { extractAndUpsertEntities } from "./mongodb-graph.js"
import { markLaneAvailable } from "./mongodb-lane-coverage.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import {
	completeClaimedMemoryJob,
	MemoryJobOwnershipLostError,
	releaseClaimedMemoryJobs,
	withClaimedMemoryJobGroupEffectBatch,
} from "./mongodb-memory-jobs.js"
import { recordProjectionRun } from "./mongodb-ops.js"
import { eventsCollection } from "./mongodb-schema.js"
import {
	runWithSearchBudget,
	type SearchBudgetSnapshot,
} from "./mongodb-search-budget.js"
import { buildEventLifecycleClause } from "./mongodb-temporal.js"
import type { AdmissionToken } from "./mongodb-write-fence.js"
import type { ClaimedMemoryJob } from "./types.js"

const log = createSubsystemLogger("memory:mongodb")

/**
 * One group holds the agent's gate document for one commit, and live writes of
 * that agent retry until it is done. Its calls grow with the number of jobs.
 */
export const MEMORY_JOB_GROUP_SIZE = 20

/**
 * A commit also writes one entity row per name its messages hold and resends
 * their bodies to check them, so its work grows with their size. Twenty
 * messages of 3 KB fit under this; a larger message runs alone.
 */
export const MEMORY_JOB_GROUP_BODY_BYTES = 64 * 1024

/**
 * Search-ledger limits for one extraction job. The ledger is accounting with
 * a runaway cap: one event's extraction runs a handful of Search lookups.
 */
export const EXTRACTION_JOB_SEARCH_BUDGET = {
	maxAggregations: 50,
	maxEmbeds: 50,
}

/**
 * Without a model no job reads what another job stored before deciding. With
 * one, duplicate checks, contradiction detection and typed relations do, so
 * jobs run one by one and see each other's results.
 */
export function extractionRunsInGroups(): boolean {
	if (isExtractionLlmDisabled(process.env)) return true
	try {
		return resolveEnrichmentProvider(process.env) === null
	} catch {
		// The single-job path records this configuration error on each job.
		return false
	}
}

const agentGroups = new Map<string, Promise<unknown>>()

/** Runs `work` after every earlier call with the same key in this process. */
export async function oneGroupAtATime<T>(
	key: string,
	work: () => Promise<T>,
): Promise<T> {
	const run = (agentGroups.get(key) ?? Promise.resolve()).then(work)
	const tail = run.then(
		() => undefined,
		() => undefined,
	)
	agentGroups.set(key, tail)
	try {
		return await run
	} finally {
		if (agentGroups.get(key) === tail) agentGroups.delete(key)
	}
}

export type ExtractionEvent = {
	eventId: string
	agentId: string
	role: "user" | "assistant" | "system" | "tool"
	body: string
	timestamp: Date
	sessionId?: string
	scope: MemoryScope
	scopeRef: string
	injectionPatterns?: string[]
}

/** Matches the event only while it is still what the job read. */
export function unchangedEventFilter(event: ExtractionEvent) {
	return {
		eventId: event.eventId,
		agentId: event.agentId,
		role: event.role,
		body: event.body,
		timestamp: event.timestamp,
		scope: event.scope,
		scopeRef: event.scopeRef,
		...(event.sessionId
			? { sessionId: event.sessionId }
			: { sessionId: { $exists: false } }),
		...buildEventLifecycleClause(),
	}
}

/** The entities and co-occurrence relations of one event, with their runs. */
export async function writeEventGraph(params: {
	db: Db
	prefix: string
	agentId: string
	event: ExtractionEvent
	session: ClientSession
}): Promise<void> {
	const { db, prefix, agentId, event, session } = params
	const extracted = await extractAndUpsertEntities({
		db,
		prefix,
		agentId,
		eventContent: event.body,
		scope: event.scope,
		scopeRef: event.scopeRef,
		sourceEventId: event.eventId,
		role: event.role,
		session,
		recordRun: false,
	})
	if (extracted.entities.length > 0) {
		await markLaneAvailable({
			db,
			prefix,
			agentId,
			lane: "graph",
			session,
		})
	}
	const durationMs = extracted.diagnostics?.durationMs ?? 0
	await recordProjectionRun({
		db,
		prefix,
		session,
		run: {
			agentId,
			projectionType: "entities",
			status: "ok",
			itemsProjected: extracted.entities.length,
			durationMs,
		},
	})
	await recordProjectionRun({
		db,
		prefix,
		session,
		run: {
			agentId,
			projectionType: "relations",
			status: "ok",
			itemsProjected: extracted.relationsCreated,
			durationMs,
		},
	})
}

/** What a finished extraction job records on its row. */
export function extractionCompletion(params: {
	eventId: string
	startedAt: Date
	result: {
		structuredCreated: number
		skipped: boolean
		skipReason?: string
	}
	searchBudget: SearchBudgetSnapshot | undefined
}) {
	const { eventId, result } = params
	return {
		completedAt: new Date(),
		durationMs: Math.max(0, Date.now() - params.startedAt.getTime()),
		inputCount: 1,
		outputCount: result.structuredCreated,
		metadata: {
			eventId,
			structuredCreated: result.structuredCreated,
			...(result.skipped
				? { skipped: true, skipReason: result.skipReason }
				: {}),
			searchBudget: params.searchBudget,
		},
	}
}

/** The event of each job that may share a transaction. */
async function readGroupEvents(
	host: MongoDBManagerHost,
	admission: AdmissionToken,
	jobs: ClaimedMemoryJob[],
): Promise<Map<ClaimedMemoryJob, ExtractionEvent>> {
	const found = new Map<ClaimedMemoryJob, ExtractionEvent>()
	// A later attempt runs alone: a job that took its group down with the
	// process must not take the same jobs down again.
	const firstAttempts = jobs.filter(
		(job) => job.attempts === 1 && job.admissionEpoch === admission.epoch,
	)
	if (firstAttempts.length < 2) return found
	try {
		const stored = (await eventsCollection(host.db, host.prefix)
			.find({
				agentId: host.agentId,
				eventId: { $in: firstAttempts.map((job) => job.payload?.eventId) },
				...buildEventLifecycleClause(),
			})
			.toArray()) as unknown as ExtractionEvent[]
		const events = new Map(stored.map((event) => [event.eventId, event]))
		for (const job of firstAttempts) {
			const { eventId, scope, scopeRef } = job.payload ?? {}
			const event = eventId ? events.get(eventId) : undefined
			// A missing event, or one outside the job's scope, fails alone. A flagged
			// one is skipped there.
			if (
				event &&
				!event.injectionPatterns &&
				(scope === undefined || event.scope === scope) &&
				(scopeRef === undefined || event.scopeRef === scopeRef)
			) {
				found.set(job, event)
			}
		}
	} catch (err) {
		log.warn(
			`extraction job group read failed; running its ${jobs.length} job(s) one by one: ${String(err)}`,
		)
	}
	return found
}

/**
 * Cuts the claimed jobs into runs that fit one transaction, in claim order, so
 * rows that several messages touch end as they would job by job.
 */
function splitIntoGroups(
	jobs: ClaimedMemoryJob[],
	events: Map<ClaimedMemoryJob, ExtractionEvent>,
): ClaimedMemoryJob[][] {
	const groups: ClaimedMemoryJob[][] = []
	let room = -1
	for (const job of jobs) {
		const event = events.get(job)
		const size = event
			? Buffer.byteLength(event.body)
			: Number.POSITIVE_INFINITY
		if (size <= room) {
			groups.at(-1)?.push(job)
			room -= size
		} else {
			groups.push([job])
			room = MEMORY_JOB_GROUP_BODY_BYTES - size
		}
	}
	return groups
}

type GroupMember = {
	job: ClaimedMemoryJob
	event: ExtractionEvent
	prepared: PreparedDerivedMemoryPromotion
	searchBudget: SearchBudgetSnapshot
}

/**
 * Commits the graph rows, derived memory and completion of these jobs in one
 * transaction. False when it failed and stored nothing.
 */
async function commitGroup(
	host: MongoDBManagerHost,
	admission: AdmissionToken,
	jobs: ClaimedMemoryJob[],
	events: Map<ClaimedMemoryJob, ExtractionEvent>,
): Promise<boolean> {
	const { db, prefix, agentId, workspaceDir } = host
	try {
		const members: GroupMember[] = []
		for (const job of jobs) {
			const event = events.get(job) as ExtractionEvent
			// The same request boundaries as a single job, so its row records the
			// same ledger.
			const { value: prepared, budget: searchBudget } =
				await host.runIndexHealthRequest(() =>
					runWithSearchBudget(EXTRACTION_JOB_SEARCH_BUDGET, () =>
						prepareDerivedMemoryPromotion({
							db,
							prefix,
							event: { ...event, workspaceDir },
							provider: null,
							temporalProvider: null,
							model: "",
						}),
					),
				)
			members.push({ job, event, prepared, searchBudget })
		}
		await withClaimedMemoryJobGroupEffectBatch({
			db,
			prefix,
			token: admission,
			agentId,
			jobs,
			fn: async (session) => {
				const unchanged = await eventsCollection(db, prefix).countDocuments(
					{ $or: members.map(({ event }) => unchangedEventFilter(event)) },
					{ session },
				)
				if (unchanged !== members.length) {
					throw new Error("an event of the group changed before its commit")
				}
				for (const { job, event, prepared, searchBudget } of members) {
					await writeEventGraph({ db, prefix, agentId, event, session })
					const result = await promoteDerivedMemoryFromEvent({
						db,
						prefix,
						session,
						embeddingMode: host.config.mongodb?.embeddingMode ?? "automated",
						event: { ...event, workspaceDir },
						prepared,
						skipContradictions: true,
						provider: null,
						temporalProvider: null,
						contradictionProvider: null,
						model: "",
					})
					const completed = await completeClaimedMemoryJob({
						db,
						prefix,
						session,
						jobId: job.jobId,
						agentId,
						leaseOwner: job.leaseOwner,
						leaseToken: job.leaseToken,
						...extractionCompletion({
							eventId: event.eventId,
							startedAt: job.startedAt ?? new Date(),
							result,
							searchBudget,
						}),
					})
					if (!completed) throw new MemoryJobOwnershipLostError(job.jobId)
				}
			},
		})
		for (const job of jobs) {
			host.memoryJobOperationContexts?.delete(job.jobId)
		}
		return true
	} catch (err) {
		log.warn(
			`extraction job group failed; running its ${jobs.length} job(s) one by one: ${String(err)}`,
		)
		return false
	}
}

/**
 * Runs one round of claimed jobs: groups where they fit, the rest one by one,
 * so one bad event holds back no other. A stopped worker starts nothing more
 * and hands back what it did not start.
 */
export async function runExtractionJobGroups(params: {
	host: MongoDBManagerHost
	admission: AdmissionToken
	jobs: ClaimedMemoryJob[]
}): Promise<void> {
	const { host, admission, jobs } = params
	const events = await readGroupEvents(host, admission, jobs)
	const unstarted = new Set(jobs)
	for (const group of splitIntoGroups(jobs, events)) {
		if (host.memoryJobWorkerStopped) break
		if (
			group.length > 1 &&
			(await commitGroup(host, admission, group, events))
		) {
			for (const job of group) unstarted.delete(job)
			continue
		}
		for (const job of group) {
			if (host.memoryJobWorkerStopped) break
			unstarted.delete(job)
			await host.runClaimedBackgroundExtractionJob(job)
		}
	}
	if (unstarted.size === 0) return
	try {
		await releaseClaimedMemoryJobs({
			db: host.db,
			prefix: host.prefix,
			agentId: host.agentId,
			jobs: [...unstarted],
		})
	} catch (err) {
		log.warn(
			`could not hand back ${unstarted.size} unstarted job(s); their leases expire: ${String(err)}`,
		)
	}
}
