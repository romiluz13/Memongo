import { captureAdmissionToken } from "./mongodb-erasure-epoch.js"
import { findRelationByLocatorId } from "./mongodb-graph.js"
import { listQuarantined } from "./mongodb-quarantine-review.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import {
	chunksCollection,
	entitiesCollection,
	episodesCollection,
	eventsCollection,
	kbCollection,
	proceduresCollection,
	structuredMemCollection,
} from "./mongodb-schema.js"
import { withFencedWrite } from "./mongodb-write-fence.js"
import type { MemoryScope } from "@memongo/lib"
import type { ClientSession, Document } from "mongodb"
import { buildUnexpiredClause } from "./mongodb-temporal.js"
import {
	requireTenantIdentity,
	type TenantIdentity,
} from "./mongodb-tenant-identity.js"
import type { MemoryEventRecord } from "./types.js"

/**
 * M2 T13 (#120): every locator that reads a tenant-owned document carries the
 * tenant in its query string (`?scope=...&scopeRef=...`). A locator without
 * the full identity is a typed failure, never a read across every scope of the
 * agent. The kb locator keeps its documented default identity (C-035) and the
 * bridge lane is confined to the workspace identity of the host.
 */
const TENANT_LOCATOR_PREFIXES = [
	"structured:",
	"entity:",
	"procedure:",
	"event:",
	"episode:",
	"relation:",
	"conversation:",
	"events/",
	"sessions/",
] as const

function isTenantLocator(rawPath: string): boolean {
	return TENANT_LOCATOR_PREFIXES.some((prefix) => rawPath.startsWith(prefix))
}

function locatorQuery(rawPath: string): URLSearchParams {
	return new URLSearchParams(rawPath.split("?", 2)[1] ?? "")
}

function requireLocatorTenant(
	agentId: string,
	rawPath: string,
): TenantIdentity {
	const query = locatorQuery(rawPath)
	return requireTenantIdentity("readFile", {
		agentId,
		scope: query.get("scope"),
		scopeRef: query.get("scopeRef"),
	})
}

/**
 * Read seam extracted from `mongodb-manager.ts` (P4.3): locator-based reads
 * (structured/entity/procedure/event/episode/relation/kb/conversation/bridge)
 * behind the `MongoDBManagerReadOps` collaborator the facade delegates to.
 */

/** Result shape shared by every locator read path. */
export type ManagerReadResult = {
	text: string
	path: string
	locator: string
	source: "structured" | "conversation" | "reference"
	sourceType: "structured" | "conversation" | "reference"
	type?: string
	key?: string
	title?: string | undefined
}

export class MongoDBManagerReadOps {
	constructor(private readonly host: MongoDBManagerHost) {}

	async readFile(params: {
		relPath: string
		from?: number
		lines?: number
	}): Promise<ManagerReadResult> {
		const rawPath = params.relPath.trim()
		if (!rawPath) {
			throw new Error("path required") // ordinary validation, before any gate work
		}
		if (isTenantLocator(rawPath)) {
			requireLocatorTenant(this.host.agentId, rawPath)
		}

		// M2 T10 (G2-69): an erasure conflict at admission or inside the fence
		// propagates as ErasureGateConflictError. A denied read is never an empty
		// miss, so a caller cannot mistake "erasure in progress" for "no such file".
		// A malformed gate or driver error fails closed the same way.
		const token = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		// One original token; no session passed → the fence owns exactly one
		// session/transaction level (mongodb-write-fence.ts:30-42); there is
		// no sessionless fallback.
		return withFencedWrite({
			db: this.host.db,
			prefix: this.host.prefix,
			token,
			fn: (session) => this.readLocator(rawPath, params, session),
		})
	}

