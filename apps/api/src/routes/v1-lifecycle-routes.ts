import type { Hono } from "hono"
import {
	memongoBridgeApplyMemoryFeedback,
	memongoBridgeDeleteLifecycleItem,
	memongoBridgeForget,
	memongoBridgeGetLifecycleHistory,
	memongoBridgeGetLifecycleItem,
	memongoBridgeListLifecycleItems,
	memongoBridgeUpdateLifecycleItem,
	memongoBridgeReportProcedureOutcome,
	memongoBridgeRetract,
} from "@memongo/memory-bridge"
import type { Context } from "hono"
import { apiErrorJson, internalError, jsonError } from "../lib/errors.js"

import {
	isStructuredMemoryRevisionConflictError,
	MAX_HISTORY_LIMIT,
	readJsonBody,
	lifecycleHandleIdentityError,
	isRecord,
	MAX_LIST_LIMIT,
	readActorRole,
	readLifecycleHandle,
	readStructuredLifecyclePatch,
	readProcedureLifecyclePatch,
	isErasureGateConflictError,
	readAgentId,
	readCompleteScope,
	readScope,
	readScopeInputError,
	readScopeRef,
	type V1RouterEnv,
} from "./v1-helpers.js"

const MAX_MEMORY_IDS = 100

/** The ids and owner a forget or retract call names, or why it is refused. */
async function readMemoryIdsRequest(c: Context, ids: unknown) {
	if (
		!Array.isArray(ids) ||
		ids.length === 0 ||
		ids.length > MAX_MEMORY_IDS ||
		!ids.every((id): id is string => typeof id === "string" && !!id.trim())
	) {
		return { error: `ids must hold between 1 and ${MAX_MEMORY_IDS} ids` }
	}
	const scopeError = await readScopeInputError(c)
	if (scopeError) {
		return { error: scopeError }
	}
	const scope = await readScope(c)
	const scopeRef = await readScopeRef(c)
	// These refs cannot be derived here, and a guessed one would match nothing.
	if ((scope === "session" || scope === "workspace") && !scopeRef) {
		return { error: `${scope} scope requires scopeRef` }
	}
	return { request: { agentId: await readAgentId(c), scope, scopeRef, ids } }
}

function memoryIdsError(c: Context, err: unknown, fallbackCode: string) {
	const name = err instanceof Error ? err.name : undefined
	const message = err instanceof Error ? err.message : String(err)
	if (name === "ForgetStaleError") {
		const { error } = apiErrorJson("FORGET_PREVIEW_STALE", message)
		return c.json(
			{ error: { ...error, ids: (err as { ids?: string[] }).ids } },
			409,
		)
	}
	if (name === "UnsupportedMemoryIdError" || name === "ScopeRefMissingError") {
		return jsonError(c, 400, "VALIDATION_ERROR", message)
	}
	if (isErasureGateConflictError(err)) {
		return jsonError(
			c,
			409,
			"ERASURE_GATE_CONFLICT",
			"write conflicts with active erasure",
		)
	}
	return internalError(c, err, fallbackCode)
}

function isWholeNumber(
	value: unknown,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
): value is number {
	return Number.isInteger(value) && Number(value) >= min && Number(value) <= max
}

