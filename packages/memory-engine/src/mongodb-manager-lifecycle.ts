import type { ForgetPreview, ForgetReceipt } from "./mongodb-forget.js"
import type { RetractReceipt } from "./mongodb-retract.js"
import { settledFailureMeta } from "./query-diagnostics.js"
import { randomUUID } from "node:crypto"
import { hydrateActiveSlate } from "./mongodb-active-slate.js"
import { resolveDefaultScope } from "./backend-config.js"
import { consolidateMemory } from "./mongodb-consolidator.js"
import { resolveConsolidationMaxEvents } from "./mongodb-consolidation-options.js"
import { buildContextBundle as composeContextBundle } from "./mongodb-context-bundle.js"
import { findRoundPartners } from "./mongodb-context-expansion.js"
import { recallConversation as recallConversationCore } from "./mongodb-conversation-recall.js"
import { buildDiscoveryProjection } from "./mongodb-discovery-projections.js"
import { assertCollectionIndexesHealthy } from "./mongodb-index-health.js"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { requireTenantIdentity } from "./mongodb-tenant-identity.js"
import {
	createMemoryJob,
	getMemoryJob,
	listMemoryJobs,
	updateMemoryJob,
} from "./mongodb-memory-jobs.js"
import { scanNovelty } from "./mongodb-novelty.js"
import type {
	ProcedureEntry,
	ProcedureLifecyclePatch,
} from "./mongodb-procedures.js"
import { synthesizeProfile } from "./mongodb-profile.js"
import type { ProfileSynthesis } from "./mongodb-profile.js"
import { attachCommitReport } from "./mongodb-commit-report.js"
import { invalidateQueryCache } from "./mongodb-query-cache.js"
import {
	captureAdmissionToken,
	ErasureGateConflictError,
	isErasureGateConflictError,
	isMalformedGateError,
	withFencedWrite,
} from "./mongodb-write-fence.js"
import {
	getRecallTrace,
	listRecallTraces,
	recordRecallTrace,
} from "./mongodb-recall-traces.js"
import { traceReasoningChain } from "./mongodb-reasoning-chain.js"
import {
	eventsCollection,
	isEventsVectorBitemporalPrefilterReady,
} from "./mongodb-schema.js"
import { INDEX_AUTOEMBED_MODEL } from "./mongodb-schema-search-definitions.js"
import {
	resolveScopeIdentity,
	resolveScopeRef,
	type ScopeIdentity,
} from "./mongodb-scope.js"
import {
	annotateUncertainCommit,
	assertSearchBarrierTargets,
	awaitSearchBarrier,
	mintSearchWriteToken,
	type SearchBarrierRequest,
	type SearchBarrierResult,
} from "./mongodb-search-barrier.js"
import { getActiveSources } from "./mongodb-search-ranking.js"
import { searchV2 } from "./mongodb-search-v2.js"
import type {
	StructuredMemoryEntry,
	StructuredMemoryLifecyclePatch,
} from "./mongodb-structured-memory.js"
import { annotateResultsWithTrust, summarizeTrust } from "./mongodb-trust.js"
import { dateByValidFrom } from "./mongodb-temporal.js"
import type {
	ConversationRecallRequest,
	ConversationRecallResponse,
	MemoryActiveSlate,
	MemoryActorRole,
	MemoryContextBundle,
	MemoryContextBundleRequest,
	MemoryDiscoveryProjection,
	MemoryDiscoveryProjectionRequest,
	MemoryFeedbackSignal,
	MemoryLifecycleHistoryEntry,
	MemoryLifecycleItem,
	MemorySelfEditAction,
	MemorySelfEditBlock,
	MemoryStableHandle,
	MemoryUnconfirmedFact,
} from "./types.js"
import { createSubsystemLogger } from "@memongo/lib"
import type { MemoryScope } from "@memongo/lib"

/**
 * Lifecycle seam extracted from `mongodb-manager.ts` (P4.3): structured/procedure
 * lifecycle writes and patches, self-edit, profile/slate/projection/bundle
 * builders, conversation recall, reasoning-chain/novelty/consolidation
 * wrappers, recall traces, and memory-job listing behind the
 * `MongoDBManagerLifecycleOps` collaborator the facade delegates to.
 */