	/**
	 * The pre-fence dispatch body, now always fenced: `session` is REQUIRED —
	 * every collection operation below runs inside the fence's transaction on
	 * that explicit session (driver rule, mongodb 7.6.0 lib/sessions.js:468:
	 * an operation inside withTransaction WITHOUT the session is NOT part of
	 * the transaction). Filters, sort, limits, normalization and every miss
	 * shape are unchanged from the unfenced reader.
	 */
	private async readLocator(
		rawPath: string,
		params: { from?: number; lines?: number },
		session: ClientSession,
	): Promise<ManagerReadResult> {
		if (rawPath.startsWith("structured:")) {
			const [basePath] = rawPath.split("?", 2)
			const [, type, ...keyParts] = basePath.split(":")
			const key = keyParts.join(":").trim()
			if (!type || !key) {
				throw new Error("path required")
			}
			const tenant = requireLocatorTenant(this.host.agentId, rawPath)
			const record = await structuredMemCollection(
				this.host.db,
				this.host.prefix,
			).findOne(
				{
					...tenant,
					type,
					key,
					// P4.4.1 (B1): an expired record reads as gone even before the
					// TTL sweep removes it.
					...buildUnexpiredClause(),
				},
				{ session },
			)
			if (!record) {
				return {
					text: "",
					path: rawPath,
					locator: rawPath,
					source: "structured" as const,
					sourceType: "structured" as const,
				}
			}
			await structuredMemCollection(this.host.db, this.host.prefix).updateOne(
				{ _id: record._id },
				{
					$set: { openedAt: new Date() },
					$inc: { openedCount: 1 },
				},
				{ session },
			)
			const text = [
				`type: ${String(record.type ?? type)}`,
				`key: ${String(record.key ?? key)}`,
				`value: ${String(record.value ?? "")}`,
				typeof record.revision === "number"
					? `revision: ${record.revision}`
					: null,
				typeof record.state === "string" ? `state: ${record.state}` : null,
				typeof record.salience === "string"
					? `salience: ${record.salience}`
					: null,
				typeof record.temporalScope === "string"
					? `temporalScope: ${record.temporalScope}`
					: null,
				record.validFrom instanceof Date
					? `validFrom: ${record.validFrom.toISOString()}`
					: null,
				record.validTo instanceof Date
					? `validTo: ${record.validTo.toISOString()}`
					: null,
				record.reviewAt instanceof Date
					? `reviewAt: ${record.reviewAt.toISOString()}`
					: null,
				record.lastConfirmedAt instanceof Date
					? `lastConfirmedAt: ${record.lastConfirmedAt.toISOString()}`
					: null,
				typeof record.reinforcementCount === "number"
					? `reinforcementCount: ${record.reinforcementCount}`
					: null,
				typeof record.sourceReliability === "number"
					? `sourceReliability: ${record.sourceReliability}`
					: null,
				typeof record.context === "string"
					? `context: ${record.context}`
					: null,
				Array.isArray(record.tags) && record.tags.length > 0
					? `tags: ${record.tags.join(", ")}`
					: null,
				Array.isArray(record.sourceEventIds) && record.sourceEventIds.length > 0
					? `sourceEventIds: ${record.sourceEventIds.join(", ")}`
					: null,
				record.provenance && typeof record.provenance === "object"
					? `provenance: ${JSON.stringify(record.provenance)}`
					: null,
				record.supersedes && typeof record.supersedes === "object"
					? `supersedes: ${JSON.stringify(record.supersedes)}`
					: null,
				record.invalidatedBy && typeof record.invalidatedBy === "object"
					? `invalidatedBy: ${JSON.stringify(record.invalidatedBy)}`
					: null,
				Array.isArray(record.conflictsWith) && record.conflictsWith.length > 0
					? `conflictsWith: ${JSON.stringify(record.conflictsWith)}`
					: null,
			]
				.filter(Boolean)
				.join("\n")
			return {
				text,
				path: rawPath,
				locator: rawPath,
				source: "structured" as const,
				sourceType: "structured" as const,
				type,
				key,
			}
		}

		if (rawPath.startsWith("entity:")) {
			const [basePath] = rawPath.split("?", 2)
			const entityId = basePath.slice("entity:".length).trim()
			if (!entityId) {
				throw new Error("path required")
			}
			const tenant = requireLocatorTenant(this.host.agentId, rawPath)
			const record = await entitiesCollection(
				this.host.db,
				this.host.prefix,
			).findOne(
				{
					...tenant,
					entityId,
				},
				{ session },
			)
			if (!record) {
				return {
					text: "",
					path: rawPath,
					locator: rawPath,
					source: "conversation" as const,
					sourceType: "conversation" as const,
				}
			}
			const text = [
				`entityId: ${String(record.entityId ?? entityId)}`,
				`name: ${String(record.name ?? "")}`,
				typeof record.type === "string" ? `type: ${record.type}` : null,
				Array.isArray(record.aliases) && record.aliases.length > 0
					? `aliases: ${record.aliases.join(", ")}`
					: null,
				Array.isArray(record.sourceEventIds) && record.sourceEventIds.length > 0
					? `sourceEventIds: ${record.sourceEventIds.join(", ")}`
					: null,
				record.metadata && typeof record.metadata === "object"
					? `metadata: ${JSON.stringify(record.metadata)}`
					: null,
				record.updatedAt instanceof Date
					? `updatedAt: ${record.updatedAt.toISOString()}`
					: null,
			]
				.filter(Boolean)
				.join("\n")
			return {
				text,
				path: rawPath,
				locator: rawPath,
				source: "conversation" as const,
				sourceType: "conversation" as const,
			}
		}

		if (rawPath.startsWith("procedure:")) {
			const [basePath] = rawPath.split("?", 2)
			const procedureId = basePath.slice("procedure:".length).trim()
			if (!procedureId) {
				throw new Error("path required")
			}
			const tenant = requireLocatorTenant(this.host.agentId, rawPath)
			const record = await proceduresCollection(
				this.host.db,
				this.host.prefix,
			).findOne(
				{
					...tenant,
					procedureId,
				},
				{ session },
			)
			if (!record) {
				return {
					text: "",
					path: rawPath,
					locator: rawPath,
					source: "structured" as const,
					sourceType: "structured" as const,
				}
			}
			await proceduresCollection(this.host.db, this.host.prefix).updateOne(
				{ _id: record._id },
				{
					$set: { openedAt: new Date() },
					$inc: { openedCount: 1 },
				},
				{ session },
			)
			const text = [
				`procedureId: ${String(record.procedureId ?? procedureId)}`,
				`name: ${String(record.name ?? "")}`,
				Array.isArray(record.intentTags) && record.intentTags.length > 0
					? `intentTags: ${record.intentTags.join(", ")}`
					: null,
				Array.isArray(record.triggerQueries) && record.triggerQueries.length > 0
					? `triggerQueries: ${record.triggerQueries.join(" | ")}`
					: null,
				Array.isArray(record.steps) && record.steps.length > 0
					? `steps:\n${record.steps.map((step: unknown, index: number) => `${index + 1}. ${String(step)}`).join("\n")}`
					: null,
				Array.isArray(record.successSignals) && record.successSignals.length > 0
					? `successSignals: ${record.successSignals.join(", ")}`
					: null,
				typeof record.state === "string" ? `state: ${record.state}` : null,
				typeof record.confidence === "number"
					? `confidence: ${record.confidence}`
					: null,
				typeof record.revision === "number"
					? `revision: ${record.revision}`
					: null,
				Array.isArray(record.sourceEventIds) && record.sourceEventIds.length > 0
					? `sourceEventIds: ${record.sourceEventIds.join(", ")}`
					: null,
				record.provenance && typeof record.provenance === "object"
					? `provenance: ${JSON.stringify(record.provenance)}`
					: null,
			]
				.filter(Boolean)
				.join("\n")
			return {
				text,
				path: rawPath,
				locator: rawPath,
				source: "structured" as const,
				sourceType: "structured" as const,
			}
		}

		if (rawPath.startsWith("event:")) {
			const eventId = rawPath.split("?", 2)[0].slice("event:".length).trim()
			if (!eventId) {
				throw new Error("path required")
			}
			return await this.host.readCanonicalEvent(eventId, rawPath, session)
		}

		if (rawPath.startsWith("episode:")) {
			const [basePath, queryString] = rawPath.split("?", 2)
			const episodeId = basePath.slice("episode:".length).trim()
			if (!episodeId) {
				throw new Error("path required")
			}
			const query = new URLSearchParams(queryString ?? "")
			const expand = query.get("expand")?.trim().toLowerCase()
			return await this.host.readEpisodeLocator({
				rawPath,
				episodeId,
				expandEvents: expand === "events" || expand === "full",
				session,
			})
		}

		if (rawPath.startsWith("relation:")) {
			const [basePath, queryString] = rawPath.split("?", 2)
			const relationId = basePath.slice("relation:".length).trim()
			if (!relationId) {
				throw new Error("path required")
			}
			const query = new URLSearchParams(queryString ?? "")
			const { scope, scopeRef } = requireLocatorTenant(
				this.host.agentId,
				rawPath,
			)
			// C-025: the locator is typed ("from-to-type"). A path carrying the
			// typed locator resolves without extra parameters; ?type= lets a
			// caller that holds only the bare pair disambiguate same-pair
			// relations of different types.
			const type = query.get("type")?.trim() || undefined
			const relation = await findRelationByLocatorId({
				db: this.host.db,
				prefix: this.host.prefix,
				agentId: this.host.agentId,
				scope,
				scopeRef,
				relationId,
				type,
				session,
			})
			if (!relation) {
				return {
					text: "",
					path: rawPath,
					locator: rawPath,
					source: "conversation" as const,
					sourceType: "conversation" as const,
				}
			}
			const text = [
				`type: ${String(relation.type ?? "")}`,
				`fromEntityId: ${String(relation.fromEntityId ?? "")}`,
				`toEntityId: ${String(relation.toEntityId ?? "")}`,
				typeof relation.state === "string" ? `state: ${relation.state}` : null,
				typeof relation.weight === "number"
					? `weight: ${relation.weight}`
					: null,
				typeof relation.confidence === "number"
					? `confidence: ${relation.confidence}`
					: null,
				relation.validFrom instanceof Date
					? `validFrom: ${relation.validFrom.toISOString()}`
					: null,
				relation.validTo instanceof Date
					? `validTo: ${relation.validTo.toISOString()}`
					: null,
				relation.reviewAt instanceof Date
					? `reviewAt: ${relation.reviewAt.toISOString()}`
					: null,
				relation.lastConfirmedAt instanceof Date
					? `lastConfirmedAt: ${relation.lastConfirmedAt.toISOString()}`
					: null,
				typeof relation.reinforcementCount === "number"
					? `reinforcementCount: ${relation.reinforcementCount}`
					: null,
				typeof relation.sourceReliability === "number"
					? `sourceReliability: ${relation.sourceReliability}`
					: null,
				Array.isArray(relation.sourceEventIds) &&
				relation.sourceEventIds.length > 0
					? `sourceEventIds: ${relation.sourceEventIds.join(", ")}`
					: null,
				relation.provenance && typeof relation.provenance === "object"
					? `provenance: ${JSON.stringify(relation.provenance)}`
					: null,
				relation.supersedes && typeof relation.supersedes === "object"
					? `supersedes: ${JSON.stringify(relation.supersedes)}`
					: null,
				relation.invalidatedBy && typeof relation.invalidatedBy === "object"
					? `invalidatedBy: ${JSON.stringify(relation.invalidatedBy)}`
					: null,
				relation.updatedAt instanceof Date
					? `updatedAt: ${relation.updatedAt.toISOString()}`
					: null,
			]
				.filter(Boolean)
				.join("\n")
			return {
				text,
				path: rawPath,
				locator: rawPath,
				source: "conversation" as const,
				sourceType: "conversation" as const,
			}
		}

		if (rawPath.startsWith("kb:") || rawPath.startsWith("reference:")) {
			const [basePath, queryString] = rawPath.split("?", 2)
			const kbPath = basePath.replace(/^kb:|^reference:/, "").trim()
			if (!kbPath) {
				throw new Error("path required")
			}
			// C-035: the kb locator is scoped to the caller's identity — the
			// same {agentId, scope, scopeRef} tags ingestToKB stamps on every
			// KB document. This was the only KB read (and the only MongoDB
			// query in the engine) with no tenant filter, so a path or title
			// match returned any tenant's document content. An explicit
			// `?scope=`/`?scopeRef=` on the path — the structured-path
			// convention — is the only way to read outside the default
			// identity (e.g. a global-corpus document the caller ingested);
			// unknown values fail closed (no document carries them).
			const query = new URLSearchParams(queryString ?? "")
			const { scope, scopeRef } = this.host.resolveSearchIdentity({
				scope: (query.get("scope")?.trim() || undefined) as
					| MemoryScope
					| undefined,
				scopeRef: query.get("scopeRef")?.trim() || undefined,
			})
			const record = await kbCollection(this.host.db, this.host.prefix).findOne(
				{
					agentId: this.host.agentId,
					scope,
					scopeRef,
					$or: [{ "source.path": kbPath }, { title: kbPath }],
				},
				{ sort: { updatedAt: -1, _id: 1 }, session },
			)
			if (!record) {
				return {
					text: "",
					path: rawPath,
					locator: rawPath,
					source: "reference" as const,
					sourceType: "reference" as const,
				}
			}
			return {
				text: typeof record.content === "string" ? record.content : "",
				path: rawPath,
				locator: rawPath,
				source: "reference" as const,
				sourceType: "reference" as const,
				title: typeof record.title === "string" ? record.title : undefined,
			}
		}

		if (
			rawPath.startsWith("conversation:") ||
			rawPath.startsWith("events/") ||
			rawPath.startsWith("sessions/")
		) {
			return await this.host.readConversationChunk(
				rawPath,
				params.from,
				params.lines,
				session,
			)
		}

		return await this.host.readBridgeChunk(
			rawPath,
			params.from,
			params.lines,
			session,
		)
	}

