import {
	type MemongoClient,
	type MemongoUserId,
	UserIdentityError,
} from "@memongo/client"
/**
 * Vercel AI SDK–compatible tool definitions that call the Memongo HTTP API
 * (same integration role as @supermemory/tools).
 */
import {
	CHAIN_TRACE_COLLECTION_VALUES_TUPLE,
	CONTEXT_BUNDLE_MODE_VALUES_TUPLE,
	MEMORY_SCOPE_VALUES_TUPLE,
	withUntrustedMemoryProvenance,
} from "@memongo/lib"
import { tool, type Tool } from "ai"
import { z } from "zod"

/**
 * Canonical scope enum from the single contract source (@memongo/lib, P2.2).
 * Previously re-typed at six sites in this file.
 */
const memoryScopeSchema = z.enum(MEMORY_SCOPE_VALUES_TUPLE)
/**
 * WS-08 / C-013: canonical context-bundle modes from the same single source
 * the engine, API, and MCP server validate against.
 */
const contextBundleModeSchema = z.enum(CONTEXT_BUNDLE_MODE_VALUES_TUPLE)
/**
 * WS-08 / C-015: canonical chain-trace collections (the set the engine can
 * actually traverse). Previously `z.string()`, which let any plausible
 * collection name through to the API instead of failing at the tool
 * boundary with the valid set in the error.
 */
const chainTraceCollectionSchema = z.enum(CHAIN_TRACE_COLLECTION_VALUES_TUPLE)

/* ------------------------------------------------------------------ */
/*  SDK middleware re-exports                                          */
/* ------------------------------------------------------------------ */

export { withMemongo, type MemongoCoreOptions } from "./vercel/index.js"
export { createOpenAIMiddleware } from "./openai/index.js"

const searchSchema = z.object({
	query: z.string(),
	sessionKey: z.string().optional(),
	agentId: z.string().optional(),
	limit: z.number().optional(),
	minScore: z.number().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
})

const searchKbSchema = z.object({
	query: z.string(),
	agentId: z.string().optional(),
	limit: z.number().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
})

const readFileSchema = z.object({
	relPath: z.string(),
	agentId: z.string().optional(),
	from: z.number().optional(),
	lines: z.number().optional(),
})

const addSchema = z.object({
	content: z.string(),
	agentId: z.string().optional(),
	sessionId: z.string().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
})

const isoTime = z.union([z.iso.datetime(), z.iso.datetime({ precision: -1 })])

// The union stays out of the JSON schema: a model needs the format, not two patterns.
const timestampSchema = z
	.string()
	.refine((value) => isoTime.safeParse(value).success, "Invalid datetime")
	.meta({ format: "date-time" })

const writeEventSchema = z.object({
	role: z.enum(["user", "assistant", "system", "tool"]),
	body: z.string(),
	agentId: z.string().optional(),
	sessionId: z.string().optional(),
	timestamp: timestampSchema.optional(),
	validAt: timestampSchema.optional(),
	invalidAt: timestampSchema.optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
})

const profileSchema = z.object({
	agentId: z.string().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
})

const contextBundleSchema = z.object({
	query: z.string().optional(),
	agentId: z.string().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
	sessionId: z.string().optional(),
	tokenBudget: z.number().optional(),
	maxActiveItems: z.number().optional(),
	maxEvidenceItems: z.number().optional(),
	maxRecentEvents: z.number().optional(),
	includeDiscoveryProjection: z.boolean().optional(),
	discoveryKind: z
		.enum([
			"entity-brief",
			"topic-brief",
			"what-changed",
			"contradiction-report",
		])
		.optional(),
	includeProfile: z.boolean().optional(),
	timeRange: z
		.object({
			preset: z.string().optional(),
			start: z.string().optional(),
			end: z.string().optional(),
		})
		.optional(),
	mode: contextBundleModeSchema.optional(),
})