const log = createSubsystemLogger("memory:mongodb")

export class MongoDBManagerLifecycleOps {
	constructor(private readonly host: MongoDBManagerHost) {}

	async writeStructuredMemory(
		entry: StructuredMemoryEntry,
		options?: { searchBarrier?: SearchBarrierRequest },
	): Promise<{
		upserted: boolean
		id: string
		/** True when the value went to history and the current value stayed. */
		historyOnly?: boolean
		/** C-008: true when the entry was quarantined instead of written. */
		quarantined?: boolean
		/** C-008: matched INJECTION_PATTERNS ids, present iff quarantined. */
		matchedPatterns?: string[]
		searchBarrier?: SearchBarrierResult
	}> {
		if (entry.agentId !== this.host.agentId)
			throw new ErasureGateConflictError(this.host.agentId)
		const searchBarrier = options?.searchBarrier
		if (!searchBarrier) return this.persistStructuredMemory(entry)
		return this.writeWithSearchBarrier("structured", searchBarrier, (token) =>
			this.persistStructuredMemory(entry, token),
		)
	}

	/**
	 * #101: the pre-write check, a fresh token on the write, then the bounded
	 * post-commit wait. An uncertain commit rejects annotated and never waits.
	 */
	private async writeWithSearchBarrier<T extends object>(
		family: "structured" | "procedure",
		request: SearchBarrierRequest,
		write: (searchWriteToken: string) => Promise<T>,
	): Promise<T & { searchBarrier: SearchBarrierResult }> {
		await assertSearchBarrierTargets({
			db: this.host.db,
			prefix: this.host.prefix,
			family,
		})
		const searchWriteToken = mintSearchWriteToken()
		let written: T
		try {
			written = await write(searchWriteToken)
		} catch (err) {
			throw annotateUncertainCommit(err)
		}
		return {
			...written,
			searchBarrier: await awaitSearchBarrier({
				db: this.host.db,
				prefix: this.host.prefix,
				family,
				token: searchWriteToken,
				request,
				quarantined:
					(written as { quarantined?: unknown }).quarantined === true,
			}),
		}
	}

	private async persistStructuredMemory(
		entry: StructuredMemoryEntry,
		searchWriteToken?: string,
	): Promise<{
		upserted: boolean
		id: string
		quarantined?: boolean
		matchedPatterns?: string[]
	}> {
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const mongoCfg = this.host.config.mongodb!
		const { writeStructuredMemory: writeFn } = await import(
			"./mongodb-structured-memory.js"
		)
		return writeFn({
			db: this.host.db,
			prefix: this.host.prefix,
			entry: {
				...entry,
				workspaceDir: this.host.workspaceDir,
				// Default sourceAgent to user when caller does not supply one
				sourceAgent: entry.sourceAgent ?? {
					id: entry.agentId,
					name: "user",
				},
			},
			embeddingMode: mongoCfg.embeddingMode,
			admission,
			client: this.host.client,
			// P4.4.1: session-scope TTL default (off unless explicitly enabled).
			ttl: mongoCfg.ttl,
			// C-008: the facade path always enforces injection classification —
			// the "skip" overrule is reserved for the internal
			// promoteQuarantined flow (human review), which calls the
			// standalone writer directly.
			...(searchWriteToken ? { searchWriteToken } : {}),
		})
	}

	async writeProcedure(
		entry: ProcedureEntry,
		options?: { searchBarrier?: SearchBarrierRequest },
	): Promise<{
		upserted: boolean
		id: string
		/** True when the procedure waits for review; `id` is then the row to review. */
		quarantined?: boolean
		/** INJECTION_PATTERNS ids that matched, present when quarantined. */
		matchedPatterns?: string[]
		searchBarrier?: SearchBarrierResult
	}> {
		if (entry.agentId !== this.host.agentId)
			throw new ErasureGateConflictError(this.host.agentId)
		const searchBarrier = options?.searchBarrier
		if (!searchBarrier) return this.persistProcedure(entry)
		return this.writeWithSearchBarrier("procedure", searchBarrier, (token) =>
			this.persistProcedure(entry, token),
		)
	}