	/**
	 * Optional trailing `session`: the fenced readLocator path always passes
	 * the fence's session; direct legacy callers omit it and get today's
	 * unfenced behavior (named exclusion in the plan §8/§14). When omitted,
	 * the collection call shape stays exactly today's (no options argument).
	 */
	async readConversationChunk(
		rawPath: string,
		from?: number,
		lines?: number,
		session?: ClientSession,
	): Promise<ManagerReadResult> {
		const [locatorPath] = rawPath.split("?", 2)
		const tenant = requireLocatorTenant(this.host.agentId, rawPath)
		const identitySuffix = rawPath.slice(locatorPath.length)
		const normalizedPath = locatorPath.startsWith("conversation:")
			? locatorPath.slice("conversation:".length).trim()
			: locatorPath
		if (!normalizedPath) {
			throw new Error("path required")
		}
		const locator = `conversation:${normalizedPath}${identitySuffix}`
		const start = Math.max(1, from ?? 1)
		const count = Math.max(1, lines ?? Number.MAX_SAFE_INTEGER)
		const end = start + count - 1
		const docs = await chunksCollection(this.host.db, this.host.prefix)
			.find(
				{
					path: normalizedPath,
					source: { $in: ["sessions", "conversation"] },
					...tenant,
					// C-005: expired chunks (sweep lagging up to ~60s) are hidden
					// here; the events/ miss falls through to readCanonicalEvent,
					// which applies the same guard to the event document.
					$and: [
						...(from || lines
							? [
									{
										$or: [
											{ startLine: { $gte: start, $lte: end } },
											{ endLine: { $gte: start, $lte: end } },
											{ startLine: { $lte: start }, endLine: { $gte: end } },
										],
									},
								]
							: []),
						buildUnexpiredClause({ field: "expiresAt" }),
					],
				},
				...(session ? [{ session }] : []),
			)
			// oxlint-disable-next-line unicorn/no-array-sort -- MongoDB cursor .sort(), not Array
			.sort({ startLine: 1 })
			.toArray()
		if (docs.length === 0) {
			if (normalizedPath.startsWith("events/")) {
				const eventId = normalizedPath.slice("events/".length).trim()
				if (eventId) {
					return await this.host.readCanonicalEvent(eventId, locator, session)
				}
			}
			return {
				text: "",
				path: locator,
				locator,
				source: "conversation" as const,
				sourceType: "conversation" as const,
			}
		}
		return {
			text: docs
				.map((doc: Document) => (typeof doc.text === "string" ? doc.text : ""))
				.filter(Boolean)
				.join("\n"),
			path: locator,
			locator,
			source: "conversation" as const,
			sourceType: "conversation" as const,
		}
	}

