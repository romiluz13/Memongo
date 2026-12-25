import {
	isMemoryScopeValue,
	MEMORY_SCOPE_VALUES,
	type MemoryScopeValue,
	normalizeUserId,
	resolveUserIdentity,
	routeAcceptsUserId,
	UserIdentityError,
} from "@memongo/lib"
import type { Context } from "hono"

/**
 * The canonical set of scope values lives in the single contract source
 * (@memongo/lib contract — P2.2); this module re-exports it so request
 * resolution (pickScope), scoped-API-key policy validation, the OpenAPI
 * document, and the MCP/zod tool schemas all validate against ONE array, so
 * the authorization layer and the execution layer cannot disagree about
 * which scope strings are valid (issue #57 divergence class). A policy that
 * authorizes a non-canonical scope would let execution silently drop it and
 * a nested entry.scope smuggle survive — so policies are validated against
 * this set at config load and fail closed.
 */
export const VALID_SCOPE_VALUES = MEMORY_SCOPE_VALUES

export type ApiScope = MemoryScopeValue

export function isValidScope(value: string): value is ApiScope {
	return isMemoryScopeValue(value)
}

/**
 * Single source of truth for resolving tenant-scope fields (agentId, scope,
 * scopeRef) from a request. Issue #57: authorization and manager/partition
 * selection MUST resolve identity from the identical input, or a request can
 * pass auth under one identity while writing under another (e.g. a nested-only
 * agentId that auth reads but the route ignores, landing in the default
 * partition). Both the auth layer and the route layer call these helpers.
 */

export function isJsonContentType(header: string | undefined): boolean {
	return header?.split(";", 1)[0]?.trim().toLowerCase() === "application/json"
}

/** Query params overlaid by the JSON body (body wins), as the caller sent it. */
async function readRawInput(c: Context): Promise<Record<string, unknown>> {
	const query = c.req.query() as Record<string, unknown>
	if (c.req.method === "GET" || c.req.method === "HEAD") {
		return query
	}
	if (!isJsonContentType(c.req.header("Content-Type"))) {
		return query
	}
	// Use Hono's cached body parse (c.req.json()) rather than cloning the raw
	// stream: this helper runs both in auth middleware AND from route handlers
	// that have already consumed the body, and re-cloning a disturbed request
	// throws. c.req.json() caches, so repeated calls across layers are safe.
	const body = (await c.req.json().catch(() => ({}))) as unknown
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return query
	}
	return { ...query, ...(body as Record<string, unknown>) }
}

/**
 * The request input with any `userId` turned into the scope and scopeRef it
 * means. Authorization and routes both read this, so a key is checked against
 * the address that will be used. A `userId` that cannot be honoured leaves the
 * input as sent, and `userIdError` refuses the request.
 */
export async function resolveScopeInput(
	c: Context,
): Promise<Record<string, unknown>> {
	return bindUserId(await readRawInput(c), c.req.path).input
}

export async function userIdError(c: Context): Promise<string | undefined> {
	return bindUserId(await readRawInput(c), c.req.path).error
}

function bindUserId(
	input: Record<string, unknown>,
	path: string,
): { input: Record<string, unknown>; error?: string } {
	const named = scopeContainers(input)
		.map((container) => container.userId)
		.filter((value) => value !== undefined)
	if (named.length === 0) {
		return { input }
	}
	try {
		if (new Set(named.map(normalizeUserId)).size > 1) {
			throw new UserIdentityError("the request names more than one userId")
		}
		if (!routeAcceptsUserId(path)) {
			throw new UserIdentityError(
				`${path} has no scope, so it does not accept a userId`,
			)
		}
		const owner = resolveUserIdentity({
			userId: named[0],
			scope: resolveScopeField(input, "scope"),
			scopeRef:
				resolveScopeField(input, "scopeRef") ??
				resolveScopeField(input, "containerTag"),
		})
		return { input: { ...input, ...owner } }
	} catch (error) {
		if (!(error instanceof UserIdentityError)) {
			throw error
		}
		return { input, error: error.message }
	}
}

/**
 * A batch item's own `userId`, read against the scope and scopeRef it would
 * otherwise inherit from the request. Throws `UserIdentityError`.
 */
export function bindEventUserId(
	event: unknown,
	authorized: { scope?: string; scopeRef?: string },
): unknown {
	if (!event || typeof event !== "object" || Array.isArray(event)) {
		return event
	}
	const { userId, ...item } = event as Record<string, unknown>
	if (userId === undefined) {
		return event
	}
	const own = (field: "scope" | "scopeRef") =>
		resolveScopeField(item, field) ?? authorized[field]
	return {
		...item,
		...resolveUserIdentity({
			userId,
			scope: own("scope"),
			scopeRef: own("scopeRef"),
		}),
	}
}

function scopeContainers(
	input: Record<string, unknown>,
): Record<string, unknown>[] {
	return [input, input.handle, input.entry, input.memory, input.params].filter(
		(item): item is Record<string, unknown> =>
			!!item && typeof item === "object" && !Array.isArray(item),
	)
}

/**
 * Resolve a scope field from the merged input, searching the top-level object
 * and the common nested containers the API accepts. First non-empty string
 * wins, with top-level taking precedence over nested containers.
 */
export function resolveScopeField(
	input: Record<string, unknown>,
	field: string,
): string | undefined {
	for (const container of scopeContainers(input)) {
		const value = container[field]
		if (typeof value === "string" && value.trim()) {
			return value.trim()
		}
	}
	return undefined
}

/**
 * The authoritative agentId for a request — the SAME value the auth layer
 * validates. Manager/partition selection must use this, never a narrower read.
 */
export async function resolveRequestAgentId(
	c: Context,
): Promise<string | undefined> {
	return resolveScopeField(await resolveScopeInput(c), "agentId")
}