	private async persistProcedure(
		entry: ProcedureEntry,
		searchWriteToken?: string,
	): Promise<{
		upserted: boolean
		id: string
		quarantined?: boolean
		matchedPatterns?: string[]
	}> {
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const mongoCfg = this.host.config.mongodb!
		const { writeProcedure: writeFn } = await import("./mongodb-procedures.js")
		return writeFn({
			db: this.host.db,
			prefix: this.host.prefix,
			entry: {
				...entry,
				workspaceDir: this.host.workspaceDir,
				// Default sourceAgent to user when caller does not supply one
				sourceAgent: entry.sourceAgent ?? {
					id: entry.agentId,
					name: "user",
				},
			},
			embeddingMode: mongoCfg.embeddingMode,
			client: this.host.client,
			admission,
			...(searchWriteToken ? { searchWriteToken } : {}),
		})
	}

	async getLifecycleItem(
		handle: MemoryStableHandle,
	): Promise<MemoryLifecycleItem | null> {
		if (handle.family === "structured") {
			const { getStructuredMemoryByHandle } = await import(
				"./mongodb-structured-memory.js"
			)
			return getStructuredMemoryByHandle({
				db: this.host.db,
				prefix: this.host.prefix,
				handle,
			})
		}
		const { getProcedureByHandle } = await import("./mongodb-procedures.js")
		return getProcedureByHandle({
			db: this.host.db,
			prefix: this.host.prefix,
			handle,
		})
	}

	async updateLifecycleItem(
		handle: MemoryStableHandle,
		patch: StructuredMemoryLifecyclePatch | ProcedureLifecyclePatch,
	): Promise<MemoryLifecycleItem | null> {
		if (handle.agentId !== this.host.agentId)
			throw new ErasureGateConflictError(this.host.agentId)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const mongoCfg = this.host.config.mongodb!
		if (handle.family === "structured") {
			const { updateStructuredMemoryByHandle } = await import(
				"./mongodb-structured-memory.js"
			)
			return updateStructuredMemoryByHandle({
				db: this.host.db,
				prefix: this.host.prefix,
				handle,
				patch: patch as StructuredMemoryLifecyclePatch,
				embeddingMode: mongoCfg.embeddingMode,
				client: this.host.client,
				admission,
			})
		}
		const { updateProcedureByHandle } = await import("./mongodb-procedures.js")
		return updateProcedureByHandle({
			db: this.host.db,
			prefix: this.host.prefix,
			handle,
			patch: patch as ProcedureLifecyclePatch,
			embeddingMode: mongoCfg.embeddingMode,
			client: this.host.client,
			admission,
		})
	}

	async invalidateLifecycleItem(
		handle: MemoryStableHandle,
		invalidatedBy?: Record<string, unknown>,
	): Promise<MemoryLifecycleItem | null> {
		if (handle.agentId !== this.host.agentId)
			throw new ErasureGateConflictError(this.host.agentId)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		if (handle.family === "structured") {
			const { invalidateStructuredMemoryByHandle } = await import(
				"./mongodb-structured-memory.js"
			)
			return invalidateStructuredMemoryByHandle({
				db: this.host.db,
				prefix: this.host.prefix,
				handle,
				...(invalidatedBy ? { invalidatedBy } : {}),
				client: this.host.client,
				admission,
			})
		}
		const { invalidateProcedureByHandle } = await import(
			"./mongodb-procedures.js"
		)
		return invalidateProcedureByHandle({
			db: this.host.db,
			prefix: this.host.prefix,
			handle,
			...(invalidatedBy ? { invalidatedBy } : {}),
			client: this.host.client,
			admission,
		})
	}

	/** Resolves an unnamed scope and its ref as a write that names none does. */
	private ownerOfIds(params: {
		scope?: MemoryScope
		scopeRef?: string
	}): ScopeIdentity {
		const scope =
			params.scope ??
			resolveDefaultScope({
				value: process.env.MEMONGO_DEFAULT_SCOPE,
				applyTo: "write",
			})
		const scopeRef = params.scopeRef?.trim()
		// These refs come from a session, user or tenant, which ids do not name.
		if (
			!scopeRef &&
			(scope === "session" || scope === "user" || scope === "tenant")
		) {
			const error = new Error(
				params.scope
					? `scopeRef is required for scope ${scope}`
					: `scopeRef is required: the default scope is ${scope} (MEMONGO_DEFAULT_SCOPE)`,
			)
			error.name = "ScopeRefMissingError"
			throw error
		}
		return resolveScopeIdentity({
			scope,
			scopeRef,
			agentId: this.host.agentId,
			workspaceDir: this.host.workspaceDir,
		})
	}

