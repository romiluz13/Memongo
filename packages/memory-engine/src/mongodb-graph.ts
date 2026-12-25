import { createHash } from "node:crypto"
import {
	type ClientSession,
	type Collection,
	type Db,
	type Document,
	type MongoClient,
	MongoError,
} from "mongodb"
import { type MemoryScope, createSubsystemLogger } from "@memongo/lib"
import { isDuplicateKeyError } from "./internal.js"
import {
	type EntityExtractor,
	type ExtractedEntity as ExtractorExtractedEntity,
	RegexEntityExtractor,
	isAmbiguousPersonName,
} from "./mongodb-entity-extractor.js"
import { bestEffort, recordBestEffortFailure } from "./best-effort.js"
import { recordMutation } from "./mongodb-mutations.js"
import { recordProjectionRun } from "./mongodb-ops.js"
import type { EnrichmentProvider } from "./mongodb-llm-enrichment.js"
import {
	extractTypedRelations,
	type TypedRelationCandidate,
} from "./mongodb-relation-extraction.js"
import {
	entitiesCollection,
	entityLinksCollection,
	relationsCollection,
} from "./mongodb-schema.js"
import { resolveUserSearchMaxTimeMs } from "./mongodb-search-budget.js"
import { runSearchAggregateWithRetry } from "./mongodb-search.js"
import { resolveScopeRef } from "./mongodb-scope.js"
import {
	searchFailureLogFields,
	toTypedSearchError,
} from "./search-outcomes.js"
import { emitTelemetry } from "./mongodb-telemetry.js"
import { requireTenantIdentity } from "./mongodb-tenant-identity.js"
import {
	buildRelationLifecycleClause,
	mergeQueryClauses,
} from "./mongodb-temporal.js"
import {
	typedTransactionError,
	MAJORITY_TRANSACTION_OPTIONS,
} from "./mongodb-transactions.js"

const log = createSubsystemLogger("memory:mongodb:graph")

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EntityType =
	| "person"
	| "org"
	| "project"
	| "topic"
	| "feature"
	| "issue"
	| "document"
	| "custom"
	| "location"
	| "system"
	| "concept"

export type Entity = {
	entityId: string
	name: string
	type: EntityType
	aliases?: string[]
	agentId: string
	scope: MemoryScope
	scopeRef?: string
	metadata?: Record<string, unknown>
	sourceEventIds?: string[]
	confidenceSource?: "onboarding" | "learned" | "inferred"
	ambiguousFlags?: string[]
	mentionCount?: number
	wikiUrl?: string
	updatedAt: Date
}

export type RelationType =
	| "works_on"
	| "owns"
	| "depends_on"
	| "blocked_by"
	| "decided"
	| "mentioned_with"
	| "reported_by"
	| "related_to"

export type RelationState = "active" | "invalidated" | "conflicted"

export type Relation = {
	fromEntityId: string
	toEntityId: string
	type: RelationType
	weight?: number
	confidence?: number
	agentId: string
	scope: MemoryScope
	scopeRef?: string
	state?: RelationState
	metadata?: Record<string, unknown>
	provenance?: Record<string, unknown>
	sourceEventIds?: string[]
	sourceReliability?: number
	reinforcementCount?: number
	validFrom?: Date
	validTo?: Date
	reviewAt?: Date
	lastConfirmedAt?: Date
	supersedes?: Record<string, unknown>
	invalidatedBy?: Record<string, unknown>
	updatedAt: Date
}

export type EntityLinkType =
	| "confirmed_same"
	| "candidate_same"
	| "related_mention"
export type EntityLinkStatus = "active" | "rejected"

export type EntityLink = {
	linkId: string
	fromEntityId: string
	toEntityId: string
	linkType: EntityLinkType
	status: EntityLinkStatus
	confidence: number
	agentId: string
	scope: MemoryScope
	scopeRef?: string
	sourceEventIds?: string[]
	provenance?: Record<string, unknown>
	updatedAt: Date
}

export type GraphExpansionResult = {
	rootEntity: Entity
	connections: Array<{
		entity: Entity
		relation: Relation
		depth: number
		/**
		 * RET-05: resolved endpoints of the ACTUAL edge. `entity` is the
		 * neighbor (the endpoint that is not the root when the edge touches
		 * the root; the far endpoint on multi-hop edges), which made the old
		 * `${root} ${type} ${entity}` snippet render a false assertion for
		 * incoming and multi-hop edges. `fromEntity`/`toEntity` carry the
		 * real direction; both resolve to the root for root-touching edges,
		 * and are undefined only when an endpoint document is missing
		 * (dangling relation).
		 */
		fromEntity?: Entity
		toEntity?: Entity
	}>
}

function relationPriority(type: RelationType): number {
	switch (type) {
		case "works_on":
		case "owns":
		case "depends_on":
		case "blocked_by":
		case "decided":
		case "reported_by":
			return 3
		case "related_to":
			return 2
		default:
			return 1
	}
}

function relationRecency(value: unknown): number {
	return value instanceof Date ? value.getTime() : 0
}

function canonicalizeEntityPair(left: string, right: string) {
	return left <= right
		? { fromEntityId: left, toEntityId: right }
		: { fromEntityId: right, toEntityId: left }
}

function arraysEqual(
	left: string[] | undefined,
	right: string[] | undefined,
): boolean {
	const a = left ?? []
	const b = right ?? []
	return a.length === b.length && a.every((value, index) => value === b[index])
}

function hasProcessedSourceEvents(
	existing: Document,
	sourceEventIds: string[] | undefined,
): boolean {
	if (!sourceEventIds || sourceEventIds.length === 0) {
		return false
	}
	const existingIds = new Set(
		Array.isArray(existing.sourceEventIds)
			? existing.sourceEventIds.map((value) => String(value))
			: [],
	)
	return sourceEventIds.every((eventId) => existingIds.has(eventId))
}

// C-028: provenance unions grow by every re-mention forever on entities and
// relations. Keep the most recent N — mirrors MAX_SOURCE_EVENT_IDS in
// mongodb-structured-memory.ts (fleet audit P2-3) so every surface that
// accumulates sourceEventIds shares one bound and one eviction rule.
const MAX_SOURCE_EVENT_IDS = 200

function mergeSourceEventIds(
	existing: Document | null,
	sourceEventIds: string[],
): string[] {
	const merged = Array.from(
		new Set([
			...(existing && Array.isArray(existing.sourceEventIds)
				? existing.sourceEventIds.map((value) => String(value))
				: []),
			...sourceEventIds,
		]),
	)
	return merged.length > MAX_SOURCE_EVENT_IDS
		? merged.slice(merged.length - MAX_SOURCE_EVENT_IDS)
		: merged
}

function hasRelationChanged(existing: Document, relation: Relation): boolean {
	const effectiveState = relation.state ?? "active"
	const effectiveSourceReliability = inferRelationSourceReliability(relation)
	const existingSourceReliability =
		typeof existing.sourceReliability === "number"
			? existing.sourceReliability
			: Array.isArray(existing.sourceEventIds) &&
					existing.sourceEventIds.length > 0
				? 0.9
				: 0.8
	return (
		(typeof existing.weight === "number" ? existing.weight : undefined) !==
			relation.weight ||
		(typeof existing.confidence === "number"
			? existing.confidence
			: undefined) !== relation.confidence ||
		(typeof existing.state === "string"
			? (existing.state as RelationState)
			: "active") !== effectiveState ||
		existingSourceReliability !== effectiveSourceReliability ||
		JSON.stringify(existing.metadata ?? null) !==
			JSON.stringify(relation.metadata ?? null) ||
		JSON.stringify(existing.provenance ?? null) !==
			JSON.stringify(relation.provenance ?? null) ||
		!arraysEqual(
			Array.isArray(existing.sourceEventIds)
				? existing.sourceEventIds.map((value) => String(value))
				: undefined,
			relation.sourceEventIds,
		)
	)
}

function inferRelationSourceReliability(relation: Relation): number {
	if (typeof relation.sourceReliability === "number") {
		return relation.sourceReliability
	}
	if ((relation.sourceEventIds?.length ?? 0) > 0) {
		return 0.9
	}
	return 0.8
}

function inferRelationReviewAt(
	relation: Relation,
	now: Date,
): Date | undefined {
	if (relation.reviewAt) {
		return relation.reviewAt
	}
	if (relation.validTo) {
		return relation.validTo
	}
	if (relation.type === "owns") {
		return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
	}
	return undefined
}

function makeEntityLinkId(params: {
	fromEntityId: string
	toEntityId: string
	linkType: EntityLinkType
	agentId: string
	scope: MemoryScope
	scopeRef: string
}): string {
	return createHash("sha256")
		.update(
			`${params.agentId}:${params.scope}:${params.scopeRef}:${params.fromEntityId}:${params.toEntityId}:${params.linkType}`,
		)
		.digest("hex")
		.slice(0, 24)
}

function normalizeEntityNameTokens(value: string): string[] {
	return value
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.map((token) => token.trim())
		.filter((token) => token.length >= 3)
}