export function registerLifecycleRoutes(v1: Hono<V1RouterEnv>): void {
	v1.post("/lifecycle/list", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const { state = "active", limit = 50, offset = 0 } = body
		if (state !== "active" && state !== "unconfirmed") {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"state must be active|unconfirmed",
			)
		}
		if (typeof limit !== "number" || !isWholeNumber(limit, 1, MAX_LIST_LIMIT)) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				`limit must be a whole number from 1 to ${MAX_LIST_LIMIT}`,
			)
		}
		if (typeof offset !== "number" || !isWholeNumber(offset, 0)) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"offset must be a whole number from 0",
			)
		}
		const target = await readCompleteScope(c)
		if (!target.ok) {
			return jsonError(c, 400, "VALIDATION_ERROR", target.message)
		}
		const { scope, scopeRef } = target
		// Deriving a workspace from the server's own directory would guess it.
		if (scope === "workspace" && !scopeRef) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"workspace scope requires scopeRef",
			)
		}
		try {
			return c.json(
				await memongoBridgeListLifecycleItems({
					agentId: await readAgentId(c),
					scope,
					scopeRef,
					state,
					limit,
					offset,
				}),
			)
		} catch (err) {
			if (err instanceof Error && err.name === "ScopeRefMissingError") {
				return jsonError(c, 400, "VALIDATION_ERROR", err.message)
			}
			return internalError(c, err, "LIFECYCLE_LIST_FAILED")
		}
	})

	v1.post("/lifecycle/get", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const handle = readLifecycleHandle(body.handle)
		if (!handle) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"handle must be a valid structured/procedure stable handle",
			)
		}
		const identityError = await lifecycleHandleIdentityError(c, handle)
		if (identityError) {
			return jsonError(c, 403, "FORBIDDEN", identityError)
		}
		try {
			const item = await memongoBridgeGetLifecycleItem({ handle })
			if (!item) {
				return jsonError(c, 404, "NOT_FOUND", "memory not found")
			}
			return c.json(item)
		} catch (err) {
			return internalError(c, err, "LIFECYCLE_GET_FAILED")
		}
	})

	v1.post("/lifecycle/update", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const handle = readLifecycleHandle(body.handle)
		if (!handle) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"handle must be a valid structured/procedure stable handle",
			)
		}
		const identityError = await lifecycleHandleIdentityError(c, handle)
		if (identityError) {
			return jsonError(c, 403, "FORBIDDEN", identityError)
		}
		const patch =
			handle.family === "structured"
				? readStructuredLifecyclePatch(body.patch)
				: readProcedureLifecyclePatch(body.patch)
		if (!patch) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"patch must be a valid lifecycle patch for the handle family",
			)
		}
		try {
			const item = await memongoBridgeUpdateLifecycleItem({ handle, patch })
			if (!item) {
				return jsonError(c, 404, "NOT_FOUND", "memory not found")
			}
			return c.json(item)
		} catch (err) {
			// C-008: a patch whose merged entry tripped the injection classifier
			// is held in memory_quarantine for review; the canonical document is
			// unchanged. 202 Accepted (held), not an error — the disposition
			// travels in the body.
			const quarantined = err as {
				name?: string
				quarantineId?: string
				matchedPatterns?: string[]
			}
			if (err instanceof Error && err.name === "MemoryQuarantinedWriteError") {
				return c.json(
					{
						quarantined: true,
						quarantineId: quarantined.quarantineId,
						matchedPatterns: quarantined.matchedPatterns ?? [],
					},
					202,
				)
			}
			if (err instanceof Error && err.name === "MemoryLifecycleConflictError") {
				return jsonError(
					c,
					409,
					"MEMORY_LIFECYCLE_CONFLICT",
					"memory handle is stale or invalidated; fetch current state before retrying",
				)
			}
			if (isStructuredMemoryRevisionConflictError(err)) {
				return jsonError(
					c,
					409,
					"STRUCTURED_MEMORY_REVISION_CONFLICT",
					"structured memory revision conflict; fetch current state before retrying",
				)
			}
			return internalError(c, err, "LIFECYCLE_UPDATE_FAILED")
		}
	})

	v1.post("/lifecycle/delete", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const handle = readLifecycleHandle(body.handle)
		if (!handle) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"handle must be a valid structured/procedure stable handle",
			)
		}
		const identityError = await lifecycleHandleIdentityError(c, handle)
		if (identityError) {
			return jsonError(c, 403, "FORBIDDEN", identityError)
		}
		if (body.invalidatedBy !== undefined && !isRecord(body.invalidatedBy)) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"invalidatedBy must be an object when provided",
			)
		}
		try {
			const item = await memongoBridgeDeleteLifecycleItem({
				handle,
				...(isRecord(body.invalidatedBy)
					? { invalidatedBy: body.invalidatedBy }
					: {}),
			})
			if (!item) {
				return jsonError(c, 404, "NOT_FOUND", "memory not found")
			}
			return c.json(item)
		} catch (err) {
			if (err instanceof Error && err.name === "MemoryLifecycleConflictError") {
				return jsonError(
					c,
					409,
					"MEMORY_LIFECYCLE_CONFLICT",
					"memory handle is stale or invalidated; fetch current state before retrying",
				)
			}
			if (isStructuredMemoryRevisionConflictError(err)) {
				return jsonError(
					c,
					409,
					"STRUCTURED_MEMORY_REVISION_CONFLICT",
					"structured memory revision conflict; fetch current state before retrying",
				)
			}
			return internalError(c, err, "LIFECYCLE_DELETE_FAILED")
		}
	})

	v1.post("/forget", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const { request, error } = await readMemoryIdsRequest(c, body.ids)
		if (!request) {
			return jsonError(c, 400, "VALIDATION_ERROR", error)
		}
		const { token } = body
		if (token !== undefined && (typeof token !== "string" || !token)) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"token must be the token of a preview",
			)
		}
		try {
			return c.json(await memongoBridgeForget({ ...request, token }))
		} catch (err) {
			return memoryIdsError(c, err, "FORGET_FAILED")
		}
	})

	v1.post("/retract", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const { request, error } = await readMemoryIdsRequest(c, body.ids)
		if (!request) {
			return jsonError(c, 400, "VALIDATION_ERROR", error)
		}
		try {
			return c.json(await memongoBridgeRetract(request))
		} catch (err) {
			return memoryIdsError(c, err, "RETRACT_FAILED")
		}
	})

	v1.post("/lifecycle/history", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const handle = readLifecycleHandle(body.handle)
		if (!handle) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"handle must be a valid structured/procedure stable handle",
			)
		}
		const identityError = await lifecycleHandleIdentityError(c, handle)
		if (identityError) {
			return jsonError(c, 403, "FORBIDDEN", identityError)
		}
		if (
			body.limit !== undefined &&
			(typeof body.limit !== "number" || !Number.isFinite(body.limit))
		) {
			return jsonError(c, 400, "VALIDATION_ERROR", "limit must be a number")
		}
		const limit =
			typeof body.limit === "number"
				? Math.max(1, Math.min(MAX_HISTORY_LIMIT, Math.floor(body.limit)))
				: undefined
		try {
			const history = await memongoBridgeGetLifecycleHistory({
				handle,
				limit,
			})
			if (history.length === 0) {
				return jsonError(c, 404, "NOT_FOUND", "memory not found")
			}
			return c.json(history)
		} catch (err) {
			return internalError(c, err, "LIFECYCLE_HISTORY_FAILED")
		}
	})

	v1.post("/procedures/outcome", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const handle = readLifecycleHandle(body.handle)
		if (!handle || handle.family !== "procedure") {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"handle must be a valid procedure stable handle",
			)
		}
		const outcomeIdentityError = await lifecycleHandleIdentityError(c, handle)
		if (outcomeIdentityError) {
			return jsonError(c, 403, "FORBIDDEN", outcomeIdentityError)
		}
		if (typeof body.success !== "boolean") {
			return jsonError(c, 400, "VALIDATION_ERROR", "success must be a boolean")
		}
		if (body.note !== undefined && typeof body.note !== "string") {
			return jsonError(c, 400, "VALIDATION_ERROR", "note must be a string")
		}
		const actorRole = readActorRole(body.actorRole)
		if (actorRole === null) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"actorRole must be user|assistant|system when provided",
			)
		}
		try {
			const item = await memongoBridgeReportProcedureOutcome({
				handle,
				success: body.success,
				...(typeof body.note === "string" ? { note: body.note } : {}),
				...(actorRole ? { actorRole } : {}),
			})
			if (!item) {
				return jsonError(c, 404, "NOT_FOUND", "procedure not found")
			}
			return c.json(item)
		} catch (err) {
			return internalError(c, err, "PROCEDURE_OUTCOME_FAILED")
		}
	})

	v1.post("/memory/feedback", async (c) => {
		const body = (await readJsonBody(c)) as Record<string, unknown>
		const handle = readLifecycleHandle(body.handle)
		if (!handle || handle.family !== "structured") {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"handle must be a valid structured memory stable handle",
			)
		}
		const feedbackIdentityError = await lifecycleHandleIdentityError(c, handle)
		if (feedbackIdentityError) {
			return jsonError(c, 403, "FORBIDDEN", feedbackIdentityError)
		}
		const signal =
			body.signal === "confirm" ||
			body.signal === "correct" ||
			body.signal === "irrelevant"
				? body.signal
				: null
		if (!signal) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"signal must be confirm|correct|irrelevant",
			)
		}
		if (body.note !== undefined && typeof body.note !== "string") {
			return jsonError(c, 400, "VALIDATION_ERROR", "note must be a string")
		}
		const actorRole = readActorRole(body.actorRole)
		if (actorRole === null) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"actorRole must be user|assistant|system when provided",
			)
		}
		const patch =
			signal === "correct"
				? readStructuredLifecyclePatch(body.patch)
				: undefined
		if (signal === "correct" && (!patch || Object.keys(patch).length === 0)) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"patch must be a valid structured lifecycle patch for correct feedback",
			)
		}
		if (body.invalidatedBy !== undefined && !isRecord(body.invalidatedBy)) {
			return jsonError(
				c,
				400,
				"VALIDATION_ERROR",
				"invalidatedBy must be an object when provided",
			)
		}
		try {
			const item = await memongoBridgeApplyMemoryFeedback({
				handle,
				signal,
				...(patch ? { patch } : {}),
				...(typeof body.note === "string" ? { note: body.note } : {}),
				...(actorRole ? { actorRole } : {}),
				...(isRecord(body.invalidatedBy)
					? { invalidatedBy: body.invalidatedBy }
					: {}),
			})
			if (!item) {
				return jsonError(c, 404, "NOT_FOUND", "memory not found")
			}
			return c.json(item)
		} catch (err) {
			// C-008: a signal="correct" patch whose merged entry tripped the
			// injection classifier flows through updateStructuredMemoryByHandle
			// and is held for review — same disposition as /v1/lifecycle/update.
			const quarantined = err as {
				quarantineId?: string
				matchedPatterns?: string[]
			}
			if (err instanceof Error && err.name === "MemoryQuarantinedWriteError") {
				return c.json(
					{
						quarantined: true,
						quarantineId: quarantined.quarantineId,
						matchedPatterns: quarantined.matchedPatterns ?? [],
					},
					202,
				)
			}
			if (err instanceof Error && err.name === "MemoryLifecycleConflictError") {
				return jsonError(
					c,
					409,
					"MEMORY_LIFECYCLE_CONFLICT",
					"memory handle is stale or invalidated; fetch current state before retrying",
				)
			}
			if (isStructuredMemoryRevisionConflictError(err)) {
				return jsonError(
					c,
					409,
					"STRUCTURED_MEMORY_REVISION_CONFLICT",
					"structured memory revision conflict; fetch current state before retrying",
				)
			}
			return internalError(c, err, "MEMORY_FEEDBACK_FAILED")
		}
	})
}