	/** The stored facts of one owner, or those still unconfirmed. */
	async listLifecycleItems(params: {
		scope?: MemoryScope
		scopeRef?: string
		state?: "active" | "unconfirmed"
		limit?: number
		offset?: number
	}): Promise<{ items: MemoryLifecycleItem[] | MemoryUnconfirmedFact[] }> {
		const owner = this.ownerOfIds(params)
		const { listFacts, listUnconfirmedFacts } = await import(
			"./mongodb-fact-list.js"
		)
		const list =
			params.state === "unconfirmed" ? listUnconfirmedFacts : listFacts
		return {
			items: await list({
				db: this.host.db,
				prefix: this.host.prefix,
				partition: { agentId: this.host.agentId, ...owner },
				limit: params.limit ?? 50,
				offset: params.offset ?? 0,
			}),
		}
	}

	/** Without a token a preview; with its token, deletion. */
	async forget(params: {
		scope?: MemoryScope
		scopeRef?: string
		ids: string[]
		token?: string
	}): Promise<ForgetPreview | ForgetReceipt> {
		const owner = this.ownerOfIds(params)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const { forgetMemories } = await import("./mongodb-forget.js")
		return forgetMemories({
			...params,
			...owner,
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			admission,
		})
	}

	async retract(params: {
		scope?: MemoryScope
		scopeRef?: string
		ids: string[]
	}): Promise<RetractReceipt> {
		const owner = this.ownerOfIds(params)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const { retractMemories } = await import("./mongodb-retract.js")
		return retractMemories({
			...params,
			...owner,
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			admission,
		})
	}

	async getLifecycleHistory(params: {
		handle: MemoryStableHandle
		limit?: number
	}): Promise<MemoryLifecycleHistoryEntry[]> {
		if (params.handle.family === "structured") {
			const { getStructuredMemoryHistoryByHandle } = await import(
				"./mongodb-structured-memory.js"
			)
			return getStructuredMemoryHistoryByHandle({
				db: this.host.db,
				prefix: this.host.prefix,
				handle: params.handle,
				limit: params.limit,
			}) as Promise<MemoryLifecycleHistoryEntry[]>
		}
		const { getProcedureHistoryByHandle } = await import(
			"./mongodb-procedures.js"
		)
		return getProcedureHistoryByHandle({
			db: this.host.db,
			prefix: this.host.prefix,
			handle: params.handle,
			limit: params.limit,
		}) as Promise<MemoryLifecycleHistoryEntry[]>
	}

	async reportProcedureOutcome(params: {
		handle: Extract<MemoryStableHandle, { family: "procedure" }>
		success: boolean
		note?: string
		actorRole?: MemoryActorRole
	}): Promise<Extract<MemoryLifecycleItem, { family: "procedure" }> | null> {
		if (params.handle.agentId !== this.host.agentId)
			throw new ErasureGateConflictError(this.host.agentId)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const { reportProcedureOutcomeByHandle } = await import(
			"./mongodb-procedures.js"
		)
		return reportProcedureOutcomeByHandle({
			db: this.host.db,
			prefix: this.host.prefix,
			handle: params.handle,
			success: params.success,
			note: params.note,
			actorRole: params.actorRole,
			admission,
		})
	}