	async getEvent(params: {
		eventId: string
		scope?: MemoryScope
		scopeRef?: string
		sessionKey?: string
	}): Promise<MemoryEventRecord | null> {
		const identity = this.host.resolveSearchIdentity({
			scope: params.scope,
			scopeRef: params.scopeRef,
			sessionKey: params.sessionKey,
		})
		const event = await this.findCanonicalEvent(params.eventId, identity)
		if (!event) {
			return null
		}
		return {
			eventId: String(event.eventId),
			role: typeof event.role === "string" ? event.role : "unknown-role",
			body: typeof event.body === "string" ? event.body : "",
			timestamp:
				event.timestamp instanceof Date ? event.timestamp.toISOString() : "",
			scope: identity.scope,
			scopeRef: identity.scopeRef,
			...(event.validAt instanceof Date
				? { validAt: event.validAt.toISOString() }
				: {}),
		}
	}

	private async findCanonicalEvent(
		eventId: string,
		identity: { scope: MemoryScope; scopeRef: string },
		session?: ClientSession,
	): Promise<Document | null> {
		return eventsCollection(this.host.db, this.host.prefix).findOne(
			{
				agentId: this.host.agentId,
				eventId,
				scope: identity.scope,
				scopeRef: identity.scopeRef,
				...buildUnexpiredClause(),
			},
			...(session ? [{ session }] : []),
		)
	}