const recallConversationSchema = z.object({
	query: z.string().optional(),
	agentId: z.string().optional(),
	scope: memoryScopeSchema,
	scopeRef: z.string().min(1),
	sessionId: z.string().optional(),
	roles: z.array(z.enum(["user", "assistant", "system", "tool"])).optional(),
	startTime: z.string().optional(),
	endTime: z.string().optional(),
	asOf: z.string().optional(),
	timezone: z.string().optional(),
	includeToolMessages: z.boolean().optional(),
	limit: z.number().int().positive().max(200).optional(),
})

const lifecycleScopeSchema = memoryScopeSchema

const lifecycleStateSchema = z.enum(["active", "invalidated", "conflicted"])

const sourceAgentSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	runId: z.string().optional(),
})

const structuredHandleSchema = z.object({
	family: z.literal("structured"),
	id: z.string().min(1),
	agentId: z.string().min(1),
	scope: lifecycleScopeSchema,
	scopeRef: z.string().min(1),
	revision: z.number().int().positive(),
	state: lifecycleStateSchema,
	validFrom: z.string().optional(),
	validTo: z.string().optional(),
	updatedAt: z.string().optional(),
	structured: z.object({
		type: z.string().min(1),
		key: z.string().min(1),
	}),
})

const procedureHandleSchema = z.object({
	family: z.literal("procedure"),
	id: z.string().min(1),
	agentId: z.string().min(1),
	scope: lifecycleScopeSchema,
	scopeRef: z.string().min(1),
	revision: z.number().int().positive(),
	state: lifecycleStateSchema,
	validFrom: z.string().optional(),
	validTo: z.string().optional(),
	updatedAt: z.string().optional(),
	procedure: z.object({
		procedureId: z.string().min(1),
	}),
})

const lifecycleHandleSchema = z.union([
	structuredHandleSchema,
	procedureHandleSchema,
])

const structuredLifecyclePatchSchema = z
	.object({
		value: z.string().optional(),
		context: z.string().optional(),
		confidence: z.number().optional(),
		source: z.string().optional(),
		sessionId: z.string().optional(),
		tags: z.array(z.string()).optional(),
		salience: z.string().optional(),
		temporalScope: z.string().optional(),
		provenance: z.record(z.string(), z.unknown()).optional(),
		sourceEventIds: z.array(z.string()).optional(),
		validTo: z.string().optional(),
		reviewAt: z.string().optional(),
		lastConfirmedAt: z.string().optional(),
		sourceReliability: z.number().optional(),
		sourceAgent: sourceAgentSchema.optional(),
		artifact: z.record(z.string(), z.unknown()).optional(),
	})
	.refine((value) => Object.keys(value).length > 0, {
		message: "patch must contain at least one supported field",
	})

const procedureLifecyclePatchSchema = z
	.object({
		name: z.string().optional(),
		intentTags: z.array(z.string()).optional(),
		triggerQueries: z.array(z.string()).optional(),
		steps: z.array(z.string()).optional(),
		successSignals: z.array(z.string()).optional(),
		confidence: z.number().optional(),
		provenance: z.record(z.string(), z.unknown()).optional(),
		sourceEventIds: z.array(z.string()).optional(),
		sourceAgent: sourceAgentSchema.optional(),
	})
	.refine((value) => Object.keys(value).length > 0, {
		message: "patch must contain at least one supported field",
	})

const lifecycleGetSchema = z.object({
	handle: lifecycleHandleSchema,
})

const lifecycleUpdateSchema = z.union([
	z.object({
		handle: structuredHandleSchema,
		patch: structuredLifecyclePatchSchema,
	}),
	z.object({
		handle: procedureHandleSchema,
		patch: procedureLifecyclePatchSchema,
	}),
])

const lifecycleDeleteSchema = z.object({
	handle: lifecycleHandleSchema,
	invalidatedBy: z.record(z.string(), z.unknown()).optional(),
})

const lifecycleHistorySchema = z.object({
	handle: lifecycleHandleSchema,
	limit: z.number().int().positive().max(200).optional(),
})

const actorRoleSchema = z.enum(["user", "assistant", "system"])

const procedureOutcomeSchema = z.object({
	handle: procedureHandleSchema,
	success: z.boolean(),
	note: z.string().optional(),
	actorRole: actorRoleSchema.optional(),
})