	async applyMemoryFeedback(params: {
		handle: Extract<MemoryStableHandle, { family: "structured" }>
		signal: MemoryFeedbackSignal
		patch?: StructuredMemoryLifecyclePatch
		invalidatedBy?: Record<string, unknown>
		note?: string
		actorRole?: MemoryActorRole
	}): Promise<Extract<MemoryLifecycleItem, { family: "structured" }> | null> {
		if (params.handle.agentId !== this.host.agentId)
			throw new ErasureGateConflictError(this.host.agentId)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const mongoCfg = this.host.config.mongodb!
		const { applyStructuredMemoryFeedbackByHandle } = await import(
			"./mongodb-structured-memory.js"
		)
		return applyStructuredMemoryFeedbackByHandle({
			db: this.host.db,
			prefix: this.host.prefix,
			handle: params.handle,
			signal: params.signal,
			patch: params.patch,
			invalidatedBy: params.invalidatedBy,
			note: params.note,
			embeddingMode: mongoCfg.embeddingMode,
			client: this.host.client,
			admission,
			actorRole: params.actorRole,
		})
	}

	async selfEditBlock(params: {
		block: MemorySelfEditBlock
		action: MemorySelfEditAction
		content: string
	}): Promise<{
		upserted: boolean
		id: string
		/** C-008: true when the merged content was quarantined (user block). */
		quarantined?: boolean
		matchedPatterns?: string[]
	}> {
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const mongoCfg = this.host.config.mongodb!
		const { selfEditBlock: editFn } = await import("./mongodb-self-edit.js")
		return editFn({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			embeddingMode: mongoCfg.embeddingMode,
			client: this.host.client,
			block: params.block,
			action: params.action,
			content: params.content,
			admission,
		})
	}

	async synthesizeProfile(
		params: {
			sessionId?: string
			scope?: MemoryScope
			scopeRef?: string
			maxPerType?: number
			maxEntities?: number
			maxEpisodes?: number
			activityWindowMs?: number
		} = {},
	): Promise<ProfileSynthesis> {
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const scope = params.scope ?? "agent"
		return synthesizeProfile({
			admission,
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			scope,
			scopeRef:
				params.scopeRef ??
				resolveScopeRef({
					scope,
					agentId: this.host.agentId,
					sessionId: params.sessionId,
					workspaceDir: this.host.workspaceDir,
				}),
			maxPerType: params.maxPerType,
			maxEntities: params.maxEntities,
			maxEpisodes: params.maxEpisodes,
			activityWindowMs: params.activityWindowMs,
		})
	}

	async hydrateActiveSlate(
		params: {
			scope?: MemoryScope
			scopeRef?: string
			sessionId?: string
			maxItems?: number
		} = {},
	): Promise<MemoryActiveSlate> {
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const scope = params.scope ?? "agent"
		return hydrateActiveSlate({
			admission,
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			scope,
			scopeRef:
				params.scopeRef ??
				resolveScopeRef({
					scope,
					agentId: this.host.agentId,
					sessionId: params.sessionId,
					workspaceDir: this.host.workspaceDir,
				}),
			maxItems: params.maxItems,
		})
	}

	async buildDiscoveryProjection(
		request: MemoryDiscoveryProjectionRequest,
	): Promise<MemoryDiscoveryProjection> {
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const scope = request.scope ?? "agent"
		return buildDiscoveryProjection({
			admission,
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			kind: request.kind,
			query: request.query,
			scope,
			scopeRef:
				request.scopeRef ??
				resolveScopeRef({
					scope,
					agentId: this.host.agentId,
					sessionId: request.sessionId,
					workspaceDir: this.host.workspaceDir,
				}),
			maxItems: request.maxItems,
			timeRange: request.timeRange,
		})
	}

