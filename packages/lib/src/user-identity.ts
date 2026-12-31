/**
 * Whose memory a `userId` means. The client, the API and the middleware all
 * resolve it here. Published on its own subpath because the client runs in
 * browsers, so nothing imported here may need Node.
 */

import { isMemoryScopeValue } from "./contract.js"
import { MEMONGO_API_ROUTES } from "./contract-routes.js"

export class UserIdentityError extends TypeError {
	override name = "UserIdentityError"
}

/** A numeric id is taken only when it is exact; nothing else is guessed. */
export function normalizeUserId(value: unknown): string {
	if (typeof value === "number" && Number.isSafeInteger(value)) {
		return String(value)
	}
	// Lone surrogates all become the same character once stored.
	if (typeof value === "string" && !/\p{Surrogate}/u.test(value)) {
		const id = value.trim()
		if (id) return id
	}
	throw new UserIdentityError(
		"userId must be a non-blank string or an exact integer",
	)
}

export function userScopeRef(userId: string): string {
	return `user:${userId}`
}

/**
 * The owner a `userId` resolves to beside the scope and ref the caller named.
 * A shared scope is the caller's choice and the user is then only a label.
 * Anything else must be that user's own memory.
 */
export function resolveUserIdentity(input: {
	userId: unknown
	scope?: string
	scopeRef?: string
}): { scope?: string; scopeRef?: string } {
	const own = userScopeRef(normalizeUserId(input.userId))
	const scope = input.scope?.trim() || undefined
	const scopeRef = input.scopeRef?.trim() || undefined
	// Routes drop a scope they do not know, which would widen the request.
	if (scope !== undefined && !isMemoryScopeValue(scope)) {
		throw new UserIdentityError(
			"scope must be session|user|agent|workspace|tenant|global",
		)
	}
	const shared = scope !== undefined && scope !== "user"
	if (
		scopeRef !== undefined &&
		scopeRef !== own &&
		(!shared || scopeRef.startsWith("user:"))
	) {
		throw new UserIdentityError(
			"userId contradicts scopeRef (containerTag is read as scopeRef; use sessionId for a session label)",
		)
	}
	return shared ? { scope, scopeRef } : { scope: "user", scopeRef: own }
}

/** A route that reads no `userId` cannot be confined to one user. */
export function routeAcceptsUserId(path: string): boolean {
	return MEMONGO_API_ROUTES.some(
		(route) =>
			route.path === path &&
			[...route.requiredFields, ...route.optionalFields].includes("userId"),
	)
}