	async readCanonicalEvent(
		eventId: string,
		rawPath: string,
		session?: ClientSession,
	): Promise<ManagerReadResult> {
		const tenant = requireLocatorTenant(this.host.agentId, rawPath)
		const event = await this.findCanonicalEvent(eventId, tenant, session)
		if (!event) {
			return {
				text: "",
				path: rawPath,
				locator: rawPath,
				source: "conversation" as const,
				sourceType: "conversation" as const,
			}
		}
		const role = typeof event.role === "string" ? event.role : "unknown-role"
		const body = typeof event.body === "string" ? event.body : ""
		const timestamp =
			event.timestamp instanceof Date
				? `timestamp: ${event.timestamp.toISOString()}\n`
				: ""
		return {
			text: `${timestamp}${role}: ${body}`.trim(),
			path: rawPath,
			locator: rawPath,
			source: "conversation" as const,
			sourceType: "conversation" as const,
			type: "event",
			key: eventId,
		}
	}

	async readBridgeChunk(
		rawPath: string,
		from?: number,
		lines?: number,
		session?: ClientSession,
	): Promise<ManagerReadResult> {
		const start = Math.max(1, from ?? 1)
		const count = Math.max(1, lines ?? Number.MAX_SAFE_INTEGER)
		const end = start + count - 1
		const docs = await chunksCollection(this.host.db, this.host.prefix)
			.find(
				{
					path: rawPath,
					source: { $in: ["conversation", "memory"] },
					agentId: this.host.agentId,
					scope: "workspace",
					scopeRef: this.host.workspaceScopeRef,
					// C-005: same unexpired guard as the conversation reader — the
					// bridge lane reads the same chunks collection.
					$and: [
						...(from || lines
							? [
									{
										$or: [
											{ startLine: { $gte: start, $lte: end } },
											{ endLine: { $gte: start, $lte: end } },
											{ startLine: { $lte: start }, endLine: { $gte: end } },
										],
									},
								]
							: []),
						buildUnexpiredClause({ field: "expiresAt" }),
					],
				},
				...(session ? [{ session }] : []),
			)
			// oxlint-disable-next-line unicorn/no-array-sort -- MongoDB cursor .sort(), not Array
			.sort({ startLine: 1 })
			.toArray()
		if (docs.length === 0) {
			return {
				text: "",
				path: rawPath,
				locator: rawPath,
				source: "reference" as const,
				sourceType: "reference" as const,
			}
		}
		return {
			text: docs
				.map((doc: Document) => (typeof doc.text === "string" ? doc.text : ""))
				.filter(Boolean)
				.join("\n"),
			path: rawPath,
			locator: rawPath,
			source: "reference" as const,
			sourceType: "reference" as const,
		}
	}