const memoryFeedbackSchema = z.union([
	z.object({
		handle: structuredHandleSchema,
		signal: z.literal("confirm"),
		note: z.string().optional(),
		actorRole: actorRoleSchema.optional(),
	}),
	z.object({
		handle: structuredHandleSchema,
		signal: z.literal("correct"),
		patch: structuredLifecyclePatchSchema,
		note: z.string().optional(),
		actorRole: actorRoleSchema.optional(),
	}),
	z.object({
		handle: structuredHandleSchema,
		signal: z.literal("irrelevant"),
		invalidatedBy: z.record(z.string(), z.unknown()).optional(),
		note: z.string().optional(),
		actorRole: actorRoleSchema.optional(),
	}),
])

const memoryIdsSchema = z.object({
	ids: z.array(z.string().min(1)).min(1).max(100),
	agentId: z.string().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
})

const forgetSchema = memoryIdsSchema.extend({
	token: z.string().min(1).optional(),
})

const statusSchema = z.object({
	agentId: z.string().optional(),
})

const conversationImportSchema = z.object({
	datasetPath: z.string().min(1),
	agentId: z.string().optional(),
	scope: memoryScopeSchema.optional(),
	scopeRef: z.string().optional(),
	limitConversations: z.number().int().positive().optional(),
	limitTurnsPerConversation: z.number().int().positive().optional(),
})

const accessTrendsSchema = z.object({
	agentId: z.string().optional(),
	collection: z
		.enum([
			"events",
			"structured_mem",
			"procedures",
			"episodes",
			"entities",
			"relations",
		])
		.optional(),
	memoryIds: z.array(z.string().min(1)).optional(),
	windowDays: z.number().int().positive().optional(),
	limit: z.number().int().min(1).max(100).optional(),
})

const accessSummariesSchema = z.object({
	agentId: z.string().optional(),
	collection: z.enum([
		"events",
		"structured_mem",
		"procedures",
		"episodes",
		"entities",
		"relations",
	]),
	memoryIds: z.array(z.string().min(1)).min(1),
	windowDays: z.number().int().positive().optional(),
})

export type MemongoToolSet = Record<string, Tool>

const OWNER_FIELDS = ["agentId", "scope", "scopeRef"]

type ObjectSchema = z.ZodObject<z.ZodRawShape>

function eachObject(
	schema: z.ZodTypeAny,
	change: (object: ObjectSchema) => z.ZodTypeAny,
): z.ZodTypeAny {
	if (schema instanceof z.ZodObject) return change(schema)
	const { options } = schema as z.ZodUnion<[ObjectSchema, ObjectSchema]>
	return z.union(
		options.map(change) as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]],
	)
}

function ownerless(object: ObjectSchema): z.ZodTypeAny {
	const owned = OWNER_FIELDS.filter((field) => field in object.shape)
	return object
		.omit(Object.fromEntries(owned.map((field) => [field, true])))
		.strict()
}

const USER_ID_REFUSED =
	"userId is not a tool argument; pin the tools with createMemongoTools(client, { userId })"

/**
 * Refuses a `userId` before the schema would strip it. A preprocess step leaves
 * the JSON schema sent to the model exactly as the declared one.
 */
function refusingUserId(declared: z.ZodTypeAny): z.ZodTypeAny {
	return z.preprocess((input, ctx) => {
		if ((input as { userId?: unknown } | undefined)?.userId !== undefined) {
			ctx.addIssue({ code: "custom", message: USER_ID_REFUSED })
		}
		return input
	}, declared)
}

/**
 * A `userId` argument is refused, never dropped: dropping it would reach shared
 * memory. A pinned model is also offered no owner to choose, and an argument it
 * was not offered is refused. Handles are checked by the client.
 */