	async buildContextBundle(
		request: MemoryContextBundleRequest = {},
	): Promise<MemoryContextBundle> {
		const readAdmission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const scope = request.scope ?? "agent"
		const scopeRef =
			request.scopeRef ??
			resolveScopeRef({
				scope,
				agentId: this.host.agentId,
				sessionId: request.sessionId,
				workspaceDir: this.host.workspaceDir,
			})
		const mongoCfg = this.host.config.mongodb!
		const activeSources = getActiveSources(
			mongoCfg.sources,
			mongoCfg.kb.enabled && request.kbRestricted !== true,
		)
		const availablePaths = this.host.buildV2AvailablePaths(activeSources)
		const startedAt = Date.now()
		let bundleSearchTrace:
			| {
					pathsExecuted: string[]
					hitsByLane: Record<string, number>
					totalHits: number
			  }
			| undefined

		const capabilities = await this.host.requestCapabilities()
		const bundle = await composeContextBundle({
			admission: readAdmission,
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			scope,
			scopeRef,
			request,
			search: async (params) => {
				const result = await searchV2(
					this.host.db,
					this.host.prefix,
					params.query,
					this.host.agentId,
					{
						admission: readAdmission,
						availablePaths,
						hasEpisodes: mongoCfg.episodes.enabled,
						hasGraphData: mongoCfg.graph.enabled,
						maxResults: params.maxResults,
						searchOptions: {
							minScore: 0.1,
							numCandidates: mongoCfg.numCandidates,
							capabilities,
							fusionMethod: mongoCfg.fusionMethod,
							embeddingMode: mongoCfg.embeddingMode,
							queryEmbeddingModel: mongoCfg.queryEmbeddingModel,
							conversationEvidenceMode: mongoCfg.conversationEvidenceMode,
							graphMaxDepth: mongoCfg.graph.maxGraphDepth,
							conversationFilter: this.host.buildConversationChunkFilter({
								scope: params.scope,
								scopeRef: params.scopeRef,
							}),
							bridgeFilter: this.host.buildScopeAwareBridgeChunkFilter(
								activeSources,
								{
									scope: params.scope,
									scopeRef: params.scopeRef,
								},
							),
							bridgeMaxResults: this.host.getBridgeChunkBudget(
								params.maxResults,
							),
							scope: params.scope,
							scopeRef: params.scopeRef,
							kbAgentRefAllowed: request.kbAgentRefAllowed,
							conversationScope:
								params.scope === "session" && params.sessionId
									? { sessionKey: params.sessionId }
									: undefined,
							rerankConfig: mongoCfg.reranking,
							budget: mongoCfg.searchBudget,
						},
					},
				)
				const pairs = await findRoundPartners({
					db: this.host.db,
					prefix: this.host.prefix,
					agentId: this.host.agentId,
					scope: params.scope,
					scopeRef: params.scopeRef,
					results: result.results,
				})
				const annotated = annotateResultsWithTrust(
					[...result.results, ...pairs.partners.values()],
					{
						scope: params.scope,
						scopeRef: params.scopeRef,
						sessionKey:
							params.scope === "session" ? params.sessionId : undefined,
					},
				)
				const trustedResults = annotated
					.slice(0, result.results.length)
					.map(dateByValidFrom)
				const partners = new Map(
					[...pairs.partners.keys()].map((path, index) => [
						path,
						annotated[result.results.length + index],
					]),
				)
				bundleSearchTrace = {
					pathsExecuted: result.metadata.pathsExecuted,
					hitsByLane: result.metadata.resultsByPath,
					totalHits: trustedResults.length,
				}
				return {
					results: trustedResults,
					partners,
					turnOrder: pairs.order,
					pathsExecuted: result.metadata.pathsExecuted,
					trustSummary: summarizeTrust(trustedResults),
					// X-09: the search's lane rows, status and throttle marker
					// reach the bundle instead of being dropped here.
					...(result.metadata.laneOutcomes
						? { laneOutcomes: result.metadata.laneOutcomes }
						: {}),
					...(result.metadata.outcomeStatus
						? { outcomeStatus: result.metadata.outcomeStatus }
						: {}),
					...(result.metadata.throttled
						? { throttled: result.metadata.throttled }
						: {}),
					failures: pairs.failures,
				}
			},
		})
		void recordRecallTrace({
			admission: readAdmission,
			db: this.host.db,
			prefix: this.host.prefix,
			// RET-21: the context-bundle trace obeys the same diagnostic
			// privacy policy as every other query-bearing store.
			privacyMode: mongoCfg.relevance.telemetry.queryPrivacyMode,
			trace: {
				agentId: this.host.agentId,
				scope,
				scopeRef,
				query: request.query?.trim() || "(context-bundle)",
				lanesUsed:
					bundleSearchTrace?.pathsExecuted ?? bundle.metadata.pathsExecuted,
				lanesSkipped: Array.from(availablePaths).filter(
					(path) =>
						!(
							bundleSearchTrace?.pathsExecuted ?? bundle.metadata.pathsExecuted
						).includes(path),
				),
				totalHits: bundleSearchTrace?.totalHits ?? 0,
				latencyMs: Date.now() - startedAt,
				hitsByLane: bundleSearchTrace?.hitsByLane ?? {},
				topHitIds: [],
				tokenBudgetUsed: bundle.metadata.estimatedTokensUsed,
				bundleMode: request.mode ?? "full",
			},
		}).catch((err) =>
			log.warn(
				"buildContextBundle recall trace write failed",
				settledFailureMeta(err),
			),
		)
		return bundle
	}