	async readEpisodeLocator(params: {
		rawPath: string
		episodeId: string
		expandEvents: boolean
		session?: ClientSession
	}): Promise<ManagerReadResult> {
		const { rawPath, episodeId, expandEvents, session } = params
		const tenant = requireLocatorTenant(this.host.agentId, rawPath)
		const episode = await episodesCollection(
			this.host.db,
			this.host.prefix,
		).findOne(
			{
				...tenant,
				episodeId,
				status: { $ne: "deleted" },
			},
			...(session ? [{ session }] : []),
		)
		if (!episode) {
			return {
				text: "",
				path: rawPath,
				locator: rawPath,
				source: "conversation" as const,
				sourceType: "conversation" as const,
			}
		}

		const sourceEventIds = Array.isArray(episode.sourceEventIds)
			? episode.sourceEventIds.filter(
					(value): value is string => typeof value === "string",
				)
			: Array.isArray(episode.eventIds)
				? episode.eventIds.filter(
						(value): value is string => typeof value === "string",
					)
				: []

		const lines = [
			`type: episode`,
			`episodeId: ${episodeId}`,
			typeof episode.type === "string" ? `episodeType: ${episode.type}` : null,
			typeof episode.title === "string" ? `title: ${episode.title}` : null,
			typeof episode.summary === "string"
				? `summary: ${episode.summary}`
				: null,
			episode.timeRange?.start instanceof Date
				? `timeRangeStart: ${episode.timeRange.start.toISOString()}`
				: null,
			episode.timeRange?.end instanceof Date
				? `timeRangeEnd: ${episode.timeRange.end.toISOString()}`
				: null,
			typeof episode.sourceEventCount === "number"
				? `sourceEventCount: ${episode.sourceEventCount}`
				: `sourceEventCount: ${sourceEventIds.length}`,
			sourceEventIds.length > 0 && !expandEvents
				? `expandLocator: episode:${episodeId}?expand=events&scope=${tenant.scope}&scopeRef=${encodeURIComponent(tenant.scopeRef)}`
				: null,
		].filter(Boolean)

		if (expandEvents && sourceEventIds.length > 0) {
			const events = await eventsCollection(this.host.db, this.host.prefix)
				.find(
					{
						...tenant,
						eventId: { $in: sourceEventIds },
						...buildUnexpiredClause(),
					},
					...(session ? [{ session }] : []),
				)
				.toArray()
			const eventOrder = new Map(
				sourceEventIds.map((value, index) => [value, index]),
			)
			events.sort((a, b) => {
				const left =
					eventOrder.get(String(a.eventId)) ?? Number.MAX_SAFE_INTEGER
				const right =
					eventOrder.get(String(b.eventId)) ?? Number.MAX_SAFE_INTEGER
				return left - right
			})

			if (events.length > 0) {
				lines.push("sourceEvents:")
				for (const event of events) {
					const timestamp =
						event.timestamp instanceof Date
							? event.timestamp.toISOString()
							: "unknown-time"
					const role =
						typeof event.role === "string" ? event.role : "unknown-role"
					const body = typeof event.body === "string" ? event.body : ""
					lines.push(`[${timestamp}] ${role}: ${body}`)
				}
			}
		}

		return {
			text: lines.join("\n"),
			path: rawPath,
			locator: rawPath,
			source: "conversation" as const,
			sourceType: "conversation" as const,
			title: typeof episode.title === "string" ? episode.title : undefined,
			type: "episode",
			key: episodeId,
		}
	}

	/**
	 * C-004 quarantine review: list this agent's review queue (and decided
	 * history), oldest first.
	 */
	async listQuarantined(params: {
		scope: MemoryScope
		scopeRef: string
		status?: import("./mongodb-quarantine-review.js").QuarantineStatus
		quarantineId?: string
		limit?: number
	}) {
		return listQuarantined({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			scope: params.scope,
			scopeRef: params.scopeRef,
			status: params.status,
			quarantineId: params.quarantineId,
			limit: params.limit,
		})
	}
}
