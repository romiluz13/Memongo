import { randomUUID } from "node:crypto"
import type { ClientSession, Db, Document } from "mongodb"
import { createSubsystemLogger } from "@memongo/lib"
import {
	eventsCollection,
	memoryJobsCollection,
	ingestRunsCollection,
	projectionRunsCollection,
} from "./mongodb-schema.js"
import {
	buildEventLifecycleClause,
	buildUnexpiredClause,
} from "./mongodb-temporal.js"
import { emitTelemetry } from "./mongodb-telemetry.js"

const log = createSubsystemLogger("memory:mongodb:ops")

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type IngestSource =
	| "file-sync"
	| "session-sync"
	| "kb-import"
	| "manual"
	| "event-write"
export type RunStatus = "ok" | "partial" | "failed"
export type ProjectionType =
	| "chunks"
	| "entities"
	| "relations"
	| "episodes"
	| "structured-promotion"
	| "procedures"
	| "entity-brief"
	| "topic-brief"
	| "what-changed"
	| "contradiction-report"

export type IngestRun = {
	runId: string
	agentId: string
	source: IngestSource
	status: RunStatus
	itemsProcessed: number
	itemsFailed: number
	durationMs: number
	ts: Date
}

export type ProjectionRun = {
	runId: string
	agentId: string
	projectionType: ProjectionType
	status: RunStatus
	lag?: number
	itemsProjected: number
	durationMs: number
	ts: Date
}

// ---------------------------------------------------------------------------
// Record functions
// ---------------------------------------------------------------------------

export async function recordIngestRun(params: {
	db: Db
	prefix: string
	run: Omit<IngestRun, "runId" | "ts">
	session?: ClientSession
}): Promise<string> {
	const { db, prefix, run } = params
	const runId = randomUUID()
	const doc: IngestRun = { ...run, runId, ts: new Date() }
	try {
		const collection = ingestRunsCollection(db, prefix)
		if (params.session) {
			await collection.insertOne(doc, { session: params.session })
		} else {
			await collection.insertOne(doc)
		}
		return runId
	} catch (err) {
		if (!params.session) {
			log.error("recordIngestRun failed", { runId, error: err })
		}
		throw err
	}
}

export async function recordProjectionRun(params: {
	db: Db
	prefix: string
	run: Omit<ProjectionRun, "runId" | "ts">
	session?: ClientSession
	/**
	 * false inside a memory write's transaction: a retained time-series
	 * telemetry sink refuses transaction writes and would fail the write.
	 */
	telemetry?: false
}): Promise<string> {
	const { db, prefix, run } = params
	const runId = randomUUID()
	const doc: ProjectionRun = { ...run, runId, ts: new Date() }
	try {
		const collection = projectionRunsCollection(db, prefix)
		if (params.session) {
			await collection.insertOne(doc, { session: params.session })
		} else {
			await collection.insertOne(doc)
		}
		if (params.telemetry === false) return runId
		const telemetry = {
			meta: { agentId: run.agentId, operation: "projection-run" },
			durationMs: run.durationMs,
			ok: run.status === "ok",
			itemCount: run.itemsProjected,
		} as const
		if (params.session) {
			await emitTelemetry(db, prefix, telemetry, { session: params.session })
		} else {
			emitTelemetry(db, prefix, telemetry)
		}
		return runId
	} catch (err) {
		if (!params.session) {
			log.error("recordProjectionRun failed", { runId, error: err })
		}
		throw err
	}
}

// ---------------------------------------------------------------------------
// Query functions
// ---------------------------------------------------------------------------

export async function getRecentIngestRuns(params: {
	db: Db
	prefix: string
	agentId: string
	limit?: number
}): Promise<IngestRun[]> {
	const { db, prefix, agentId, limit = 20 } = params
	try {
		const docs = await ingestRunsCollection(db, prefix)
			.find({ agentId })
			// oxlint-disable-next-line unicorn/no-array-sort -- MongoDB cursor .sort(), not Array
			.sort({ ts: -1 })
			.limit(limit)
			.toArray()
		return docs as unknown as IngestRun[]
	} catch (err) {
		log.error("getRecentIngestRuns failed", { agentId, error: err })
		throw err
	}
}

export async function getRecentProjectionRuns(params: {
	db: Db
	prefix: string
	agentId: string
	projectionType?: ProjectionType
	limit?: number
}): Promise<ProjectionRun[]> {
	const { db, prefix, agentId, projectionType, limit = 20 } = params
	try {
		const filter: Record<string, unknown> = { agentId }
		if (projectionType) {
			filter.projectionType = projectionType
		}
		const docs = await projectionRunsCollection(db, prefix)
			.find(filter)
			// oxlint-disable-next-line unicorn/no-array-sort -- MongoDB cursor .sort(), not Array
			.sort({ ts: -1 })
			.limit(limit)
			.toArray()
		return docs as unknown as ProjectionRun[]
	} catch (err) {
		log.error("getRecentProjectionRuns failed", {
			agentId,
			projectionType,
			error: err instanceof Error ? err.message : String(err),
		})
		throw err
	}
}

export async function getLatestIngestRun(params: {
	db: Db
	prefix: string
	agentId: string
}): Promise<IngestRun | null> {
	const { db, prefix, agentId } = params
	try {
		const doc = await ingestRunsCollection(db, prefix).findOne(
			{ agentId },
			{ sort: { ts: -1 } },
		)
		return (doc as IngestRun | null) ?? null
	} catch (err) {
		log.error("getLatestIngestRun failed", { agentId, error: err })
		throw err
	}
}

