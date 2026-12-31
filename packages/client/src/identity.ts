import {
	normalizeUserId,
	resolveUserIdentity,
	routeAcceptsUserId,
	UserIdentityError,
	userScopeRef,
} from "@memongo/lib/user-identity"

type Fields = Record<string, unknown>

/** These return no stored memory, so a pinned client may still make them. */
const HEALTH_PATHS = new Set([
	"/v1/status",
	"/v1/status/detailed",
	"/v1/stats",
	"/v1/probes/embedding",
	"/v1/probes/vector",
])

function asFields(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Fields)
		: undefined
}

function refuse(message: string): never {
	throw new UserIdentityError(message)
}

function firstText(containers: Fields[], key: string): string | undefined {
	for (const container of containers) {
		const value = container[key]
		if (typeof value === "string" && value.trim()) return value
	}
	return undefined
}

function address(userId: string, containers: Fields[], pinned: boolean) {
	if (pinned) {
		const own = userScopeRef(userId)
		for (const container of containers) {
			if (
				(container.scope !== undefined && container.scope !== "user") ||
				[container.scopeRef, container.containerTag].some(
					(ref) => ref !== undefined && ref !== own,
				)
			) {
				refuse(
					"this client is pinned to one user and reaches only their memory",
				)
			}
		}
	}
	const resolved = resolveUserIdentity({
		userId,
		scope: firstText(containers, "scope"),
		scopeRef:
			firstText(containers, "scopeRef") ??
			firstText(containers, "containerTag"),
	})
	return {
		...(resolved.scope ? { scope: resolved.scope } : {}),
		...(resolved.scopeRef ? { scopeRef: resolved.scopeRef } : {}),
	}
}

/** Any other path reads a workspace file that all of the agent's users share. */
const TENANT_LOCATOR =
	/^(?:(?:structured|entity|procedure|event|episode|relation|conversation|kb|reference):|(?:events|sessions)\/)/

/** A locator names its own tenant in its query string, as the engine reads it. */
function namesUser(relPath: unknown, userId: string): boolean {
	const path = String(relPath).trim()
	const query = new URLSearchParams(path.split("?", 2)[1] ?? "")
	return (
		TENANT_LOCATOR.test(path) &&
		query.get("scope") === "user" &&
		query.get("scopeRef") === userScopeRef(userId)
	)
}

/**
 * The request as it is sent: a `userId` becomes a scope and ref here, because
 * an older server ignores it. A pinned client refuses any other owner.
 */
export function bindUser(
	pin: string | undefined,
	path: string,
	body: Fields,
): Fields {
	// The one route whose userId names whose rows to delete, not who is asking,
	// so it is sent as a userId and never turned into an address.
	if (path === "/v1/admin/erase-user") {
		if (pin !== undefined) {
			refuse("this client is pinned to one user and cannot erase a user")
		}
		return { ...body, userId: normalizeUserId(body.userId) }
	}
	const handle = asFields(body.handle)
	const entry = asFields(body.entry)
	const events = Array.isArray(body.events)
		? (body.events as Fields[])
		: undefined
	const containers = [body, handle, entry].filter(
		(item): item is Fields => item !== undefined,
	)
	const named = [pin, ...containers.map((item) => item.userId)].filter(
		(value) => value !== undefined,
	)
	if (
		named.length === 0 &&
		!events?.some((event) => event.userId !== undefined)
	) {
		return body
	}
	const ids = new Set(named.map(normalizeUserId))
	if (ids.size > 1) refuse("the call names more than one user")
	const [userId] = ids
	const pinned = pin !== undefined
	// A handle carries the server's own agent id, so only its scope is checked.
	if (
		pinned &&
		[body, entry, ...(events ?? [])].some((item) => item?.agentId !== undefined)
	) {
		refuse("this client is pinned to one user and does not take an agentId")
	}
	const { userId: _userId, ...bound } = body
	// The server alone knows its default agent, so it checks the handle's.
	if (handle && userId !== undefined) bound.userId = userId
	if (pinned && HEALTH_PATHS.has(path)) return bound
	if (pinned && path === "/v1/import/conversations") {
		refuse(
			"a dataset file is shared workspace content, so a pinned client cannot import it",
		)
	}
	if (pinned && path === "/v1/read-file") {
		if (!namesUser(body.relPath, pin)) {
			refuse(
				`this client is pinned to one user: relPath must end with ?scope=user&scopeRef=${userScopeRef(pin)}`,
			)
		}
		return bound
	}
	if (!routeAcceptsUserId(path)) {
		refuse(`${path} has no scope, so it cannot be limited to one user`)
	}
	const top = userId === undefined ? {} : address(userId, containers, pinned)
	if (entry) {
		bound.entry = { ...entry, ...top }
	} else if (!handle) {
		Object.assign(bound, top)
	}
	if (events) {
		bound.events = events.map((event) => {
			const id =
				event.userId === undefined ? userId : normalizeUserId(event.userId)
			if (id === undefined) return event
			if (pinned && id !== pin) refuse("the call names more than one user")
			const { userId: _eventUserId, ...item } = event
			const owner = address(id, [event, top], pinned)
			if (
				(top.scope && owner.scope !== top.scope) ||
				(top.scopeRef && owner.scopeRef !== top.scopeRef)
			) {
				refuse("a batch item contradicts the call's userId")
			}
			return { ...item, ...owner }
		})
	}
	return bound
}
