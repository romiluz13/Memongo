/**
 * Public barrel for `@memongo/memory-engine`.
 *
 * P4.1 trim: the stable surface is the manager, its configuration, and the
 * request/response types of the memory API (~50 symbols). Everything that was
 * previously re-exported here (module-level helpers and collection accessors)
 * remains available during the deprecation window behind the explicit
 * `@memongo/memory-engine/internal` subpath (src/internal-barrel.ts) and is
 * slated for removal from the package surface in the next major version.
 * Benchmark and evaluation tooling lives outside the published package.
 */
export type {
	MemoryActorRole,
	MemoryBlock,
	MemoryBlockLabel,
	MemoryBlocks,
	MemoryContextBundle,
	MemoryContextBundleMode,
	MemoryContextBundleMetadata,
	MemoryContextBundleRequest,
	MemoryContextBundleSection,
	MemoryContextBundleSectionItem,
	MemoryContextBundleSectionKind,
	EvidenceCoverage,
	MemoryConversationScope,
	MemoryEmbeddingProbeResult,
	MemoryFeedbackSignal,
	MemoryProcedureStableHandle,
	MemoryProviderStatus,
	MemoryProceduralScope,
	MemoryReadResult,
	MemoryReferenceScope,
	MemorySearchClassification,
	MemorySearchDegradation,
	MemorySearchMetadata,
	MemorySearchMode,
	MemorySearchPass,
	ResolvedSearchConfig,
	SearchConfig,
	SearchFusionMethod,
	SearchHybridMode,
	SearchRecipe,
	MemorySearchRequest,
	MemorySearchResponse,
	MemorySearchResult,
	MemorySearchSourcePreference,
	MemorySearchTimeRange,
	MemorySearchTimeRangePreset,
	MemorySource,
	MemoryStructuredScope,
	MemoryStableHandle,
	MemoryStructuredStableHandle,
} from "./types.js"
export {
	MongoDBMemoryManager,
	type QuarantinedEntry,
	type QuarantineReviewReceipt,
	type QuarantineStatus,
	type RelevanceExplainResult,
	type TenantErasureReceipt,
	type UserErasureReceipt,
	type V2Status,
	type WriteConversationEventInput,
	type WriteConversationEventReceipt,
} from "./mongodb-manager.js"
export {
	type ForgetItem,
	type ForgetKind,
	type ForgetPreview,
	type ForgetReceipt,
	ForgetStaleError,
} from "./mongodb-forget.js"
export type { Unverified as ForgetUnverified } from "./mongodb-forget-copies.js"
export { ForgottenMessageError } from "./mongodb-forgotten-keys.js"
export { UnsupportedMemoryIdError } from "./mongodb-memory-ids.js"
export type { RetractReceipt } from "./mongodb-retract.js"
export {
	classifySearchError,
	SearchBudgetDeniedError,
	SearchLaneError,
	SearchLaneUnavailableError,
	type SearchBudgetReason,
	type SearchFailureReason,
	type SearchLane,
	type SearchLaneOutcome,
	type SearchLaneOutcomeStatus,
	type SearchNotApplicableReason,
	type SearchOutcomeReason,
	type SearchOutcomeStatus,
	type SearchOutcomeSummary,
	type SearchStage,
} from "./search-outcomes.js"
export type { SectionFailure } from "./section-failures.js"
export {
	isMemongoBootError,
	MemongoBootError,
	type MemongoBootFailureCode,
	type MemongoBootFailureDetail,
	safeBootText,
} from "./mongodb-boot-errors.js"
export type {
	BootPreflightReport,
	BootPreflightUnmet,
} from "./mongodb-boot-preflight.js"
export {
	closeAllMemorySearchManagers,
	getMemorySearchManager,
	type MemorySearchManagerResult,
} from "./search-manager.js"
export type {
	SearchBarrierReason,
	SearchBarrierRequest,
	SearchBarrierResult,
	SearchBarrierStatus,
	SearchBarrierTargetResult,
	SearchBarrierUnsupportedReason,
} from "./mongodb-search-barrier.js"

// ---------------------------------------------------------------------------
// State Family — unified view over profile + blocks + context bundle
// ---------------------------------------------------------------------------

import type { ProfileSynthesis } from "./mongodb-profile.js"
import type { MemoryBlocks, MemoryContextBundle } from "./types.js"

/**
 * The Memongo State Family — three coordinated views over the same memory system.
 * - `profile`: synthesized summary of structured memory (preferences, decisions, facts)
 * - `blocks`: always-loaded hot context for the current session (materialized from active-slate)
 * - `bundle`: token-budgeted assembly of all state views for LLM consumption
 */
export type MemoryStateFamily = {
	profile: ProfileSynthesis
	blocks: MemoryBlocks
	bundle: MemoryContextBundle
}