function guardOwner(tools: MemongoToolSet, pinned: boolean): MemongoToolSet {
	return Object.fromEntries(
		Object.entries(tools).map(([name, definition]) => {
			const execute = definition.execute
			if (!execute) return [name, definition]
			const declared = definition.inputSchema as z.ZodTypeAny
			const accepted = pinned ? eachObject(declared, ownerless) : declared
			return [
				name,
				{
					...definition,
					inputSchema: pinned ? accepted : refusingUserId(declared),
					execute: async (
						input: Record<string, unknown>,
						options: Parameters<typeof execute>[1],
					) => {
						if (input.userId !== undefined) {
							throw new UserIdentityError(USER_ID_REFUSED)
						}
						// Unpinned, an input the schema rejects is passed on as before.
						const parsed = accepted.safeParse(input)
						if (pinned && !parsed.success) throw parsed.error
						return execute(parsed.success ? parsed.data : input, options)
					},
				} as Tool,
			]
		}),
	)
}

// JavaScript callers pass what the type forbids, and anything read as "no id"
// would leave the tools unpinned.
function assertKnownOptions(options: unknown): void {
	if (options === undefined) return
	const prototype =
		options === null || typeof options !== "object"
			? undefined
			: Object.getPrototypeOf(options)
	if (prototype !== Object.prototype && prototype !== null) {
		throw new Error(
			"createMemongoTools: options must be a plain object or left out",
		)
	}
	const unknown = Reflect.ownKeys(options as object).find(
		(key) => key !== "userId" && key !== "allowForget",
	)
	if (unknown !== undefined) {
		throw new Error(
			`createMemongoTools: unknown option ${String(unknown)}; the options are userId and allowForget`,
		)
	}
}

/**
 * `userId` pins the tools to one user's memory, as does a client that is
 * already pinned. A missing or blank id throws; it is never an unpinned set.
 * `allowForget` adds the tool that deletes memories for good.
 */
export function createMemongoTools(
	client: MemongoClient,
	options?:
		| { userId: MemongoUserId; allowForget?: boolean }
		| { userId?: never; allowForget: boolean },
): MemongoToolSet {
	assertKnownOptions(options)
	// Options that name no switch are a lost or misspelled id.
	const pins = options && ("userId" in options || !("allowForget" in options))
	const bound = pins ? client.withUser(options.userId as MemongoUserId) : client
	return guardOwner(
		{
			...memoryTools(bound),
			...(options?.allowForget === true ? forgetTool(bound) : {}),
		},
		bound.userId !== undefined,
	)
}

function forgetTool(client: MemongoClient): MemongoToolSet {
	return {
		memongo_forget: tool({
			description:
				'Delete memories for good. Use only when the user asks to delete or erase ("delete that", "forget my address"); when something merely changed, use memongo_retract. Two calls: without token it deletes nothing and returns a preview (items, related, missing, token). Show it to the user, then call again with the ids to delete and the token. related can also list later replies that use words of a forgotten message or fact and may repeat it; to delete one, preview again with its id as well. Name the scope and scopeRef you searched with, or the ids come back as missing. A fact can come back while its message stays, so check related for that message. Documents and memory files are not checked; remove the text at its source. Backups and files on disk are not touched.',
			inputSchema: forgetSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.forget(input)),
		}),
	}
}