	async recallConversation(
		request: Omit<ConversationRecallRequest, "agentId">,
	): Promise<ConversationRecallResponse> {
		requireTenantIdentity("recallConversation", {
			...request,
			agentId: this.host.agentId,
		})
		// M2 review R3: recall reads tenant events, so it takes the same
		// erasure admission as readFile and KB search. A gate already closed is
		// the typed ErasureGateConflictError (409 ERASURE_IN_PROGRESS on the
		// route), never an empty or a partial answer.
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		// M2 decision 8: a querying recall is one hybrid lane on the events
		// indexes and never runs against one observed unhealthy at admission.
		// A query-less recall is a plain find and reads no Search index.
		if (request.query?.trim()) {
			await assertCollectionIndexesHealthy(["events"], "recall")
		}
		const nativeBitemporalVectorPrefilter =
			await this.host.refreshNativeBitemporalVectorPrefilter()
		const response = await recallConversationCore({
			db: this.host.db,
			prefix: this.host.prefix,
			request: {
				...request,
				agentId: this.host.agentId,
			},
			vectorIndexName: `${this.host.prefix}events_vector`,
			textIndexName: `${this.host.prefix}events_text`,
			queryEmbeddingModel:
				this.host.config?.mongodb?.queryEmbeddingModel ?? INDEX_AUTOEMBED_MODEL,
			nativeBitemporalVectorPrefilter,
		})
		// The admission above only proves erasure had not begun when this read
		// started. Re-check the gate at the return boundary, so events read
		// while erasure began are never returned; a denial is the same typed
		// conflict, never the answer.
		await withFencedWrite({
			db: this.host.db,
			prefix: this.host.prefix,
			token: admission,
			fn: async () => undefined,
		})
		return response
	}

	async refreshNativeBitemporalVectorPrefilter(): Promise<boolean> {
		const now = Date.now()
		if (!Number.isFinite(this.host.nativeBitemporalPrefilterCheckedAt)) {
			this.host.nativeBitemporalPrefilterCheckedAt = now
			return this.host.nativeBitemporalVectorPrefilter === true
		}
		if (now - this.host.nativeBitemporalPrefilterCheckedAt < 60_000) {
			return this.host.nativeBitemporalVectorPrefilter
		}
		this.host.nativeBitemporalPrefilterCheckedAt = now
		// G4-77: a readiness probe that cannot answer propagates; it used to be
		// caught and silently disable the prefilter.
		const collection = eventsCollection(this.host.db, this.host.prefix)
		this.host.nativeBitemporalVectorPrefilter =
			await isEventsVectorBitemporalPrefilterReady(
				collection,
				`${this.host.prefix}events_vector`,
			)
		return this.host.nativeBitemporalVectorPrefilter
	}

	async traceChain(params: {
		factId: string
		collection: string
		scope: MemoryScope
		scopeRef: string
		options?: { maxDepth?: number }
	}) {
		return traceReasoningChain({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			scope: params.scope,
			scopeRef: params.scopeRef,
			factId: params.factId,
			collection: params.collection,
			options: params.options,
		})
	}

	async scanNovelty(params?: {
		limit?: number
		scope?: string
		scopeRef?: string
	}) {
		return scanNovelty({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			options: params,
		})
	}

