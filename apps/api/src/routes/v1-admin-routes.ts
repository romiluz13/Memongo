import { normalizeUserId, UserIdentityError } from "@memongo/lib"
import type { Context, Hono } from "hono"
import {
	memongoBridgeAccessSummaries,
	memongoBridgeAccessTrends,
	memongoBridgeDeleteAllForAgent,
	memongoBridgeEraseUser,
	memongoBridgeGetMemoryJob,
	memongoBridgeGetRecallTrace,
	memongoBridgeListMemoryJobs,
	memongoBridgeListQuarantined,
	memongoBridgeListRecallTraces,
	memongoBridgePromoteQuarantined,
	memongoBridgeRelevanceExplain,
	memongoBridgeRelevanceReport,
	memongoBridgeRelevanceSampleRate,
	memongoBridgeRejectQuarantined,
} from "@memongo/memory-bridge"
import { apiErrorJson, internalError, jsonError } from "../lib/errors.js"
import {
	boundSearchOutcomes,
	mapSearchOutcomes,
	searchErrorResponse,
	searchFailureResponse,
} from "../lib/search-outcomes.js"

import {
	readAgentId,
	readJsonBody,
	parseListLimit,
	readAccessCollection,
	readScope,
	readScopeRef,
	isErasureGateConflictError,
	type V1RouterEnv,
} from "./v1-helpers.js"

/**
 * Typed 409 with no observed gate snapshot: a snapshot would claim something
 * about a state the route only saw at throw time.
 */
function eraseConflict(c: Context, agentId: string) {
	return c.json(
		{
			...apiErrorJson(
				"ERASURE_GATE_CONFLICT",
				"erase conflicts with the erasure gate state",
			),
			agentId,
		},
		409,
	)
}