function memoryTools(client: MemongoClient): MemongoToolSet {
	return {
		memongo_search: tool({
			description: "Search Memongo memory (MongoDB-backed hybrid retrieval).",
			inputSchema: searchSchema,
			execute: async (input) => {
				const { results, degradation } = await client.search(input)
				// C-019: pass the degradation marker through so the model can
				// tell "throttled/auth failure" apart from "no memories found".
				// C-040: label the payload as untrusted memory (first field).
				return withUntrustedMemoryProvenance(
					degradation ? { results, degradation } : { results },
				)
			},
		}),
		memongo_search_kb: tool({
			description: "Search Memongo knowledge base chunks only.",
			inputSchema: searchKbSchema,
			execute: async (input) => {
				const { results, degradation } = await client.searchKB({
					query: input.query,
					agentId: input.agentId,
					limit: input.limit,
					scope: input.scope,
					scopeRef: input.scopeRef,
				})
				// C-019 degradation passthrough + C-040 untrusted-memory label.
				return withUntrustedMemoryProvenance(
					degradation ? { results, degradation } : { results },
				)
			},
		}),
		memongo_read_file: tool({
			description:
				"Read a memory file path or structured: URI (memory_get parity). Tenant locators need ?scope=<scope>&scopeRef=<scopeRef> on relPath.",
			inputSchema: readFileSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.readFile(input)),
		}),
		memongo_add: tool({
			description: "Append a user message to conversational memory.",
			inputSchema: addSchema,
			execute: async (input) => client.add(input),
		}),
		memongo_write_event: tool({
			description: "Write a full conversation event (any role).",
			inputSchema: writeEventSchema,
			execute: async (input) => client.writeEvent(input),
		}),
		memongo_retract: tool({
			description:
				'Mark memories as no longer true; their history stays. Use when the user says something changed or was wrong ("that is no longer true", "I moved", "not anymore"), then write the new fact. Takes message, fact and procedure ids as search results and context lines show them. Name the scope and scopeRef you searched with, or the ids come back as missing. Nothing is deleted: when the user asks you to delete something, retracting is not enough, so tell them.',
			inputSchema: memoryIdsSchema,
			execute: async (input) => client.retract(input),
		}),
		memongo_profile: tool({
			description: "Synthesize a profile from Memongo memory.",
			inputSchema: profileSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.profile(input)),
		}),
		memongo_build_context_bundle: tool({
			description:
				"Build a prompt-ready Memongo context bundle from durable memory and recent events.",
			inputSchema: contextBundleSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.buildContextBundle(input)),
		}),
		memongo_recall_conversation: tool({
			description:
				"Search past conversation messages by content, session, role, and exact time range. Use ISO 8601 timestamps; date-only values should include timezone when local day boundaries matter.",
			inputSchema: recallConversationSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.recallConversation(input)),
		}),
		memongo_lifecycle_get: tool({
			description:
				"Get the current structured memory or procedure referenced by a stable lifecycle handle.",
			inputSchema: lifecycleGetSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.getLifecycleItem(input)),
		}),
		memongo_lifecycle_update: tool({
			description:
				"Update a structured memory or procedure via its stable lifecycle handle. Reuses revision history instead of overwriting in place.",
			inputSchema: lifecycleUpdateSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.updateLifecycleItem(input)),
		}),
		memongo_lifecycle_delete: tool({
			description:
				"Delete a memory item using Memongo lifecycle semantics. This invalidates the current version and preserves history instead of hard-deleting it.",
			inputSchema: lifecycleDeleteSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.deleteLifecycleItem(input)),
		}),
		memongo_lifecycle_history: tool({
			description:
				"Fetch ordered revision history for a structured memory or procedure from its stable lifecycle handle.",
			inputSchema: lifecycleHistorySchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance({
					items: await client.getLifecycleHistory(input),
				}),
		}),
		memongo_procedure_outcome: tool({
			description:
				"Record whether a procedure succeeded or failed using its stable handle. Updates success/failure counters without bypassing the canonical procedure record.",
			inputSchema: procedureOutcomeSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(
					await client.reportProcedureOutcome(input),
				),
		}),
		memongo_memory_feedback: tool({
			description:
				"Apply confirm/correct/irrelevant feedback to a structured memory using its stable handle. Confirm reinforces, correct routes through revision-aware updates, and irrelevant invalidates with history.",
			inputSchema: memoryFeedbackSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.applyMemoryFeedback(input)),
		}),
		memongo_status: tool({
			description: "Memory provider status (model, backend, health).",
			inputSchema: statusSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.status(input.agentId)),
		}),
		memongo_chain_trace: tool({
			description:
				"Trace the provenance chain of a derived fact back to source events.",
			inputSchema: z.object({
				factId: z.string(),
				collection: chainTraceCollectionSchema,
				scope: memoryScopeSchema,
				scopeRef: z.string().min(1),
				agentId: z.string().optional(),
				maxDepth: z.number().optional(),
			}),
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.traceChain(input)),
		}),
		memongo_novelty_scan: tool({
			description:
				"Scan for the most novel/surprising events using vector distance scoring.",
			inputSchema: z.object({
				agentId: z.string().optional(),
				limit: z.number().optional(),
				scope: memoryScopeSchema.optional(),
				scopeRef: z.string().optional(),
			}),
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.scanNovelty(input)),
		}),
		memongo_consolidate: tool({
			description:
				"Run consolidation over new events: injection screening, inference from stored facts, deduplication and pruning.",
			inputSchema: z.object({
				agentId: z.string().optional(),
				maxEvents: z.number().optional(),
				minCombinedScore: z.number().optional(),
				llmDedup: z.boolean().optional(),
				scope: memoryScopeSchema.optional(),
				scopeRef: z.string().optional(),
			}),
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.consolidate(input)),
		}),
		memongo_self_edit: tool({
			description:
				"Edit your own core memory blocks directly. Use 'user' for user preferences/profile, 'persona' for your identity/behavior, 'instructions' for task instructions. Changes persist across sessions.",
			inputSchema: z.object({
				block: z.enum(["user", "persona", "instructions"]),
				action: z.enum(["append", "replace", "prepend"]),
				content: z.string(),
				agentId: z.string().optional(),
			}),
			execute: async (input) => client.selfEdit(input),
		}),
		memongo_state_unified: tool({
			description:
				"Get all three state surfaces (profile, blocks, bundle) in one call.",
			inputSchema: z.object({
				agentId: z.string().optional(),
				scope: memoryScopeSchema.optional(),
				scopeRef: z.string().optional(),
			}),
			execute: async (input) =>
				withUntrustedMemoryProvenance(await client.state(input)),
		}),
		memongo_import_conversations: tool({
			description:
				"Import conversation history through the canonical writeConversationEvent() pipeline.",
			inputSchema: conversationImportSchema,
			execute: async (input) => client.importConversations(input),
		}),
		memongo_admin_access_trends: tool({
			description:
				"Inspect rolling 7-day access trends from the access_events time series collection.",
			inputSchema: accessTrendsSchema,
			execute: async (input) =>
				withUntrustedMemoryProvenance({
					items: await client.accessTrends(input),
				}),
		}),
		memongo_admin_access_summaries: tool({
			description:
				"Inspect aggregate access counts and last-access timestamps from the access_events time series collection.",
			inputSchema: accessSummariesSchema,
			execute: async (input) => client.accessSummaries(input),
		}),
		memongo_admin_list_traces: tool({
			description: "List recent recall traces for operator debugging.",
			inputSchema: z.object({
				agentId: z.string().optional(),
				limit: z.number().int().min(1).max(100).optional(),
			}),
			execute: async (input) =>
				withUntrustedMemoryProvenance({
					items: await client.listRecallTraces(input),
				}),
		}),
		memongo_admin_get_trace: tool({
			description: "Fetch one recall trace by traceId.",
			inputSchema: z.object({
				traceId: z.string().min(1),
				agentId: z.string().optional(),
			}),
			execute: async (input) => {
				const trace = await client.getRecallTrace(input)
				return trace && withUntrustedMemoryProvenance(trace)
			},
		}),
		memongo_list_jobs: tool({
			description: "List memory background jobs for an agent.",
			inputSchema: z.object({
				agentId: z.string().optional(),
				status: z
					.enum(["pending", "running", "completed", "failed", "cancelled"])
					.optional(),
				limit: z.number().int().min(1).max(100).optional(),
				jobType: z
					.enum([
						"consolidation",
						"extraction",
						"import",
						"materialization",
						"enrichment",
					])
					.optional(),
			}),
			execute: async (input) =>
				withUntrustedMemoryProvenance({ items: await client.listJobs(input) }),
		}),
		memongo_get_job: tool({
			description: "Fetch one memory job by jobId.",
			inputSchema: z.object({
				jobId: z.string().min(1),
				agentId: z.string().optional(),
			}),
			execute: async (input) => {
				const job = await client.getJob(input)
				return job && withUntrustedMemoryProvenance(job)
			},
		}),
	}
}