function inferEntityLinkType(
	left: ExtractedEntity,
	right: ExtractedEntity,
): {
	linkType: EntityLinkType
	confidence: number
	provenance?: Record<string, unknown>
} {
	const leftTokens = normalizeEntityNameTokens(left.name)
	const rightTokens = normalizeEntityNameTokens(right.name)
	const sharedTokens = leftTokens.filter((token) => rightTokens.includes(token))

	if (
		left.type === right.type &&
		left.type === "person" &&
		sharedTokens.length > 0 &&
		left.entityId !== right.entityId
	) {
		return {
			linkType: "candidate_same",
			confidence: 0.65,
			provenance: { heuristic: "shared-name-tokens", sharedTokens },
		}
	}

	return {
		linkType: "related_mention",
		confidence: 0.2,
		provenance: { heuristic: "co-mentioned" },
	}
}

// ---------------------------------------------------------------------------
// Upsert entity
// ---------------------------------------------------------------------------

export async function upsertEntity(params: {
	db: Db
	prefix: string
	entity: Entity
}): Promise<{ upserted: boolean }> {
	const { db, prefix, entity } = params
	try {
		const collection = entitiesCollection(db, prefix)

		const now = new Date()
		const scopeRef = resolveScopeRef({
			scope: entity.scope,
			scopeRef: entity.scopeRef,
			agentId: entity.agentId,
		})
		const setDoc: Document = {
			entityId: entity.entityId,
			name: entity.name,
			type: entity.type,
			agentId: entity.agentId,
			scope: entity.scope,
			scopeRef,
			updatedAt: now,
		}
		if (entity.aliases !== undefined) {
			setDoc.aliases = entity.aliases
		}
		if (entity.metadata !== undefined) {
			setDoc.metadata = entity.metadata
		}
		if (entity.wikiUrl !== undefined) {
			setDoc.wikiUrl = entity.wikiUrl
		}

		const filter = {
			entityId: entity.entityId,
			agentId: entity.agentId,
			scope: entity.scope,
			scopeRef,
		}

		// C-028: provenance is bounded on the entity surface too. $addToSet
		// alone would grow the union by every re-mention forever; merge in JS
		// with the same tail eviction as relations and structured memories and
		// $set the capped array (one extra findOne, only when the write
		// carries provenance).
		let existingForProvenance: Document | null = null
		if (entity.sourceEventIds !== undefined) {
			existingForProvenance = await collection.findOne(filter, {
				projection: { sourceEventIds: 1 },
			})
		}

		// Build accumulator operators for array/counter fields
		const addToSet: Document = {}
		if (entity.ambiguousFlags !== undefined) {
			addToSet.ambiguousFlags = { $each: entity.ambiguousFlags }
		}

		const result = await collection.updateOne(
			filter,
			{
				$set: {
					...setDoc,
					...(entity.sourceEventIds !== undefined
						? {
								sourceEventIds: mergeSourceEventIds(
									existingForProvenance,
									entity.sourceEventIds,
								),
							}
						: {}),
				},
				$inc: { mentionCount: 1 },
				$setOnInsert: {
					createdAt: now,
					...(entity.confidenceSource
						? { confidenceSource: entity.confidenceSource }
						: {}),
				},
				...(Object.keys(addToSet).length > 0 ? { $addToSet: addToSet } : {}),
			},
			{ upsert: true },
		)

		const upserted = result.upsertedCount > 0
		log.info(
			`entity ${upserted ? "created" : "updated"}: ${entity.entityId} name=${entity.name}`,
		)

		// Fire-and-forget: record mutation audit trail (non-blocking)
		void bestEffort("entity-audit", () =>
			recordMutation({
				db,
				prefix,
				mutation: {
					collectionName: "entities",
					documentId: entity.entityId,
					operation: upserted ? "create" : "update",
					agentId: entity.agentId,
					oldValue: null,
					newValue: setDoc,
					actorRole: "system",
				},
			}),
		)

		return { upserted }
	} catch (err) {
		log.error(
			`upsertEntity failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Upsert relation
// ---------------------------------------------------------------------------

export async function upsertRelation(params: {
	db: Db
	prefix: string
	relation: Relation
	client?: MongoClient
	session?: ClientSession
	eventReceiptIds?: string[]
}): Promise<{ upserted: boolean }> {
	const { db, prefix, relation } = params
	try {
		const collection = relationsCollection(db, prefix)
		const scopeRef = resolveScopeRef({
			scope: relation.scope,
			scopeRef: relation.scopeRef,
			agentId: relation.agentId,
		})
		const identityFilter = {
			fromEntityId: relation.fromEntityId,
			toEntityId: relation.toEntityId,
			type: relation.type,
			agentId: relation.agentId,
			scope: relation.scope,
			scopeRef,
		}
		type PersistOutcome = {
			upserted: boolean
			changed: boolean
			setDoc: Document
			existing: Document | null
		}
		const persist = async (
			session?: ClientSession,
		): Promise<PersistOutcome> => {
			const existing = session
				? await collection.findOne(identityFilter, { session })
				: await collection.findOne(identityFilter)
			// If the SAME sourceEventIds (or eventReceiptIds) have already been
			// processed, skip ONLY the destructive `owns` invalidation side effect —
			// NOT the hasRelationChanged path, so weight/confidence/state/metadata
			// updates still apply when the same event re-arrives with changed fields.
			const alreadyProcessed =
				existing &&
				(hasProcessedSourceEvents(existing, params.eventReceiptIds) ||
					hasProcessedSourceEvents(existing, relation.sourceEventIds))

			const now = new Date()
			const state = relation.state ?? "active"
			const sourceReliability = inferRelationSourceReliability(relation)
			const lastConfirmedAt = relation.lastConfirmedAt ?? now
			const reviewAt = inferRelationReviewAt(relation, now)
			const setDoc: Document = {
				fromEntityId: relation.fromEntityId,
				toEntityId: relation.toEntityId,
				// P3.8: denormalized locator id so readFile's relation locator
				// resolves with one findOne instead of scanning up to 50
				// relations and JS-matching the pair.
				// C-025: the locator incorporates the relation type
				// ("from-to-type"). The untyped "from-to" form collided when two
				// relations between the same entities carried different types;
				// findRelationByLocatorId keeps resolving legacy documents until
				// migrateRelationLocatorIds rewrites them.
				relationId: `${relation.fromEntityId}-${relation.toEntityId}-${relation.type}`,
				type: relation.type,
				agentId: relation.agentId,
				scope: relation.scope,
				scopeRef,
				state,
				sourceReliability,
				lastConfirmedAt,
				updatedAt: now,
			}
			if (relation.weight !== undefined) setDoc.weight = relation.weight
			if (relation.confidence !== undefined) {
				setDoc.confidence = relation.confidence
			}
			if (relation.metadata !== undefined) setDoc.metadata = relation.metadata
			if (relation.provenance !== undefined) {
				setDoc.provenance = relation.provenance
			}
			if (relation.sourceEventIds !== undefined) {
				setDoc.sourceEventIds = mergeSourceEventIds(
					existing,
					relation.sourceEventIds,
				)
			}
			if (reviewAt !== undefined) setDoc.reviewAt = reviewAt

			let invalidatedRelationCount = 0
			if (relation.type === "owns" && state === "active" && !alreadyProcessed) {
				const filter = {
					agentId: relation.agentId,
					scope: relation.scope,
					scopeRef,
					type: relation.type,
					toEntityId: relation.toEntityId,
					fromEntityId: { $ne: relation.fromEntityId },
					state: { $ne: "invalidated" },
				}
				// C-027: the invalidated relation's validity ends where the
				// superseding relation's validity begins — its validFrom, with a
				// now fallback — not at the moment the write happened to run.
				// invalidatedBy.at is stored as a Date (BSON date) like every
				// other timestamp in the document, not an ISO string.
				const supersedingValidFrom = relation.validFrom ?? now
				const update = {
					$set: {
						state: "invalidated",
						validTo: supersedingValidFrom,
						updatedAt: now,
						invalidatedBy: {
							fromEntityId: relation.fromEntityId,
							toEntityId: relation.toEntityId,
							type: relation.type,
							at: now,
							reason: "exclusive-relation-replaced",
						},
					},
				}
				const invalidation = session
					? await collection.updateMany(filter, update, { session })
					: await collection.updateMany(filter, update)
				invalidatedRelationCount = invalidation.modifiedCount
			}

			let update: Document
			if (!existing) {
				setDoc.validFrom = relation.validFrom ?? now
				setDoc.reinforcementCount = relation.reinforcementCount ?? 1
				if (invalidatedRelationCount > 0) {
					setDoc.supersedes = {
						type: relation.type,
						toEntityId: relation.toEntityId,
						invalidatedRelationCount,
					}
				}
				update = { $set: setDoc, $setOnInsert: { createdAt: now } }
			} else if (alreadyProcessed) {
				// Same sourceEventIds already processed: skip the destructive owns
				// invalidation, but still apply field updates (weight/confidence/state/
				// metadata) and bump reinforcement, so re-emits with changed fields
				// are not silently dropped.
				const currentValidFrom =
					existing.validFrom instanceof Date
						? existing.validFrom
						: existing.createdAt instanceof Date
							? existing.createdAt
							: now
				// No $inc here: this event was already applied to this relation, so
				// re-applying it is a replay, not new reinforcement. Incrementing
				// would also make concurrent writers of the SAME event each add one
				// (withTransaction re-runs this callback after a WriteConflict).
				update = {
					$set: {
						...setDoc,
						validFrom: currentValidFrom,
						lastConfirmedAt: now,
					},
				}
			} else if (!hasRelationChanged(existing, relation)) {
				const currentValidFrom =
					existing.validFrom instanceof Date
						? existing.validFrom
						: existing.createdAt instanceof Date
							? existing.createdAt
							: now
				update = {
					$set: {
						...setDoc,
						validFrom: currentValidFrom,
						lastConfirmedAt: now,
					},
					$inc: { reinforcementCount: 1 },
				}
			} else {
				setDoc.validFrom = now
				setDoc.reinforcementCount = relation.reinforcementCount ?? 1
				setDoc.supersedes = {
					type: String(existing.type ?? relation.type),
					fromEntityId: String(existing.fromEntityId ?? relation.fromEntityId),
					toEntityId: String(existing.toEntityId ?? relation.toEntityId),
					updatedAt:
						existing.updatedAt instanceof Date
							? existing.updatedAt.toISOString()
							: undefined,
				}
				if (invalidatedRelationCount > 0) {
					setDoc.supersedes = {
						...(setDoc.supersedes as Record<string, unknown>),
						invalidatedRelationCount,
					}
				}
				update = { $set: setDoc, $setOnInsert: { createdAt: now } }
			}

			const result = await collection.updateOne(identityFilter, update, {
				upsert: true,
				...(session ? { session } : {}),
			})
			return {
				upserted: result.upsertedCount > 0,
				changed: true,
				setDoc,
				existing,
			}
		}

		const client = params.client
		const outcome = params.session
			? await persist(params.session)
			: client
				? await (async () => {
						const session = client.startSession()
						try {
							let result: PersistOutcome | undefined
							await session.withTransaction(async () => {
								result = await persist(session)
							}, MAJORITY_TRANSACTION_OPTIONS)
							return (
								result ?? {
									upserted: false,
									changed: false,
									setDoc: {},
									existing: null,
								}
							)
						} catch (err) {
							throw typedTransactionError(err)
						} finally {
							await session.endSession()
						}
					})()
				: await persist()

		if (!outcome.changed) return { upserted: false }
		const upserted = outcome.upserted
		log.info(
			`relation ${upserted ? "created" : "updated"}: ${relation.fromEntityId} -[${relation.type}]-> ${relation.toEntityId}`,
		)

		const audit = recordMutation({
			db,
			prefix,
			...(params.session ? { session: params.session } : {}),
			mutation: {
				collectionName: "relations",
				documentId: `${relation.fromEntityId}:${relation.toEntityId}`,
				operation: upserted ? "create" : "update",
				agentId: relation.agentId,
				oldValue: outcome.existing,
				newValue: outcome.setDoc,
				actorRole: "system",
			},
		})
		if (params.session) {
			await audit
		} else {
			void bestEffort("relation-audit", () => audit)
		}

		return { upserted }
	} catch (err) {
		log.error(
			`upsertRelation failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Upsert entity link
// ---------------------------------------------------------------------------

export async function upsertEntityLink(params: {
	db: Db
	prefix: string
	link: Omit<EntityLink, "linkId" | "updatedAt" | "scopeRef"> & {
		linkId?: string
		updatedAt?: Date
		scopeRef?: string
	}
}): Promise<{ upserted: boolean; linkId: string }> {
	const { db, prefix, link } = params
	try {
		const collection = entityLinksCollection(db, prefix)
		const scopeRef = resolveScopeRef({
			scope: link.scope,
			scopeRef: link.scopeRef,
			agentId: link.agentId,
		})
		const pair = canonicalizeEntityPair(link.fromEntityId, link.toEntityId)
		const linkId =
			link.linkId ??
			makeEntityLinkId({
				...pair,
				linkType: link.linkType,
				agentId: link.agentId,
				scope: link.scope,
				scopeRef,
			})
		const now = link.updatedAt ?? new Date()
		const setDoc: Document = {
			linkId,
			...pair,
			linkType: link.linkType,
			status: link.status,
			confidence: link.confidence,
			agentId: link.agentId,
			scope: link.scope,
			scopeRef,
			updatedAt: now,
		}
		if (link.sourceEventIds !== undefined) {
			setDoc.sourceEventIds = link.sourceEventIds
		}
		if (link.provenance !== undefined) {
			setDoc.provenance = link.provenance
		}

		const result = await collection.updateOne(
			{
				agentId: link.agentId,
				scope: link.scope,
				scopeRef,
				fromEntityId: pair.fromEntityId,
				toEntityId: pair.toEntityId,
				linkType: link.linkType,
			},
			{ $set: setDoc, $setOnInsert: { createdAt: now } },
			{ upsert: true },
		)

		return { upserted: result.upsertedCount > 0, linkId }
	} catch (err) {
		log.error(
			`upsertEntityLink failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

export async function setEntityLinkStatus(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	fromEntityId: string
	toEntityId: string
	linkType: EntityLinkType
	scopeRef: string
	status: EntityLinkStatus
}): Promise<boolean> {
	const { db, prefix, linkType, status } = params
	const { agentId, scope, scopeRef } = requireTenantIdentity(
		"setEntityLinkStatus",
		params,
	)
	const collection = entityLinksCollection(db, prefix)
	const pair = canonicalizeEntityPair(params.fromEntityId, params.toEntityId)
	const result = await collection.updateOne(
		{
			agentId,
			scope,
			scopeRef,
			fromEntityId: pair.fromEntityId,
			toEntityId: pair.toEntityId,
			linkType,
		},
		{ $set: { status, updatedAt: new Date() } },
	)
	return result.matchedCount > 0
}

export async function getEntityLinks(params: {
	db: Db
	prefix: string
	agentId: string
	entityId: string
	scope: MemoryScope
	scopeRef: string
	status?: EntityLinkStatus
	linkTypes?: EntityLinkType[]
	limit?: number
}): Promise<EntityLink[]> {
	const { db, prefix, entityId, status, linkTypes, limit } = params
	const { agentId, scope, scopeRef } = requireTenantIdentity(
		"getEntityLinks",
		params,
	)
	const collection = entityLinksCollection(db, prefix)
	const filter: Document = {
		agentId,
		scope,
		scopeRef,
		$or: [{ fromEntityId: entityId }, { toEntityId: entityId }],
	}
	if (status) {
		filter.status = status
	}
	if (linkTypes && linkTypes.length > 0) {
		filter.linkType = { $in: linkTypes }
	}

	const docs = await collection
		.find(filter)
		// MongoDB FindCursor.sort — not Array#sort (unicorn false positive).
		// oxlint-disable-next-line unicorn/no-array-sort
		.sort({ confidence: -1, updatedAt: -1 })
		.limit(limit ?? 50)
		.toArray()
	return docs as unknown as EntityLink[]
}

// ---------------------------------------------------------------------------
// Find entities by exact name or alias ($search equals)
// ---------------------------------------------------------------------------

/** The Search index that serves entity exact-name and prefix lookups. */
const ENTITY_SEARCH_INDEX = "entity_autocomplete"

/**
 * Exact entity name or alias lookup: `$search` `equals` on the `name` and
 * `aliases` token fields, which the manifest indexes with the lowercase
 * normalizer. The match is the full value, case-insensitive; a partial or
 * mid-word substring does not match.
 *
 * The Search stage only selects candidates: owner and scope are checked again
 * on the hydrated document before the limit. A Search failure is a typed
 * failure, never a different lookup.
 */
export async function findEntitiesByName(params: {
	db: Db
	prefix: string
	query: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	limit?: number
}): Promise<Entity[]> {
	const { db, prefix, limit } = params
	const tenant: Document = requireTenantIdentity("findEntitiesByName", params)
	const name = params.query.trim()
	if (!name) {
		return []
	}
	try {
		const collection = entitiesCollection(db, prefix)
		const pipeline: Document[] = [
			{
				$search: {
					index: ENTITY_SEARCH_INDEX,
					compound: {
						should: [
							{ equals: { path: "name", value: name } },
							{ equals: { path: "aliases", value: name } },
						],
						minimumShouldMatch: 1,
						filter: Object.entries(tenant).map(([path, value]) => ({
							equals: { path, value },
						})),
					},
				},
			},
			// The compound filter runs against the indexed copy, which can lag
			// the latest write.
			{ $match: tenant },
			{ $sort: { updatedAt: -1 } },
			{ $limit: limit ?? 50 },
		]
		const docs = await collection
			.aggregate(pipeline, { maxTimeMS: resolveUserSearchMaxTimeMs() })
			.toArray()
		return docs as unknown as Entity[]
	} catch (err) {
		const typed = toTypedSearchError(err, "entity-lookup")
		log.warn("findEntitiesByName $search failed", searchFailureLogFields(typed))
		throw typed
	}
}

// ---------------------------------------------------------------------------
// Get entities by type
// ---------------------------------------------------------------------------

export async function getEntitiesByType(params: {
	db: Db
	prefix: string
	type: EntityType
	agentId: string
	scope: MemoryScope
	scopeRef: string
	limit?: number
}): Promise<Entity[]> {
	const { db, prefix, type, limit } = params
	const { agentId, scope, scopeRef } = requireTenantIdentity(
		"getEntitiesByType",
		params,
	)
	try {
		const collection = entitiesCollection(db, prefix)

		const docs = await collection
			.find({ agentId, scope, scopeRef, type })
			// oxlint-disable-next-line unicorn/no-array-sort -- MongoDB cursor .sort(), not Array
			.sort({ updatedAt: -1 })
			.limit(limit ?? 50)
			.toArray()

		return docs as unknown as Entity[]
	} catch (err) {
		log.error(
			`getEntitiesByType failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Graph expansion using $graphLookup
// NOTE: Traversal is outbound-only (fromEntityId -> toEntityId). The
// $graphLookup follows toEntityId -> fromEntityId edges, meaning it walks
// forward through the directed relation graph. Bidirectional expansion
// (also following toEntityId -> toEntityId reverse edges) can be added in
// a future phase if needed.
// ---------------------------------------------------------------------------

export async function expandGraph(params: {
	db: Db
	prefix: string
	entityId: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	maxDepth?: number
	bidirectional?: boolean
	maxConnections?: number
	asOf?: Date
}): Promise<GraphExpansionResult | null> {
	const {
		db,
		prefix,
		entityId,
		maxDepth,
		bidirectional,
		maxConnections,
		asOf,
	} = params
	const { agentId, scope, scopeRef } = requireTenantIdentity(
		"expandGraph",
		params,
	)
	const graphStart = Date.now()
	try {
		const entCol = entitiesCollection(db, prefix)
		const relCol = relationsCollection(db, prefix)

		// 1. Find root entity
		const rootEntity = (await entCol.findOne({
			entityId,
			agentId,
			scope,
			scopeRef,
		})) as unknown as Entity | null
		if (!rootEntity) {
			return null
		}

		const graphLookupDepth = Math.max(0, (maxDepth ?? 2) - 1)
		const connectionLimit = maxConnections ?? 100
		const directRelationLimit = Math.max(1, connectionLimit)
		const relationTraversalClause = buildRelationLifecycleClause({ asOf })

		// 3. Collect all unique relations with their depths
		// Direct relations are depth 0, transitive relations come from $graphLookup
		const relationsByKey = new Map<
			string,
			{ relation: Document; depth: number }
		>()

		function collectRelations(rels: Document[]): void {
			for (const directRel of rels) {
				const key = `${directRel.fromEntityId}:${directRel.toEntityId}:${directRel.type}`
				const existing = relationsByKey.get(key)
				if (!existing || existing.depth > 0) {
					relationsByKey.set(key, { relation: directRel, depth: 0 })
				}
				// Process transitive relations from $graphLookup
				const transitive = (directRel.transitiveRelations ?? []) as Document[]
				for (const transRel of transitive) {
					const tKey = `${transRel.fromEntityId}:${transRel.toEntityId}:${transRel.type}`
					const depth = ((transRel.depth as number) ?? 0) + 1
					const existing = relationsByKey.get(tKey)
					if (!existing || depth < existing.depth) {
						relationsByKey.set(tKey, { relation: transRel, depth })
					}
				}
			}
		}

		if (bidirectional) {
			// 2b. Run forward + reverse as two SEPARATE aggregations (not $facet).
			// $facet has a 100MB per-branch limit with no spill to disk; a large
			// graph can exceed that and abort the whole aggregation. Separate
			// aggregations can spill to disk, bounding memory per branch.
			const forwardPipeline: Document[] = [
				{
					$match: mergeQueryClauses(
						{
							fromEntityId: entityId,
							agentId,
							scope,
							scopeRef,
						},
						relationTraversalClause,
					),
				},
				{ $limit: directRelationLimit },
				{
					$graphLookup: {
						from: `${prefix}relations`,
						startWith: "$toEntityId",
						connectFromField: "toEntityId",
						connectToField: "fromEntityId",
						as: "transitiveRelations",
						maxDepth: graphLookupDepth,
						depthField: "depth",
						restrictSearchWithMatch: mergeQueryClauses(
							{
								agentId,
								scope,
								scopeRef,
							},
							relationTraversalClause,
						),
					},
				},
			]

			const reversePipeline: Document[] = [
				{
					$match: mergeQueryClauses(
						{
							toEntityId: entityId,
							agentId,
							scope,
							scopeRef,
						},
						relationTraversalClause,
					),
				},
				{ $limit: directRelationLimit },
				{
					$graphLookup: {
						from: `${prefix}relations`,
						startWith: "$fromEntityId",
						connectFromField: "fromEntityId",
						connectToField: "toEntityId",
						as: "transitiveRelations",
						maxDepth: graphLookupDepth,
						depthField: "depth",
						restrictSearchWithMatch: mergeQueryClauses(
							{
								agentId,
								scope,
								scopeRef,
							},
							relationTraversalClause,
						),
					},
				},
			]

			const [forwardRels, reverseRels] = await Promise.all([
				relCol.aggregate(forwardPipeline).toArray(),
				relCol.aggregate(reversePipeline).toArray(),
			])
			collectRelations(forwardRels as Document[])
			collectRelations(reverseRels as Document[])
		} else {
			// 2a. Outbound-only pipeline (original behavior)
			const relPipeline: Document[] = [
				{
					$match: mergeQueryClauses(
						{
							fromEntityId: entityId,
							agentId,
							scope,
							scopeRef,
						},
						relationTraversalClause,
					),
				},
				{ $limit: directRelationLimit },
				{
					$graphLookup: {
						from: `${prefix}relations`,
						startWith: "$toEntityId",
						connectFromField: "toEntityId",
						connectToField: "fromEntityId",
						as: "transitiveRelations",
						maxDepth: graphLookupDepth,
						depthField: "depth",
						restrictSearchWithMatch: mergeQueryClauses(
							{
								agentId,
								scope,
								scopeRef,
							},
							relationTraversalClause,
						),
					},
				},
			]

			const relResults = await relCol.aggregate(relPipeline).toArray()
			collectRelations(relResults)
		}

		// 4. Collect all connected entity IDs
		const connectedEntityIds = new Set<string>()
		const entries = Array.from(relationsByKey.values())
		for (const { relation } of entries) {
			if (relation.toEntityId !== entityId) {
				connectedEntityIds.add(relation.toEntityId as string)
			}
			if (relation.fromEntityId !== entityId) {
				connectedEntityIds.add(relation.fromEntityId as string)
			}
		}

		// 5. Look up connected entity details (scoped by agentId)
		const entityMap = new Map<string, Entity>()
		if (connectedEntityIds.size > 0) {
			const entityDocs = await entCol
				.find({
					entityId: { $in: Array.from(connectedEntityIds) },
					agentId,
					scope,
					scopeRef,
				})
				.toArray()
			for (const doc of entityDocs) {
				entityMap.set(doc.entityId as string, doc as unknown as Entity)
			}
		}

		// 6. Build connections array
		const connections: GraphExpansionResult["connections"] = []
		for (const { relation, depth } of entries) {
			const targetEntityId =
				relation.toEntityId === entityId
					? (relation.fromEntityId as string)
					: (relation.toEntityId as string)
			const targetEntity = entityMap.get(targetEntityId)
			if (targetEntity) {
				connections.push({
					entity: targetEntity,
					relation: relation as unknown as Relation,
					depth,
					// RET-05: resolve both endpoints so consumers can render the
					// actual edge instead of assuming root→neighbor. Root-touching
					// endpoints resolve to rootEntity; multi-hop endpoints come
					// from entityMap; dangling endpoints stay undefined.
					...(relation.fromEntityId === entityId
						? { fromEntity: rootEntity }
						: entityMap.has(relation.fromEntityId as string)
							? { fromEntity: entityMap.get(relation.fromEntityId as string) }
							: {}),
					...(relation.toEntityId === entityId
						? { toEntity: rootEntity }
						: entityMap.has(relation.toEntityId as string)
							? { toEntity: entityMap.get(relation.toEntityId as string) }
							: {}),
				})
			}
		}

		connections.sort((a, b) => {
			if (a.depth !== b.depth) {
				return a.depth - b.depth
			}
			const priorityDiff =
				relationPriority(b.relation.type) - relationPriority(a.relation.type)
			if (priorityDiff !== 0) {
				return priorityDiff
			}
			const weightDiff = (b.relation.weight ?? 0) - (a.relation.weight ?? 0)
			if (weightDiff !== 0) {
				return weightDiff
			}
			const recencyDiff =
				relationRecency(b.relation.updatedAt) -
				relationRecency(a.relation.updatedAt)
			if (recencyDiff !== 0) {
				return recencyDiff
			}
			return a.entity.name.localeCompare(b.entity.name)
		})

		// 7. Apply maxConnections limit
		const limitedConnections = connections.slice(0, connectionLimit)
		if (connections.length > connectionLimit) {
			log.warn(
				`expandGraph: truncated ${connections.length} connections to maxConnections=${connectionLimit} for entity=${entityId}`,
			)
		}

		emitTelemetry(db, prefix, {
			meta: { agentId, operation: "graph-expansion" },
			durationMs: Date.now() - graphStart,
			ok: true,
			resultCount: limitedConnections.length,
		})

		return { rootEntity, connections: limitedConnections }
	} catch (err) {
		log.error(
			`expandGraph failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Delete entity (cascade delete relations)
// ---------------------------------------------------------------------------

export async function deleteEntity(params: {
	db: Db
	prefix: string
	entityId: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
}): Promise<{
	deletedEntity: boolean
	deletedRelations: number
	/** C-024: entity_links removed alongside the entity (from/to either side). */
	deletedEntityLinks: number
}> {
	const { db, prefix, entityId } = params
	const tenant = requireTenantIdentity("deleteEntity", params)
	try {
		const entCol = entitiesCollection(db, prefix)
		const relCol = relationsCollection(db, prefix)
		const linkCol = entityLinksCollection(db, prefix)

		// Delete the entity inside its tenant (agent, scope, scopeRef)
		const entityResult = await entCol.deleteOne({ entityId, ...tenant })

		// Cascade delete the relations of this entity in the same tenant
		const relResult = await relCol.deleteMany({
			$or: [{ fromEntityId: entityId }, { toEntityId: entityId }],
			...tenant,
		})

		// C-024: cascade delete all entity_links involving this entity too —
		// without this, deleting an entity leaves links whose from/to entity
		// no longer exists, the exact orphan class checkEntityLinkOrphans
		// detects. Same $or + agentId scoping as the relation cascade.
		const linkResult = await linkCol.deleteMany({
			$or: [{ fromEntityId: entityId }, { toEntityId: entityId }],
			...tenant,
		})

		log.info(
			`deleted entity=${entityId} (found=${entityResult.deletedCount > 0}, relations=${relResult.deletedCount}, links=${linkResult.deletedCount})`,
		)

		return {
			deletedEntity: entityResult.deletedCount > 0,
			deletedRelations: relResult.deletedCount,
			deletedEntityLinks: linkResult.deletedCount,
		}
	} catch (err) {
		log.error(
			`deleteEntity failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Conservative delete entity (conflict detection + audit trail)
// ---------------------------------------------------------------------------

/**
 * Safe wrapper around `deleteEntity` that checks for conflicting relations
 * before proceeding. If the entity has relations and `force` is not set,
 * the delete is blocked and the conflict is reported.
 *
 * When the delete proceeds:
 * - The entity doc is read first (for audit oldValue snapshot)
 * - `deleteEntity` is called (cascade deletes relations)
 * - A mutation audit record is written (fire-and-forget)
 *
 * Audit failures never prevent the deletion from succeeding.
 */
export async function deleteEntityConservative(params: {
	db: Db
	prefix: string
	entityId: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	force?: boolean
}): Promise<{
	deletedEntity: boolean
	deletedRelations: number
	/** C-024: entity_links cascade count, passed through from deleteEntity. */
	deletedEntityLinks: number
	conflictDetected: boolean
	conflictingRelationCount?: number
	auditRecorded: boolean
}> {
	const { db, prefix, entityId, force } = params
	const tenant = requireTenantIdentity("deleteEntityConservative", params)
	const { agentId } = tenant
	try {
		const entCol = entitiesCollection(db, prefix)
		const relCol = relationsCollection(db, prefix)

		// 1. Check for conflicting relations
		const relationCount = await relCol.countDocuments({
			$or: [{ fromEntityId: entityId }, { toEntityId: entityId }],
			...tenant,
		})

		// 2. If relations exist and force is not true, block the delete
		if (relationCount > 0 && force !== true) {
			log.info(
				`deleteEntityConservative: blocked deletion of entity=${entityId} — ${relationCount} conflicting relation(s)`,
			)
			return {
				deletedEntity: false,
				deletedRelations: 0,
				deletedEntityLinks: 0,
				conflictDetected: true,
				conflictingRelationCount: relationCount,
				auditRecorded: false,
			}
		}

		// 3. Read entity doc before delete (for audit oldValue snapshot)
		const entityDoc = await entCol.findOne({ entityId, ...tenant })
		if (!entityDoc) {
			log.info(
				`deleteEntityConservative: entity=${entityId} not found for agent=${agentId}`,
			)
			return {
				deletedEntity: false,
				deletedRelations: 0,
				deletedEntityLinks: 0,
				conflictDetected: false,
				auditRecorded: false,
			}
		}

		// 4. Proceed with delete via existing deleteEntity
		const deleteResult = await deleteEntity({ db, prefix, entityId, ...tenant })

		// 5. Fire-and-forget audit record
		let auditRecorded = false
		try {
			const [auditResult] = await Promise.allSettled([
				recordMutation({
					db,
					prefix,
					mutation: {
						collectionName: "entities",
						documentId: entityId,
						operation: "delete",
						agentId,
						oldValue: entityDoc as unknown as Document,
						newValue: null,
						actorRole: "system",
						severity: "warning",
					},
				}),
			])
			auditRecorded = auditResult.status === "fulfilled"
			if (auditResult.status === "rejected") {
				recordBestEffortFailure("entity-delete-audit", auditResult.reason)
			}
		} catch (err) {
			recordBestEffortFailure("entity-delete-audit", err)
		}

		log.info(
			`deleteEntityConservative: deleted entity=${entityId}, relations=${deleteResult.deletedRelations}, links=${deleteResult.deletedEntityLinks}, audit=${auditRecorded}`,
		)

		return {
			deletedEntity: deleteResult.deletedEntity,
			deletedRelations: deleteResult.deletedRelations,
			deletedEntityLinks: deleteResult.deletedEntityLinks,
			conflictDetected: false,
			auditRecorded,
		}
	} catch (err) {
		log.error(
			`deleteEntityConservative failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Rule-based entity extraction
// ---------------------------------------------------------------------------

// STOP_WORDS: canonical source is now mongodb-entity-extractor.ts
// Previously defined inline here, now imported by RegexEntityExtractor

// Default entity extractor instance (shared, stateless)
// Regex patterns now live in RegexEntityExtractor (mongodb-entity-extractor.ts)
const defaultExtractor = new RegexEntityExtractor()

export function makeEntityId(
	name: string,
	type: string,
	agentId: string,
	scope: MemoryScope,
	scopeRef: string,
): string {
	return createHash("sha256")
		.update(`${agentId}:${scope}:${scopeRef}:${name.toLowerCase()}:${type}`)
		.digest("hex")
		.slice(0, 16)
}

type ExtractedEntity = { entityId: string; name: string; type: EntityType }

export type EntityExtractionDiagnostics = {
	durationMs: number
	extractionMethod: "regex" | "llm"
	entitiesExtracted: number
	relationsCreated: number
}

type BulkUpdateOneOp = {
	updateOne: {
		filter: Record<string, unknown>
		update: Record<string, unknown> | Array<Record<string, unknown>>
		upsert: boolean
	}
}

/**
 * True when a rejected bulkWrite reports a write concern failure, checked
 * through the driver's public surface only (MongoBulkWriteError.err and
 * BulkWriteResult.getWriteConcernError(), never the private arrays behind
 * them). A write concern failure leaves batch durability uncertain, so if it
 * cannot be ruled out, assume it is present.
 */
function hasWriteConcernError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) {
		return false
	}
	const candidate = err as {
		err?: unknown
		result?: { getWriteConcernError?: () => unknown }
	}
	if (candidate.err) {
		return true
	}
	try {
		return candidate.result?.getWriteConcernError?.() != null
	} catch {
		return true
	}
}

/**
 * Op indexes of a positively classified pure duplicate-key batch: every
 * reported writeError is E11000 with a numeric op index, and no write concern
 * failure accompanies the batch. Anything else — a mixed batch, a write
 * concern failure, an unclassifiable error — is undefined. A plain
 * duplicate-key server error without a writeErrors array classifies only for
 * a single-op batch: with several ops there is no way to tell which one
 * failed, so nothing may be inferred about the others.
 */
function pureDuplicateKeyWriteErrorIndexes(
	err: unknown,
	opsCount: number,
): number[] | undefined {
	if (typeof err !== "object" || err === null) {
		return undefined
	}
	if (hasWriteConcernError(err)) {
		return undefined
	}
	const writeErrors = (err as { writeErrors?: unknown }).writeErrors
	if (Array.isArray(writeErrors) && writeErrors.length > 0) {
		const indexes: number[] = []
		for (const writeError of writeErrors) {
			const entry = writeError as { code?: unknown; index?: unknown }
			if (entry?.code !== 11000 || typeof entry?.index !== "number") {
				return undefined
			}
			indexes.push(entry.index)
		}
		return indexes
	}
	if (opsCount === 1 && isDuplicateKeyError(err)) {
		return [0]
	}
	return undefined
}

/**
 * The same failure under a static message, still a MongoError with the
 * driver's labels and code: withTransaction retries nothing else, and the
 * too-large-for-cache split reads the code.
 */
function boundedTransactionError(err: unknown, message: string): Error {
	if (!(err instanceof MongoError)) {
		return new Error(message, { cause: err })
	}
	const bounded = new MongoError(message, { cause: err })
	bounded.code = err.code
	for (const label of err.errorLabels) {
		bounded.addErrorLabel(label)
	}
	return bounded
}

/**
 * (P2.5 c) Bulk-write upsert ops with duplicate-key recovery. Two concurrent
 * extractors racing the same unique identity both upsert; the loser's insert
 * is rejected with E11000 even though its UPDATE would have applied cleanly
 * against the winner's now-existing document. Swallowing the whole batch as a
 * "partial failure" silently drops the losing op's update (mentionCount,
 * sourceEventIds, link confidence). Retry each duplicate-key writeError as a
 * plain update (upsert: false) — the same E11000-retry pattern the engine
 * already uses on the structured/event write paths.
 *
 * Only a positively classified pure duplicate-key batch is recovered; every
 * other failure — a mixed batch, any write concern failure (batch durability
 * uncertain), a failed retry, a retry that matches no document (the target
 * vanished between the bulk write and the retry), or an unclassifiable error —
 * throws a static contextual error with the original as `cause`, so a lost or
 * uncertain graph write fails the durable job for retry instead of completing
 * silently. Messages stay free of server errmsg strings and key values, with
 * or without a session: the job runner persists err.message as the durable
 * failure record.
 */
async function bulkWriteUpsertsWithDuplicateKeyRetry(params: {
	collection: Collection
	ops: BulkUpdateOneOp[]
	context: string
	session?: ClientSession
}): Promise<void> {
	try {
		await params.collection.bulkWrite(
			params.ops,
			params.session
				? { ordered: false, session: params.session }
				: { ordered: false },
		)
		return
	} catch (bulkErr) {
		if (params.session) {
			throw boundedTransactionError(
				bulkErr,
				`bulkWrite ${params.context} failed`,
			)
		}
		const duplicateIndexes = pureDuplicateKeyWriteErrorIndexes(
			bulkErr,
			params.ops.length,
		)
		if (!duplicateIndexes) {
			throw new Error(`bulkWrite ${params.context} failed`, {
				cause: bulkErr,
			})
		}
		for (const index of duplicateIndexes) {
			const op = params.ops[index]
			if (!op) {
				throw new Error(
					`bulkWrite ${params.context} failed: duplicate-key retry lost op index ${index}`,
					{ cause: bulkErr },
				)
			}
			let retryResult: { matchedCount: number }
			try {
				// The winner's document exists now — replay the losing op as a
				// plain update so its side effects are not silently dropped.
				retryResult = await params.collection.updateOne(
					op.updateOne.filter,
					op.updateOne.update,
					{ upsert: false },
				)
			} catch (retryErr) {
				throw new Error(
					`bulkWrite ${params.context} failed: duplicate-key retry failed`,
					{ cause: retryErr },
				)
			}
			if (retryResult.matchedCount === 0) {
				throw new Error(
					`bulkWrite ${params.context} failed: duplicate-key retry matched no document (target vanished before retry)`,
					{ cause: bulkErr },
				)
			}
		}
	}
}

/**
 * Extract structural entities from event content and upsert them.
 * Uses a pluggable EntityExtractor (defaults to RegexEntityExtractor).
 *
 * Deterministic entityIds via hash of name.toLowerCase() + type.
 * Fire-and-forget: caller decides whether to await.
 * SEPARATE from writeEvent -- not called automatically.
 */
export async function extractAndUpsertEntities(params: {
	db: Db
	prefix: string
	agentId: string
	eventContent: string
	scope: MemoryScope
	scopeRef?: string
	sourceEventId?: string
	extractor?: EntityExtractor
	role?: "user" | "assistant" | "system" | "tool"
	session?: ClientSession
	recordRun?: boolean
}): Promise<{
	entities: ExtractedEntity[]
	relationsCreated: number
	diagnostics?: EntityExtractionDiagnostics
}> {
	const { db, prefix, agentId, eventContent, scope, sourceEventId, role } =
		params
	if (params.session && params.extractor) {
		throw new Error(
			"transactional entity extraction requires the default local extractor",
		)
	}
	if (params.session && params.recordRun !== false) {
		throw new Error(
			"transactional entity extraction requires recordRun to be false",
		)
	}
	const startMs = Date.now()
	const scopeRef = resolveScopeRef({
		scope,
		scopeRef: params.scopeRef,
		agentId,
	})

	// Use provided extractor or default to RegexEntityExtractor
	const extractor = params.extractor ?? defaultExtractor
	const extractorContext = role ? { agentId, scope, scopeRef, role } : undefined
	const extractorResults = await extractor.extract(
		eventContent,
		extractorContext,
	)

	// Bridge: compute entityId for each extracted entity (existing makeEntityId logic)
	const extracted: ExtractedEntity[] = []
	const extractorMeta = new Map<string, ExtractorExtractedEntity>()
	const seen = new Set<string>()
	for (const r of extractorResults) {
		const entityId = makeEntityId(r.name, r.type, agentId, scope, scopeRef)
		if (!seen.has(entityId)) {
			seen.add(entityId)
			extracted.push({ entityId, name: r.name, type: r.type as EntityType })
			extractorMeta.set(entityId, r)
		}
	}

	if (extracted.length === 0) {
		const durationMs = Date.now() - startMs
		if (params.recordRun !== false) {
			await Promise.all([
				bestEffort("projection-run", () =>
					recordProjectionRun({
						db,
						prefix,
						run: {
							agentId,
							projectionType: "entities",
							status: "ok",
							itemsProjected: 0,
							durationMs,
						},
					}),
				),
				bestEffort("projection-run", () =>
					recordProjectionRun({
						db,
						prefix,
						run: {
							agentId,
							projectionType: "relations",
							status: "ok",
							itemsProjected: 0,
							durationMs,
						},
					}),
				),
			])
		}
		return {
			entities: [],
			relationsCreated: 0,
			...(params.recordRun === false
				? {
						diagnostics: {
							durationMs,
							extractionMethod:
								extractor instanceof RegexEntityExtractor ? "regex" : "llm",
							entitiesExtracted: 0,
							relationsCreated: 0,
						},
					}
				: {}),
		}
	}

	// H1 audit fix: batch upsert entities via bulkWrite (replaces sequential upsertEntity loop)
	try {
		const now = new Date()
		// Resolve sourceRole for entity upserts (Phase 8: role-based extraction)
		const validSourceRole =
			role === "user" || role === "assistant" ? role : undefined
		const entityOps = extracted.map((entity) => {
			const meta = extractorMeta.get(entity.entityId)
			const isLlm = meta?.extractionMethod === "llm"
			const isHighConfidenceLlm = isLlm && (meta?.confidence ?? 0) >= 0.8
			const confidenceSource: "learned" | "inferred" = isHighConfidenceLlm
				? "learned"
				: "inferred"

			// Ambiguous person name detection
			const isPersonType = entity.type === "person"
			const isAmbiguous = isPersonType && isAmbiguousPersonName(entity.name)

			const setDoc: Record<string, unknown> = {
				entityId: entity.entityId,
				name: entity.name,
				type: entity.type,
				agentId,
				scope,
				scopeRef,
				updatedAt: now,
				...(validSourceRole ? { sourceRole: validSourceRole } : {}),
			}

			// Build $addToSet for array fields that accumulate over time.
			// sourceEventIds never lands here: with a sourceEventId the
			// pipeline update below accumulates provenance in $set (C-028);
			// without one there is nothing to accumulate.
			const addToSet: Record<string, unknown> = {}
			if (isAmbiguous) {
				addToSet.ambiguousFlags = entity.name.toLowerCase()
			}

			const update = sourceEventId
				? [
						{
							$set: {
								...Object.fromEntries(
									Object.entries(setDoc).map(([key, value]) => [
										key,
										{ $literal: value },
									]),
								),
								mentionCount: {
									$cond: [
										{
											$in: [
												{ $literal: sourceEventId },
												{ $ifNull: ["$sourceEventIds", []] },
											],
										},
										{ $ifNull: ["$mentionCount", 0] },
										{
											$add: [{ $ifNull: ["$mentionCount", 0] }, 1],
										},
									],
								},
								// C-028: append the new event id, dedupe
								// preserving first-seen order, then keep the
								// most recent MAX_SOURCE_EVENT_IDS. $setUnion
								// alone grew unbounded AND returns elements in
								// an unspecified order, so trimming its result
								// would not be a recency eviction — $reduce
								// over $concatArrays keeps insertion order so
								// the tail really is the most recent.
								sourceEventIds: {
									$slice: [
										{
											$reduce: {
												input: {
													$concatArrays: [
														{ $ifNull: ["$sourceEventIds", []] },
														{ $literal: [sourceEventId] },
													],
												},
												initialValue: [],
												in: {
													$cond: [
														{ $in: ["$$this", "$$value"] },
														"$$value",
														{
															$concatArrays: ["$$value", ["$$this"]],
														},
													],
												},
											},
										},
										-MAX_SOURCE_EVENT_IDS,
									],
								},
								...(isAmbiguous
									? {
											ambiguousFlags: {
												$setUnion: [
													{ $ifNull: ["$ambiguousFlags", []] },
													{ $literal: [entity.name.toLowerCase()] },
												],
											},
										}
									: {}),
								createdAt: {
									$ifNull: ["$createdAt", { $literal: now }],
								},
								extractedAt: {
									$ifNull: ["$extractedAt", { $literal: now }],
								},
								confidenceSource: {
									$ifNull: [
										"$confidenceSource",
										{ $literal: confidenceSource },
									],
								},
							},
						},
					]
				: {
						$set: setDoc,
						$inc: { mentionCount: 1 },
						$setOnInsert: {
							createdAt: now,
							extractedAt: now,
							confidenceSource,
						},
						...(Object.keys(addToSet).length > 0
							? { $addToSet: addToSet }
							: {}),
					}

			return {
				updateOne: {
					filter: { entityId: entity.entityId, agentId, scope, scopeRef },
					update,
					upsert: true,
				},
			}
		})
		if (entityOps.length > 0) {
			await bulkWriteUpsertsWithDuplicateKeyRetry({
				collection: entitiesCollection(db, prefix),
				ops: entityOps,
				context: "entity upserts",
				session: params.session,
			})
		}

		// H1 audit fix: batch relation + entity-link upserts (replaces sequential loops)
		let relationsCreated = 0
		if (extracted.length >= 2) {
			const relationOps: Array<{
				updateOne: {
					filter: Record<string, unknown>
					update: Record<string, unknown>
					upsert: boolean
				}
			}> = []
			const linkOps: Array<{
				updateOne: {
					filter: Record<string, unknown>
					update: Record<string, unknown>
					upsert: boolean
				}
			}> = []

			for (let i = 0; i < extracted.length - 1 && i < 5; i++) {
				for (let j = i + 1; j < extracted.length && j < 6; j++) {
					const link = inferEntityLinkType(extracted[i], extracted[j])
					const pair = canonicalizeEntityPair(
						extracted[i].entityId,
						extracted[j].entityId,
					)
					const linkId = makeEntityLinkId({
						...pair,
						linkType: link.linkType,
						agentId,
						scope,
						scopeRef,
					})

					// Entity link op (same 6-field filter as upsertEntityLink)
					linkOps.push({
						updateOne: {
							filter: {
								agentId,
								scope,
								scopeRef,
								fromEntityId: pair.fromEntityId,
								toEntityId: pair.toEntityId,
								linkType: link.linkType,
							},
							update: {
								$set: {
									linkId,
									...pair,
									linkType: link.linkType,
									status: "active",
									confidence: link.confidence,
									agentId,
									scope,
									scopeRef,
									updatedAt: now,
									...(link.provenance ? { provenance: link.provenance } : {}),
								},
								$setOnInsert: { createdAt: now },
								...(sourceEventId
									? { $addToSet: { sourceEventIds: sourceEventId } }
									: {}),
							},
							upsert: true,
						},
					})

					// Relation op (same filter as upsertRelation)
					relationOps.push({
						updateOne: {
							filter: {
								fromEntityId: extracted[i].entityId,
								toEntityId: extracted[j].entityId,
								type: "mentioned_with",
								agentId,
								scope,
								scopeRef,
							},
							update: {
								$set: {
									fromEntityId: extracted[i].entityId,
									toEntityId: extracted[j].entityId,
									// P3.8: denormalized locator id (see upsertRelation).
									relationId: `${extracted[i].entityId}-${extracted[j].entityId}`,
									type: "mentioned_with",
									weight: 0.2,
									agentId,
									scope,
									scopeRef,
									updatedAt: now,
								},
								$setOnInsert: { createdAt: now },
								...(sourceEventId
									? { $addToSet: { sourceEventIds: sourceEventId } }
									: {}),
							},
							upsert: true,
						},
					})
					relationsCreated++
				}
			}

			if (relationOps.length > 0) {
				await bulkWriteUpsertsWithDuplicateKeyRetry({
					collection: relationsCollection(db, prefix),
					ops: relationOps,
					context: "relation upserts",
					session: params.session,
				})
			}
			if (linkOps.length > 0) {
				await bulkWriteUpsertsWithDuplicateKeyRetry({
					collection: entityLinksCollection(db, prefix),
					ops: linkOps,
					context: "entity-link upserts",
					session: params.session,
				})
			}
		}

		log.info(
			`extracted ${extracted.length} entities and ${relationsCreated} relations from event content for agent=${agentId}`,
		)

		const durationMs = Date.now() - startMs
		const extractionMethod =
			extractorResults[0]?.extractionMethod ??
			(extractor instanceof RegexEntityExtractor ? "regex" : "llm")
		if (params.recordRun !== false) {
			// H6 audit fix: emit entity-extraction telemetry
			emitTelemetry(db, prefix, {
				meta: { agentId, operation: "entity-extraction" },
				durationMs,
				ok: true,
				extractionMethod,
				entitiesExtracted: extracted.length,
			})

			await Promise.all([
				bestEffort("projection-run", () =>
					recordProjectionRun({
						db,
						prefix,
						run: {
							agentId,
							projectionType: "entities",
							status: "ok",
							itemsProjected: extracted.length,
							durationMs,
						},
					}),
				),
				bestEffort("projection-run", () =>
					recordProjectionRun({
						db,
						prefix,
						run: {
							agentId,
							projectionType: "relations",
							status: "ok",
							itemsProjected: relationsCreated,
							durationMs,
						},
					}),
				),
			])
		}
		return {
			entities: extracted,
			relationsCreated,
			...(params.recordRun === false
				? {
						diagnostics: {
							durationMs,
							extractionMethod,
							entitiesExtracted: extracted.length,
							relationsCreated,
						},
					}
				: {}),
		}
	} catch (err) {
		if (params.recordRun !== false) {
			// H6 audit fix: emit entity-extraction telemetry on failure
			emitTelemetry(db, prefix, {
				meta: { agentId, operation: "entity-extraction" },
				durationMs: Date.now() - startMs,
				ok: false,
				extractionMethod:
					extractor instanceof RegexEntityExtractor ? "regex" : "llm",
				entitiesExtracted: 0,
			})

			await Promise.all([
				bestEffort("projection-run", () =>
					recordProjectionRun({
						db,
						prefix,
						run: {
							agentId,
							projectionType: "entities",
							status: "failed",
							itemsProjected: 0,
							durationMs: Date.now() - startMs,
						},
					}),
				),
				bestEffort("projection-run", () =>
					recordProjectionRun({
						db,
						prefix,
						run: {
							agentId,
							projectionType: "relations",
							status: "failed",
							itemsProjected: 0,
							durationMs: Date.now() - startMs,
						},
					}),
				),
			])
		}
		if (!params.session) {
			log.error(
				`extractAndUpsertEntities failed: ${err instanceof Error ? err.message : String(err)}`,
			)
		}
		throw err
	}
}

/**
 * Extract typed semantic relations among an event's entities and upsert them as
 * graph edges (#34). Runs only in the LLM-backed background path. Each typed
 * relation reuses upsertRelation (so it inherits the same versioning/exclusivity
 * machinery as any other edge) and carries the extraction confidence as weight
 * plus llm-relation-extraction provenance. Tenant-scoped by (agentId, scope,
 * scopeRef) from the event. Provider and persistence failures propagate so the
 * durable extraction job can retry.
 */
export async function prepareTypedRelations(params: {
	provider: EnrichmentProvider
	model: string
	eventContent: string
	entities: Array<{ entityId: string; name: string }>
}): Promise<TypedRelationCandidate[]> {
	return extractTypedRelations({
		provider: params.provider,
		model: params.model,
		text: params.eventContent,
		entities: params.entities,
	})
}

export async function extractAndUpsertTypedRelations(params: {
	db: Db
	prefix: string
	client?: MongoClient
	session?: ClientSession
	agentId: string
	scope: MemoryScope
	scopeRef: string
	eventContent: string
	entities: Array<{ entityId: string; name: string }>
	provider?: EnrichmentProvider
	model: string
	preparedRelations?: TypedRelationCandidate[]
	sourceEventId?: string
	validFrom?: Date
	leaseFence?: () => Promise<boolean>
}): Promise<number> {
	const {
		db,
		prefix,
		agentId,
		scope,
		scopeRef,
		eventContent,
		entities,
		provider,
		model,
		sourceEventId,
		validFrom,
	} = params
	if (entities.length < 2) return 0

	try {
		const relations =
			params.preparedRelations ??
			(await extractTypedRelations({
				provider:
					provider ??
					(() => {
						throw new Error(
							"typed relation extraction requires a provider or prepared relations",
						)
					})(),
				model,
				text: eventContent,
				entities,
			}))
		let created = 0
		for (const rel of relations) {
			if (params.leaseFence && (await params.leaseFence())) {
				return created
			}
			const result = await upsertRelation({
				db,
				prefix,
				client: params.client,
				session: params.session,
				eventReceiptIds: sourceEventId ? [sourceEventId] : undefined,
				relation: {
					fromEntityId: rel.fromEntityId,
					toEntityId: rel.toEntityId,
					type: rel.type,
					weight: rel.confidence,
					confidence: rel.confidence,
					agentId,
					scope,
					scopeRef,
					provenance: {
						origin: "llm-relation-extraction",
						rationale: rel.rationale,
						...(sourceEventId ? { runId: sourceEventId } : {}),
					},
					...(sourceEventId ? { sourceEventIds: [sourceEventId] } : {}),
					...(validFrom ? { validFrom } : {}),
					updatedAt: new Date(),
				},
			})
			if (result.upserted) created += 1
		}
		return created
	} catch (err) {
		log.warn(
			`extractAndUpsertTypedRelations failed: ${err instanceof Error ? err.message : String(err)}`,
		)
		throw err
	}
}

// ---------------------------------------------------------------------------
// Fuzzy entity search via Atlas Search autocomplete
// ---------------------------------------------------------------------------

/**
 * Entity prefix lookup: `$search` `autocomplete` (edgeGram) on name and
 * aliases. One operation: a Search failure is a typed failure, never a
 * regex or any other lookup, and no capability flag chooses a tier.
 *
 * The Search stage only selects candidates: owner and scope are checked again
 * on the hydrated document before the limit.
 */
export async function searchEntitiesAutocomplete(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	query: string
	limit?: number
}): Promise<Entity[]> {
	const { db, prefix, agentId, scope, scopeRef, query, limit } = params
	const maxResults = limit ?? 10
	if (!query.trim()) {
		return []
	}

	try {
		const collection = entitiesCollection(db, prefix)
		const pipeline: Document[] = [
			{
				$search: {
					index: ENTITY_SEARCH_INDEX,
					compound: {
						should: [
							{
								autocomplete: {
									query,
									path: "name",
								},
							},
							{
								autocomplete: {
									query,
									path: "aliases",
								},
							},
						],
						// A filter alone makes `should` optional; require a match.
						minimumShouldMatch: 1,
						filter: [
							{ equals: { path: "agentId", value: agentId } },
							{ equals: { path: "scope", value: scope } },
							{ equals: { path: "scopeRef", value: scopeRef } },
						],
					},
				},
			},
			// The compound filter runs against the indexed copy, which can lag
			// the latest write.
			{ $match: { agentId, scope, scopeRef } },
			{ $limit: maxResults },
		]

		// #122 R1: the charged executor charges this lookup to the request
		// ledger (one aggregation) and carries the user-search maxTimeMS.
		const docs = await runSearchAggregateWithRetry(collection, pipeline, {
			stage: "entity-lookup",
		})
		return docs as unknown as Entity[]
	} catch (err) {
		const typed = toTypedSearchError(err, "entity-lookup")
		log.warn(
			"searchEntitiesAutocomplete $search failed",
			searchFailureLogFields(typed),
		)
		throw typed
	}
}

// ---------------------------------------------------------------------------
// Relation locator lookup (P3.8)
// ---------------------------------------------------------------------------

/**
 * Resolve a relation by its locator id with a single findOne on the
 * idx_relations_agent_scope_scoperef_relationid index.
 *
 * C-025: the locator is typed — "fromEntityId-toEntityId-type". Pass `type`
 * (from a `relation:from-to-type` path or a readFile `?type=` parameter) and
 * the lookup stays one indexed findOne on the full locator. An untyped
 * "from-to" locator still resolves legacy documents written before the type
 * was folded into the locator, and a bare pair also resolves a typed locator
 * on the same pair, so pre-migration callers keep working.
 *
 * Relations written before the relationId field existed fall back to the
 * legacy bounded scan (up to 50 most-recent relations, JS-matched) so old
 * deployments keep resolving until migrateRelationLocatorIds or a re-upsert
 * rewrites them.
 */
export async function findRelationByLocatorId(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	relationId: string
	/** C-025: relation type, when the caller knows it. */
	type?: string
	/** Erasure fence: forward the fence session to every relation read. */
	session?: ClientSession
}): Promise<Document | null> {
	const { db, prefix, agentId, scope, scopeRef, relationId, type, session } =
		params
	const collection = relationsCollection(db, prefix)
	const scoped: Document = { agentId, scope, scopeRef }
	if (type) {
		// Typed locator: one indexed lookup. The $or covers both caller
		// shapes — a bare pair plus ?type= ("from-to" + type) and a full
		// typed locator with a redundant ?type= ("from-to-type" + type).
		const typed = await collection.findOne(
			{
				...scoped,
				$or: [{ relationId: `${relationId}-${type}` }, { relationId, type }],
			},
			session
				? { sort: { updatedAt: -1, _id: 1 }, session }
				: { sort: { updatedAt: -1, _id: 1 } },
		)
		if (typed) {
			return typed
		}
	} else {
		const direct = await collection.findOne(
			{ ...scoped, relationId },
			session
				? { sort: { updatedAt: -1, _id: 1 }, session }
				: { sort: { updatedAt: -1, _id: 1 } },
		)
		if (direct) {
			return direct
		}
	}
	const candidates = await collection
		.find(
			scoped,
			session
				? { sort: { updatedAt: -1, _id: 1 }, limit: 50, session }
				: { sort: { updatedAt: -1, _id: 1 }, limit: 50 },
		)
		.toArray()
	return (
		candidates.find((candidate) => {
			const fromEntityId = String(candidate.fromEntityId ?? "")
			const toEntityId = String(candidate.toEntityId ?? "")
			const pair = `${fromEntityId}-${toEntityId}`
			if (type) {
				// Legacy scan restricted to the requested type.
				return (
					String(candidate.type ?? "") === type &&
					(candidate.relationId === undefined ||
						candidate.relationId === relationId ||
						candidate.relationId === `${relationId}-${type}`)
				)
			}
			// Untyped: resolve a stored untyped locator or a pre-relationId
			// document by its pair, and also a typed locator whose pair is
			// this locator (callers that only know "from-to").
			const legacyMatch =
				String(candidate.relationId ?? "") === relationId || pair === relationId
			const typedMatch =
				typeof candidate.relationId === "string" &&
				candidate.relationId.startsWith(`${relationId}-`)
			return legacyMatch || typedMatch
		}) ?? null
	)
}

// ---------------------------------------------------------------------------
// C-025: legacy relation locator migration
// ---------------------------------------------------------------------------

/**
 * Rewrite relation documents whose denormalized relationId locator predates
 * the typed locator ("from-to-type") so every locator lookup stays a single
 * indexed findOne.
 *
 * Scans with a small projection, filters in JS (documents whose stored
 * relationId already equals the typed locator are skipped), and rewrites the
 * remainder in `batch`-sized bulkWrite passes (default 500) so the migration
 * works against production-sized collections. $set on the document _id only
 * — no upserts, so no duplicate-key retry is needed.
 *
 * Returns { scanned, migrated, batches } for the operator's audit log.
 */
export async function migrateRelationLocatorIds(params: {
	db: Db
	prefix: string
	/** Restrict the migration to one agent's relations. */
	agentId?: string
	/** Rewrite batch size (default 500). */
	batch?: number
}): Promise<{ scanned: number; migrated: number; batches: number }> {
	const { db, prefix, agentId, batch = 500 } = params
	const collection = relationsCollection(db, prefix)
	const filter: Document = agentId ? { agentId } : {}
	const docs = await collection
		.find(filter, {
			projection: {
				_id: 1,
				relationId: 1,
				fromEntityId: 1,
				toEntityId: 1,
				type: 1,
			},
		})
		.toArray()
	const expectedOf = (doc: Document) =>
		`${String(doc.fromEntityId ?? "")}-${String(doc.toEntityId ?? "")}-${String(doc.type ?? "")}`
	const pending = docs.filter((doc) => {
		const current = typeof doc.relationId === "string" ? doc.relationId : null
		return current !== expectedOf(doc)
	})
	let migrated = 0
	let batches = 0
	for (let offset = 0; offset < pending.length; offset += batch) {
		const slice = pending.slice(offset, offset + batch)
		await collection.bulkWrite(
			slice.map((doc) => ({
				updateOne: {
					filter: { _id: doc._id },
					update: { $set: { relationId: expectedOf(doc) } },
				},
			})),
			{ ordered: false },
		)
		migrated += slice.length
		batches += 1
	}
	return { scanned: docs.length, migrated, batches }
}