export async function getLatestProjectionRun(params: {
	db: Db
	prefix: string
	agentId: string
	projectionType: ProjectionType
}): Promise<ProjectionRun | null> {
	const { db, prefix, agentId, projectionType } = params
	try {
		const doc = await projectionRunsCollection(db, prefix).findOne(
			{ agentId, projectionType },
			{ sort: { ts: -1 } },
		)
		return (doc as ProjectionRun | null) ?? null
	} catch (err) {
		log.error("getLatestProjectionRun failed", {
			agentId,
			projectionType,
			error: err instanceof Error ? err.message : String(err),
		})
		throw err
	}
}

/**
 * W16: per-lane unmet-obligation filters over the canonical events
 * collection:
 * - chunks: events not yet projected (`projectedAt` unset — the filter
 *   `getUnprojectedEvents` uses).
 * - episodes: events the dreamer has not yet considered
 *   (`dreamerProcessedAt` unset — the filter `runDreamer` uses).
 * The other lanes owe extraction jobs (see `getExtractionBacklog`); the
 * brief/contradiction lanes have nothing per event to measure.
 */
const PROJECTION_PENDING_EVENT_FILTERS: Partial<
	Record<ProjectionType, Document>
> = {
	chunks: { projectedAt: { $exists: false } },
	episodes: { dreamerProcessedAt: { $exists: false } },
}

const EXTRACTION_LANES: ReadonlySet<ProjectionType> = new Set([
	"entities",
	"relations",
	"structured-promotion",
	"procedures",
])

export type ExtractionBacklog = {
	lagSeconds: number | null
	/** A dead-lettered job whose message a rerun would still accept. */
	dead: boolean
}

/**
 * What extraction still owes. One job fills entities, relations,
 * structured-promotion and procedures, so the four lanes share this. Age runs
 * from when the work was queued, never from the message date: an import of old
 * conversations is not late.
 */
export async function getExtractionBacklog(params: {
	db: Db
	prefix: string
	agentId: string
}): Promise<ExtractionBacklog> {
	const { db, prefix, agentId } = params
	const jobs = memoryJobsCollection(db, prefix)
	const extraction = { agentId, jobType: "extraction" }
	try {
		const [marked, waiting, [dead]] = await Promise.all([
			// A 3.0.2 message that the repair pass has not yet given a job.
			eventsCollection(db, prefix).findOne(
				{
					agentId,
					extractionJobPendingAt: { $type: "date" },
					...buildUnexpiredClause(),
				},
				{
					sort: { extractionJobPendingAt: 1 },
					projection: { extractionJobPendingAt: 1 },
				},
			),
			// A staged job is counted by its message's marker above. Without the
			// message nothing releases or needs it.
			jobs.findOne(
				{
					...extraction,
					status: { $in: ["pending", "running", "failed"] },
					deadLetterAt: { $exists: false },
					stagedAt: { $exists: false },
				},
				{ sort: { createdAt: 1 }, projection: { createdAt: 1 } },
			),
			jobs
				.aggregate<{ createdAt: Date }>([
					{
						$match: {
							...extraction,
							status: "failed",
							deadLetterAt: { $exists: true },
						},
					},
					{ $sort: { createdAt: 1 } },
					{
						$lookup: {
							from: `${prefix}events`,
							localField: "metadata.eventId",
							foreignField: "eventId",
							pipeline: [
								{ $match: { agentId, ...buildEventLifecycleClause() } },
								{ $project: { _id: 1 } },
							],
							as: "message",
						},
					},
					{ $match: { message: { $ne: [] } } },
					{ $limit: 1 },
					{ $project: { createdAt: 1 } },
				])
				.toArray(),
		])
		const queued = [
			marked?.extractionJobPendingAt,
			waiting?.createdAt,
			dead?.createdAt,
		]
			.filter((at): at is Date => at instanceof Date)
			.map((at) => at.getTime())
		return {
			lagSeconds:
				queued.length === 0
					? null
					: Math.floor((Date.now() - Math.min(...queued)) / 1000),
			dead: dead !== undefined,
		}
	} catch (err) {
		log.error("getExtractionBacklog failed", {
			agentId,
			error: err instanceof Error ? err.message : String(err),
		})
		throw err
	}
}

/**
 * W16: lag is the age of the lane's OLDEST unmet projection obligation —
 * not now − last successful run. The old definition degraded a healthy idle
 * agent (no recent runs, nothing owed) while a recent success concealed
 * older stranded events. Null now means "the lane owes nothing" (healthy
 * idle); a thrown error means the backlog is unmeasurable, which the status
 * layer maps to health-uncertain.
 */
export async function getProjectionLag(params: {
	db: Db
	prefix: string
	agentId: string
	projectionType: ProjectionType
}): Promise<number | null> {
	const { db, prefix, agentId, projectionType } = params
	if (EXTRACTION_LANES.has(projectionType)) {
		return (await getExtractionBacklog({ db, prefix, agentId })).lagSeconds
	}
	const pendingFilter = PROJECTION_PENDING_EVENT_FILTERS[projectionType]
	if (!pendingFilter) {
		// Brief/contradiction lanes: no per-event pending marker exists, so
		// no backlog age is measurable.
		return null
	}
	try {
		// P4.4.1: expired events are already hidden from every projection
		// reader and removed by the TTL sweep — they are not obligations.
		const oldest = await eventsCollection(db, prefix).findOne(
			{ agentId, ...pendingFilter, ...buildUnexpiredClause() },
			{ sort: { timestamp: 1 }, projection: { timestamp: 1 } },
		)
		if (!oldest) {
			return null
		}
		const ts = oldest.timestamp as Date
		return Math.floor((Date.now() - ts.getTime()) / 1000)
	} catch (err) {
		log.error("getProjectionLag failed", {
			agentId,
			projectionType,
			error: err instanceof Error ? err.message : String(err),
		})
		throw err
	}
}
