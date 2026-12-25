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
 * that agent retry until it is done. Twenty events commit in 0.1 to 0.2 s on a
 * laptop, far below the server's 60 s transaction limit.
 */
export const MEMORY_JOB_GROUP_SIZE = 20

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

type GroupMember = {
	job: ClaimedMemoryJob
	event: ExtractionEvent
	prepared: PreparedDerivedMemoryPromotion
	searchBudget: SearchBudgetSnapshot
}

/**
 * Commits the jobs that can share one transaction: their graph rows, derived
 * memory and completion. Returns the jobs that still have to run alone, which
 * is every job when the group fails, so one bad event holds back no other.
 */
export async function runExtractionJobGroup(params: {
	host: MongoDBManagerHost
	admission: AdmissionToken
	jobs: ClaimedMemoryJob[]
}): Promise<ClaimedMemoryJob[]> {
	const { host, admission, jobs } = params
	const { db, prefix, agentId, workspaceDir } = host
	// A later attempt runs alone: a job that took its group down with the
	// process must not take the same jobs down again.
	const firstAttempts = jobs.filter(
		(job) => job.attempts === 1 && job.admissionEpoch === admission.epoch,
	)
	if (firstAttempts.length < 2) return jobs
	try {
		const stored = (await eventsCollection(db, prefix)
			.find({
				agentId,
				eventId: { $in: firstAttempts.map((job) => job.payload?.eventId) },
				...buildEventLifecycleClause(),
			})
			.toArray()) as unknown as ExtractionEvent[]
		const events = new Map(stored.map((event) => [event.eventId, event]))
		const members: GroupMember[] = []
		for (const job of firstAttempts) {
			const { eventId, scope, scopeRef } = job.payload ?? {}
			const event = eventId ? events.get(eventId) : undefined
			// A missing event, or one outside the job's scope, fails alone.
			if (
				!event ||
				(scope !== undefined && event.scope !== scope) ||
				(scopeRef !== undefined && event.scopeRef !== scopeRef)
			) {
				continue
			}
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
		if (members.length < 2) return jobs
		await withClaimedMemoryJobGroupEffectBatch({
			db,
			prefix,
			token: admission,
			agentId,
			jobs: members.map((member) => member.job),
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
		for (const { job } of members) {
			host.memoryJobOperationContexts?.delete(job.jobId)
		}
		const committed = new Set(members.map((member) => member.job))
		return jobs.filter((job) => !committed.has(job))
	} catch (err) {
		log.warn(
			`extraction job group failed; running its ${jobs.length} job(s) one by one: ${String(err)}`,
		)
		return jobs
	}
}