	async consolidate(params?: {
		maxEvents?: number
		minCombinedScore?: number
		llmDedup?: boolean
		scope?: MemoryScope
		scopeRef?: string
	}) {
		resolveConsolidationMaxEvents(params?.maxEvents)
		const admission = await captureAdmissionToken({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
		})
		const startedAt = new Date()
		const runId = randomUUID()
		const jobId = `consolidation-${runId}`
		let jobTrackingEnabled = false
		const job = {
			jobId,
			jobType: "consolidation" as const,
			agentId: this.host.agentId,
			status: "running" as const,
			createdAt: startedAt,
			startedAt,
			admissionEpoch: admission.epoch,
			// Tracking prevents the standing worker from claiming a live synchronous run.
			tracking: true,
			metadata: params ? { ...params } : undefined,
		}
		try {
			await withFencedWrite({
				db: this.host.db,
				prefix: this.host.prefix,
				token: admission,
				fn: (session) =>
					createMemoryJob({
						db: this.host.db,
						prefix: this.host.prefix,
						session,
						job,
					}),
			})
			jobTrackingEnabled = true
		} catch (err) {
			if (isErasureGateConflictError(err) || isMalformedGateError(err))
				throw err
			log.warn(
				`createMemoryJob failed for ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
			)
		}
		try {
			const result = await consolidateMemory({
				db: this.host.db,
				prefix: this.host.prefix,
				agentId: this.host.agentId,
				options: params,
				admission,
			})
			const scope = params?.scope ?? "agent"
			const scopeRef =
				params?.scopeRef ??
				resolveScopeRef({
					scope,
					agentId: this.host.agentId,
					workspaceDir: this.host.workspaceDir,
				})
			try {
				await invalidateQueryCache({
					db: this.host.db,
					prefix: this.host.prefix,
					agentId: this.host.agentId,
					scope,
					scopeRef,
				})
			} catch (err) {
				// The run finished and committed before the cache write failed.
				throw attachCommitReport(err, {
					commitState: "committed",
					commit: {
						operation: "consolidate",
						runId: result.runId,
						eventsProcessed: result.eventsProcessed,
						factsPromoted: result.factsPromoted,
						factsInferred: result.factsInferred ?? 0,
						factsMerged: result.factsMerged ?? 0,
						factsPruned: result.factsPruned,
					},
				})
			}
			if (jobTrackingEnabled) {
				try {
					await updateMemoryJob({
						db: this.host.db,
						prefix: this.host.prefix,
						jobId,
						agentId: this.host.agentId,
						status: "completed",
						completedAt: new Date(),
						durationMs: result.durationMs,
						inputCount: result.eventsProcessed,
						outputCount: result.factsInferred,
						metadata: {
							...(params ? { ...params } : {}),
							runId: result.runId,
							factsPruned: result.factsPruned,
							conflictsResolved: result.conflictsResolved,
						},
					})
				} catch (err) {
					log.warn(
						`updateMemoryJob failed for ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
					)
				}
			}
			return result
		} catch (err) {
			if (jobTrackingEnabled) {
				try {
					await updateMemoryJob({
						db: this.host.db,
						prefix: this.host.prefix,
						jobId,
						agentId: this.host.agentId,
						status: "failed",
						completedAt: new Date(),
						durationMs: Date.now() - startedAt.getTime(),
						error: err instanceof Error ? err.message : String(err),
						metadata: params ? { ...params } : undefined,
					})
				} catch (updateErr) {
					log.warn(
						`updateMemoryJob failed for ${jobId}: ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`,
					)
				}
			}
			throw err
		}
	}

	async listRecallTraces(params?: { limit?: number }) {
		return listRecallTraces({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			limit: params?.limit,
		})
	}

	async getRecallTrace(params: { traceId: string }) {
		return getRecallTrace({
			db: this.host.db,
			prefix: this.host.prefix,
			traceId: params.traceId,
			agentId: this.host.agentId,
		})
	}

	async listMemoryJobs(params?: {
		status?: import("./types.js").MemoryJobStatus
		limit?: number
		jobType?: import("./types.js").MemoryJobType
	}) {
		return listMemoryJobs({
			db: this.host.db,
			prefix: this.host.prefix,
			agentId: this.host.agentId,
			status: params?.status,
			limit: params?.limit,
			jobType: params?.jobType,
		})
	}

	async getMemoryJob(params: { jobId: string }) {
		return getMemoryJob({
			db: this.host.db,
			prefix: this.host.prefix,
			jobId: params.jobId,
			agentId: this.host.agentId,
		})
	}
}