export function registerAdminRoutes(v1: Hono<V1RouterEnv>): void {
	v1.post("/admin/relevance/explain", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const query = typeof body.query === "string" ? body.query : ""
		if (!query.trim()) {
			return jsonError(c, 400, "VALIDATION_ERROR", "query is required")
		}
		const sourceScope =
			body.sourceScope === "all" ||
			body.sourceScope === "memory" ||
			body.sourceScope === "kb" ||
			body.sourceScope === "structured"
				? body.sourceScope
				: undefined
		try {
			const out = await memongoBridgeRelevanceExplain({
				agentId: await readAgentId(c),
				query,
				sourceScope,
				sessionKey:
					typeof body.sessionKey === "string" ? body.sessionKey : undefined,
				maxResults:
					typeof body.maxResults === "number" ? body.maxResults : undefined,
				minScore: typeof body.minScore === "number" ? body.minScore : undefined,
				deep: typeof body.deep === "boolean" ? body.deep : undefined,
				kbRestricted: c.get("kbRestricted"),
				kbAgentRefAllowed: c.get("kbAgentRefAllowed"),
			})
			// M2 T10 (X-11): lanes that all failed are a non-2xx; a partial answer
			// keeps its failure rows on the 200.
			const mapping = mapSearchOutcomes(out.outcomes)
			if (out.outcomes && mapping.status !== 200) {
				return searchFailureResponse(c, mapping, out.outcomes)
			}
			return c.json({
				...out,
				...(out.outcomes
					? { outcomes: boundSearchOutcomes(out.outcomes) }
					: {}),
			})
		} catch (err) {
			return searchErrorResponse(c, err, "RELEVANCE_EXPLAIN_FAILED")
		}
	})

	v1.get("/admin/relevance/report", async (c) => {
		const agentId = c.req.query("agentId") ?? undefined
		const windowMsRaw = c.req.query("windowMs")
		const windowMs = windowMsRaw ? Number(windowMsRaw) : undefined
		try {
			const out = await memongoBridgeRelevanceReport({
				agentId,
				windowMs: Number.isFinite(windowMs) ? windowMs : undefined,
			})
			return c.json(out)
		} catch (err) {
			return internalError(c, err, "RELEVANCE_REPORT_FAILED")
		}
	})

	v1.get("/admin/relevance/sample-rate", async (c) => {
		const agentId = c.req.query("agentId") ?? undefined
		try {
			const out = await memongoBridgeRelevanceSampleRate({ agentId })
			return c.json(out)
		} catch (err) {
			return internalError(c, err, "RELEVANCE_SAMPLE_RATE_FAILED")
		}
	})

	v1.get("/admin/access-trends", async (c) => {
		const agentId = c.req.query("agentId") ?? undefined
		const collection = readAccessCollection(
			c.req.query("collection") ?? undefined,
		)
		const memoryIdsRaw = c.req.query("memoryIds")
		const memoryIds = memoryIdsRaw
			? memoryIdsRaw
					.split(",")
					.map((memoryId) => memoryId.trim())
					.filter((memoryId) => memoryId.length > 0)
			: undefined
		const windowDaysRaw = c.req.query("windowDays")
		const windowDays = windowDaysRaw ? Number(windowDaysRaw) : undefined
		const limit = parseListLimit(c.req.query("limit"))
		try {
			const out = await memongoBridgeAccessTrends({
				agentId,
				collection,
				memoryIds,
				windowDays: Number.isFinite(windowDays) ? windowDays : undefined,
				limit,
			})
			return c.json(out)
		} catch (err) {
			return internalError(c, err, "ACCESS_TRENDS_FAILED")
		}
	})

	v1.get("/admin/access-summaries", async (c) => {
		const agentId = c.req.query("agentId") ?? undefined
		const collection = readAccessCollection(
			c.req.query("collection") ?? undefined,
		)
		const memoryIdsRaw = c.req.query("memoryIds")
		const memoryIds = memoryIdsRaw
			? memoryIdsRaw
					.split(",")
					.map((memoryId) => memoryId.trim())
					.filter((memoryId) => memoryId.length > 0)
			: []
		if (!collection) {
			return jsonError(c, 400, "VALIDATION_ERROR", "collection is required")
		}
		if (memoryIds.length === 0) {
			return jsonError(c, 400, "VALIDATION_ERROR", "memoryIds is required")
		}
		const windowDaysRaw = c.req.query("windowDays")
		const windowDays = windowDaysRaw ? Number(windowDaysRaw) : undefined
		try {
			const out = await memongoBridgeAccessSummaries({
				agentId,
				collection,
				memoryIds,
				windowDays: Number.isFinite(windowDays) ? windowDays : undefined,
			})
			return c.json(out)
		} catch (err) {
			return internalError(c, err, "ACCESS_SUMMARIES_FAILED")
		}
	})

	v1.get("/admin/traces", async (c) => {
		const agentId = c.req.query("agentId")
		const limit = parseListLimit(c.req.query("limit"))
		try {
			const traces = await memongoBridgeListRecallTraces({
				agentId: agentId || undefined,
				limit,
			})
			return c.json(traces)
		} catch (err) {
			return internalError(c, err, "TRACE_LIST_FAILED")
		}
	})

	v1.get("/admin/traces/:traceId", async (c) => {
		const traceId = c.req.param("traceId")
		if (!traceId.trim()) {
			return jsonError(c, 400, "VALIDATION_ERROR", "traceId is required")
		}
		try {
			const trace = await memongoBridgeGetRecallTrace({
				agentId: c.req.query("agentId") || undefined,
				traceId,
			})
			if (!trace) {
				return jsonError(c, 404, "NOT_FOUND", "trace not found")
			}
			return c.json(trace)
		} catch (err) {
			return internalError(c, err, "TRACE_GET_FAILED")
		}
	})

	v1.post("/admin/erase", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		// C-003: tenant erasure is irreversible, so the route demands an explicit
		// typed confirmation instead of a boolean that any client could flip by
		// serializing a default.
		if (body.confirm !== "erase") {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				'confirm must be the literal string "erase"',
			)
		}
		// The recovery option is a typed literal that flows unchanged through
		// bridge, manager, and engine — nothing in the chain translates it to a
		// boolean. Any other value is rejected here so the engine only ever sees
		// "takeover" or no recovery intent at all.
		let recovery: "takeover" | undefined
		if (body.recovery !== undefined) {
			if (body.recovery !== "takeover") {
				return jsonError(
					c,
					400,
					"VALIDATION_ERROR",
					'recovery must be the literal string "takeover"',
				)
			}
			recovery = "takeover"
		}
		const agentId = await readAgentId(c)
		if (!agentId) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"agentId must be explicitly provided for erasure",
			)
		}
		try {
			const receipt = await memongoBridgeDeleteAllForAgent({
				agentId,
				...(recovery !== undefined ? { recovery } : {}),
			})
			return c.json(receipt)
		} catch (err) {
			// Typed 409 with NO observed gate snapshot (F7 deferred — a snapshot
			// would imply a liveness claim on a state the route only saw at
			// throw time). The body carries the typed conflict code and the
			// agentId the request targeted, nothing else.
			if (isErasureGateConflictError(err)) return eraseConflict(c, agentId)
			return internalError(c, err, "ERASE_FAILED")
		}
	})

	// One user of an agent. A separate route: an older server ignores a userId
	// on the whole erase and would delete the agent.
	v1.post("/admin/erase-user", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		if (body.confirm !== "erase-user") {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				'confirm must be the literal string "erase-user"',
			)
		}
		const agentId = await readAgentId(c)
		if (!agentId) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"agentId must be explicitly provided for erasure",
			)
		}
		let userId: string
		try {
			userId = normalizeUserId(body.userId)
		} catch (err) {
			if (!(err instanceof UserIdentityError)) throw err
			return jsonError(c, 400, "VALIDATION_ERROR", err.message)
		}
		try {
			return c.json(await memongoBridgeEraseUser({ agentId, userId }))
		} catch (err) {
			if (isErasureGateConflictError(err)) return eraseConflict(c, agentId)
			return internalError(c, err, "ERASE_USER_FAILED")
		}
	})

	// C-004 quarantine review: injection-classified memories wait in a review
	// queue a human must be able to see and decide on. These routes are
	// admin-only (app.ts) so no agent credential can read quarantined payloads
	// or overrule the classifier on its own behalf.
	v1.get("/admin/quarantine", async (c) => {
		const status = c.req.query("status")
		if (
			status !== undefined &&
			status !== "pending-review" &&
			status !== "promoting" &&
			status !== "promoted" &&
			status !== "rejected"
		) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"status must be pending-review|promoting|promoted|rejected",
			)
		}
		const limit = parseListLimit(c.req.query("limit"))
		const scope = await readScope(c)
		const scopeRef = await readScopeRef(c)
		if (!scope || !scopeRef) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"scope and scopeRef are required",
			)
		}
		try {
			const entries = await memongoBridgeListQuarantined({
				agentId: c.req.query("agentId") || undefined,
				scope,
				scopeRef,
				status:
					status === "pending-review" ||
					status === "promoting" ||
					status === "promoted" ||
					status === "rejected"
						? status
						: undefined,
				quarantineId: c.req.query("quarantineId") || undefined,
				limit,
			})
			return c.json(entries)
		} catch (err) {
			return internalError(c, err, "QUARANTINE_LIST_FAILED")
		}
	})

	v1.post("/admin/quarantine/promote", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const quarantineId =
			typeof body.quarantineId === "string" ? body.quarantineId.trim() : ""
		if (!quarantineId) {
			return jsonError(c, 400, "VALIDATION_ERROR", "quarantineId is required")
		}
		try {
			const receipt = await memongoBridgePromoteQuarantined({
				agentId: await readAgentId(c),
				quarantineId,
				reviewerId:
					typeof body.reviewerId === "string" ? body.reviewerId : undefined,
				reviewNotes:
					typeof body.reviewNotes === "string" ? body.reviewNotes : undefined,
			})
			return c.json(receipt)
		} catch (err) {
			if (err instanceof Error && err.name === "QuarantineReviewError") {
				const reason = (err as { reason?: unknown }).reason
				if (reason === "not-found") {
					return jsonError(c, 404, "NOT_FOUND", "quarantine entry not found")
				}
				if (reason === "conflict") {
					return jsonError(
						c,
						409,
						"QUARANTINE_REVIEW_CONFLICT",
						"quarantine entry was reviewed, is being reviewed, or the stored version changed after it was held; refresh its state before deciding again",
					)
				}
				if (reason === "foreign-owner") {
					return jsonError(
						c,
						409,
						"QUARANTINE_REVIEW_CONFLICT",
						"another agent owns the document stored in this scope under the same path or with the same text, so this entry cannot be approved; reject it",
					)
				}
			}
			return internalError(c, err, "QUARANTINE_PROMOTE_FAILED")
		}
	})

	v1.post("/admin/quarantine/reject", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const quarantineId =
			typeof body.quarantineId === "string" ? body.quarantineId.trim() : ""
		if (!quarantineId) {
			return jsonError(c, 400, "VALIDATION_ERROR", "quarantineId is required")
		}
		try {
			const receipt = await memongoBridgeRejectQuarantined({
				agentId: await readAgentId(c),
				quarantineId,
				reviewerId:
					typeof body.reviewerId === "string" ? body.reviewerId : undefined,
				reviewNotes:
					typeof body.reviewNotes === "string" ? body.reviewNotes : undefined,
			})
			return c.json(receipt)
		} catch (err) {
			if (err instanceof Error && err.name === "QuarantineReviewError") {
				const reason = (err as { reason?: unknown }).reason
				if (reason === "not-found") {
					return jsonError(c, 404, "NOT_FOUND", "quarantine entry not found")
				}
				if (reason === "conflict") {
					return jsonError(
						c,
						409,
						"QUARANTINE_REVIEW_CONFLICT",
						"quarantine entry was reviewed or is being reviewed; refresh its state before deciding again",
					)
				}
			}
			return internalError(c, err, "QUARANTINE_REJECT_FAILED")
		}
	})

	v1.get("/jobs", async (c) => {
		const agentId = c.req.query("agentId")
		const status = c.req.query("status")
		const jobType = c.req.query("jobType")
		const limit = parseListLimit(c.req.query("limit"))
		try {
			const jobs = await memongoBridgeListMemoryJobs({
				agentId: agentId || undefined,
				status:
					status === "pending" ||
					status === "running" ||
					status === "completed" ||
					status === "failed" ||
					status === "cancelled"
						? status
						: undefined,
				limit,
				jobType:
					jobType === "consolidation" ||
					jobType === "extraction" ||
					jobType === "import" ||
					jobType === "materialization" ||
					jobType === "enrichment"
						? jobType
						: undefined,
			})
			return c.json(jobs)
		} catch (err) {
			return internalError(c, err, "JOB_LIST_FAILED")
		}
	})

	v1.get("/jobs/:jobId", async (c) => {
		const jobId = c.req.param("jobId")
		if (!jobId.trim()) {
			return jsonError(c, 400, "VALIDATION_ERROR", "jobId is required")
		}
		try {
			const job = await memongoBridgeGetMemoryJob({
				agentId: c.req.query("agentId") || undefined,
				jobId,
			})
			if (!job) {
				return jsonError(c, 404, "NOT_FOUND", "job not found")
			}
			return c.json(job)
		} catch (err) {
			return internalError(c, err, "JOB_GET_FAILED")
		}
	})
}
