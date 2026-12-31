#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { MemongoClient, MemongoClientError } from "@memongo/client"
import type {
	MemongoProcedureLifecyclePatch,
	MemongoProcedureStableHandle,
	MemongoStableHandle,
	MemongoStructuredLifecyclePatch,
	MemongoStructuredStableHandle,
} from "@memongo/client"
import {
	CONTEXT_BUNDLE_MODE_VALUES,
	CHAIN_TRACE_COLLECTION_VALUES,
	UNTRUSTED_MEMORY_PROVENANCE,
	isChainTraceCollectionValue,
	isContextBundleModeValue,
	isMemoryScopeValue,
	withUntrustedMemoryProvenance,
	type ChainTraceCollectionValue,
	type ContextBundleModeValue,
	type MemoryScopeValue,
} from "@memongo/lib"
import { isEntrypoint } from "./entrypoint.js"
import type { McpAuthScope } from "./auth.js"
import { startHttpTransport } from "./http-transport.js"
import {
	requiresAdmin,
	selectEnabledTools,
	toWireTool,
	toolCatalog,
} from "./tool-registry.js"
import { MEMONGO_SERVER_VERSION } from "./version.js"

const memongo = new MemongoClient({
	baseUrl: process.env.MEMONGO_API_URL,
	apiKey: process.env.MEMONGO_API_KEY,
	// Set but blank throws here, so the server never starts unpinned by mistake.
	...(process.env.MEMONGO_USER_ID === undefined
		? {}
		: { userId: process.env.MEMONGO_USER_ID }),
})

type MemongoMcpClient = typeof memongo

const RECALL_TOOL_NAMES = new Set([
	"memongo_recall_conversation",
	"memongo_recall_messages",
])
const LIFECYCLE_GET_TOOL_NAMES = new Set([
	"memongo_lifecycle_get",
	"memongo_memory_get",
])
const LIFECYCLE_UPDATE_TOOL_NAMES = new Set([
	"memongo_lifecycle_update",
	"memongo_memory_update",
])
const LIFECYCLE_DELETE_TOOL_NAMES = new Set([
	"memongo_lifecycle_delete",
	"memongo_memory_delete",
])
const LIFECYCLE_HISTORY_TOOL_NAMES = new Set([
	"memongo_lifecycle_history",
	"memongo_memory_history",
])
const IMPORT_TOOL_NAMES = new Set([
	"memongo_import_conversations",
	"memongo_import_conversation_history",
])

// P1.2: toolList remains the FULL catalog (all categories) for schema
// inspection and tests. What a host actually sees over the wire is governed
// by selectEnabledTools(process.env) in createMemongoServer below.
export const toolList = toolCatalog.map(toWireTool)

/**
 * P1.4: memory-policy block shipped in the MCP `initialize` response (the
 * spec's server `instructions` field). Works on any MCP host — no prompt
 * primitive support required. Tells the agent WHEN to save, WHEN to search,
 * and which tool to reach for.
 */
export const MEMONGO_SERVER_INSTRUCTIONS = `Memongo memory policy — when to SAVE and when to SEARCH:
- SAVE durable facts, user preferences, decisions, and project context with memongo_write_event (or memongo_write_structured for typed type+key facts). Do NOT save ephemeral chatter or transient task state.
- After saving an important event, call memongo_extract with its eventId to derive structured memories.
- SEARCH before answering questions about prior work, user preferences, or earlier decisions — and at every session start.
- Tool choice: memongo_search for quick semantic lookup; memongo_search_detailed when you need scores/provenance; memongo_recall_conversation for exact past messages with citations; memongo_build_context_bundle (mode wake-up) or memongo_profile at session start.`

const OWNER_ARGS = ["agentId", "scope", "scopeRef", "containerTag"]
/** A pinned server neither offers nor takes any of these. */
const PINNED_ARGS = ["userId", ...OWNER_ARGS]
/** Its `userId` names the user to delete, not who is asking. */
const ERASE_USER_TOOL = "memongo_erase_user"

/**
 * An argument the pinned server did not offer is refused, not dropped. Without
 * a pin, a `userId` argument would be dropped and reach the shared memory.
 */
function refuseOwnerArgs(
	name: string,
	args: Record<string, unknown>,
	pinned: boolean,
): void {
	if (!pinned) {
		if (args.userId !== undefined && name !== ERASE_USER_TOOL) {
			throw new Error(
				"userId is not a tool argument; pin the server with MEMONGO_USER_ID",
			)
		}
		return
	}
	const containers = [args, args.entry].filter(isPlainRecord)
	const field = PINNED_ARGS.find((arg) =>
		containers.some((container) => container[arg] !== undefined),
	)
	if (field) {
		throw new Error(
			`this server is pinned to one user (MEMONGO_USER_ID) and does not take ${field}`,
		)
	}
}

function withoutOwnerProperties(
	schema: Record<string, unknown>,
): Record<string, unknown> {
	const properties = {
		...(schema.properties as Record<string, Record<string, unknown>>),
	}
	for (const name of PINNED_ARGS) {
		delete properties[name]
	}
	if (properties.entry?.properties) {
		properties.entry = withoutOwnerProperties(properties.entry)
	}
	const required = (schema.required as string[] | undefined)?.filter(
		(name) => !PINNED_ARGS.includes(name),
	)
	return { ...schema, properties, ...(required ? { required } : {}) }
}

/**
 * P2.8: validate a raw `scope` argument against the canonical 6-value enum
 * (single contract source, @memongo/lib) BEFORE it reaches a typed position.
 * Several tools previously cast arbitrary strings to scope literals
 * (`args.scope as "user"`), letting an invalid scope flow through to the API
 * instead of failing here with a clear tool error.
 */
function readScopeArg(
	args: Record<string, unknown>,
): MemoryScopeValue | undefined {
	const scope = args.scope
	if (scope === undefined) {
		return undefined
	}
	if (typeof scope === "string" && isMemoryScopeValue(scope)) {
		return scope
	}
	throw new Error("scope must be session|user|agent|workspace|tenant|global")
}

/**
 * M2 T13: tenant-confined reads take the full tenant identity from the tool
 * arguments; an absent part is a tool error, never a read across every scope.
 */
function readTenantArgs(
	args: Record<string, unknown>,
	pinned: boolean,
): {
	scope?: MemoryScopeValue
	scopeRef?: string
} {
	// A pinned client supplies the tenant itself.
	if (pinned) {
		return {}
	}
	const scope = readScopeArg(args)
	const scopeRef = typeof args.scopeRef === "string" ? args.scopeRef.trim() : ""
	if (!scope || !scopeRef) {
		throw new Error("scope and scopeRef are required")
	}
	return { scope, scopeRef }
}

/**
 * WS-08 / C-013: validate a raw `mode` argument against the canonical
 * context-bundle modes (single contract source, @memongo/lib) BEFORE it
 * reaches the client call. The previous ternary (`args.mode === "wake-up" ?
 * "wake-up" : undefined`) silently coerced any other string — including a
 * typo of "full" — to a full bundle instead of failing with a tool error.
 */
function readModeArg(
	args: Record<string, unknown>,
): ContextBundleModeValue | undefined {
	const mode = args.mode
	if (mode === undefined) {
		return undefined
	}
	if (typeof mode === "string" && isContextBundleModeValue(mode)) {
		return mode
	}
	throw new Error(`mode must be one of ${CONTEXT_BUNDLE_MODE_VALUES.join("|")}`)
}

/**
 * WS-08 / C-015: validate a chain-trace `collection` argument against the
 * collections the engine can actually traverse. An unknown name previously
 * flowed straight to the API, whose 400 (C-015) would surface as an opaque
 * HTTP error instead of a tool error naming the valid set.
 */
function readChainCollectionArg(
	args: Record<string, unknown>,
): ChainTraceCollectionValue {
	const collection = args.collection
	if (
		typeof collection === "string" &&
		isChainTraceCollectionValue(collection)
	) {
		return collection
	}
	throw new Error(
		`collection must be one of ${CHAIN_TRACE_COLLECTION_VALUES.join("|")}`,
	)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * B2a: lifecycle handles are tenant-addressing identity — parse them into
 * the client's typed MemongoStableHandle instead of casting `args.handle`
 * through `as any` (which fabricated `{}` handles on malformed input and
 * pushed invalid tenant coordinates straight onto the wire). Field rules
 * mirror the API's readLifecycleHandle (routes/v1.ts).
 */
function readLifecycleHandleArg(
	args: Record<string, unknown>,
): MemongoStableHandle {
	const raw = args.handle
	if (!isPlainRecord(raw)) {
		throw new Error("handle must be an object")
	}
	const family = raw.family
	if (family !== "structured" && family !== "procedure") {
		throw new Error("handle.family must be structured|procedure")
	}
	const id = typeof raw.id === "string" ? raw.id.trim() : ""
	const agentId = typeof raw.agentId === "string" ? raw.agentId.trim() : ""
	const scope =
		typeof raw.scope === "string" && isMemoryScopeValue(raw.scope)
			? raw.scope
			: undefined
	const scopeRef = typeof raw.scopeRef === "string" ? raw.scopeRef.trim() : ""
	const revision =
		typeof raw.revision === "number" && Number.isInteger(raw.revision)
			? raw.revision
			: Number.NaN
	const state =
		raw.state === "active" ||
		raw.state === "invalidated" ||
		raw.state === "conflicted"
			? raw.state
			: undefined
	if (!id) {
		throw new Error("handle.id must be a non-empty string")
	}
	if (!agentId) {
		throw new Error("handle.agentId must be a non-empty string")
	}
	if (!scope) {
		throw new Error(
			"handle.scope must be session|user|agent|workspace|tenant|global",
		)
	}
	if (!scopeRef) {
		throw new Error("handle.scopeRef must be a non-empty string")
	}
	if (!(revision >= 1)) {
		throw new Error("handle.revision must be an integer >= 1")
	}
	if (!state) {
		throw new Error("handle.state must be active|invalidated|conflicted")
	}
	const optionalDates = {
		...(typeof raw.validFrom === "string" ? { validFrom: raw.validFrom } : {}),
		...(typeof raw.validTo === "string" ? { validTo: raw.validTo } : {}),
		...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
	}
	if (family === "structured") {
		const structured = raw.structured
		if (!isPlainRecord(structured)) {
			throw new Error("handle.structured must be an object with type and key")
		}
		const type =
			typeof structured.type === "string" ? structured.type.trim() : ""
		const key = typeof structured.key === "string" ? structured.key.trim() : ""
		if (!type || !key) {
			throw new Error(
				"handle.structured.type and handle.structured.key must be non-empty strings",
			)
		}
		const handle: MemongoStructuredStableHandle = {
			family,
			id,
			agentId,
			scope,
			scopeRef,
			revision,
			state,
			structured: { type, key },
			...optionalDates,
		}
		return handle
	}
	const procedure = raw.procedure
	if (!isPlainRecord(procedure)) {
		throw new Error("handle.procedure must be an object with procedureId")
	}
	const procedureId =
		typeof procedure.procedureId === "string"
			? procedure.procedureId.trim()
			: ""
	if (!procedureId) {
		throw new Error("handle.procedure.procedureId must be a non-empty string")
	}
	const handle: MemongoProcedureStableHandle = {
		family,
		id,
		agentId,
		scope,
		scopeRef,
		revision,
		state,
		procedure: { procedureId },
		...optionalDates,
	}
	return handle
}

/** B2a: patches stay opaque at this boundary (the API validates their shape
 * server-side, P2.8) but must at least be plain objects — never fabricated. */
function readPatchArg(args: Record<string, unknown>): Record<string, unknown> {
	if (!isPlainRecord(args.patch)) {
		throw new Error("patch must be an object")
	}
	return args.patch
}

// B2a: metadata is stored verbatim by the API, which rejects operator-shaped
// keys; the MCP boundary only enforces the plain-object shape and lets the
// API remain the authority on key validation.
function readMetadataArg(
	args: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const metadata = args.metadata
	if (metadata === undefined) {
		return undefined
	}
	if (isPlainRecord(metadata)) {
		return metadata
	}
	throw new Error("metadata must be an object")
}

// B2a: the client SDK's add input narrows metadata to primitive values
// (normalizeMetadata stringifies); enforce that contract at the boundary.
function readPrimitiveMetadataArg(
	args: Record<string, unknown>,
): Record<string, string | number | boolean | null> | undefined {
	const metadata = readMetadataArg(args)
	if (metadata === undefined) {
		return undefined
	}
	for (const [key, value] of Object.entries(metadata)) {
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		) {
			throw new Error(
				`metadata.${key} must be a string, number, boolean, or null`,
			)
		}
	}
	return metadata as Record<string, string | number | boolean | null>
}

// B2a: the KB filter feeds a MongoDB query server-side — validate the typed
// shape here (mirroring the API's kbFilterSchema) instead of casting through.
function readKbFilterArg(args: Record<string, unknown>):
	| {
			tags?: string[]
			category?: string
			source?: string
	  }
	| undefined {
	const raw = args.filter
	if (raw === undefined) {
		return undefined
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error(
			"filter must be an object with optional tags (string[]), category (string), and source (string)",
		)
	}
	const record = raw as Record<string, unknown>
	const tags = record.tags
	if (
		tags !== undefined &&
		(!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string"))
	) {
		throw new Error("filter.tags must be an array of strings")
	}
	if (record.category !== undefined && typeof record.category !== "string") {
		throw new Error("filter.category must be a string")
	}
	if (record.source !== undefined && typeof record.source !== "string") {
		throw new Error("filter.source must be a string")
	}
	return {
		...(tags ? { tags: tags as string[] } : {}),
		...(typeof record.category === "string"
			? { category: record.category }
			: {}),
		...(typeof record.source === "string" ? { source: record.source } : {}),
	}
}

class McpArgumentError extends Error {
	readonly code = "VALIDATION_ERROR"
}

function readFusionMethodArg(
	args: Record<string, unknown>,
): "scoreFusion" | "rankFusion" | undefined {
	const fusionMethod = args.fusionMethod
	if (fusionMethod === undefined) {
		return undefined
	}
	if (fusionMethod === "scoreFusion" || fusionMethod === "rankFusion") {
		return fusionMethod
	}
	throw new McpArgumentError("fusionMethod must be scoreFusion|rankFusion")
}

function readIdsArg(args: Record<string, unknown>): string[] {
	const ids = args.ids
	if (
		!Array.isArray(ids) ||
		ids.length === 0 ||
		!ids.every((id): id is string => typeof id === "string")
	) {
		throw new McpArgumentError("ids must be a non-empty array of memory ids")
	}
	return ids
}

function readSearchConfigArg(
	args: Record<string, unknown>,
): Parameters<MemongoMcpClient["searchDetailed"]>[0]["searchConfig"] {
	const searchConfig = args.searchConfig
	if (searchConfig !== null && typeof searchConfig === "object") {
		readFusionMethodArg(searchConfig as Record<string, unknown>)
	}
	return searchConfig as Parameters<
		MemongoMcpClient["searchDetailed"]
	>[0]["searchConfig"]
}

function toolErrorPayload(err: unknown) {
	const message = err instanceof Error ? err.message : String(err)
	if (err instanceof MemongoClientError) {
		return {
			error: message,
			status: err.status,
			...(err.code ? { code: err.code } : {}),
			...(err.outcomes ? { outcomes: err.outcomes } : {}),
			// M2 review D3: what the failed operation had already committed.
			...(err.commitState ? { commitState: err.commitState } : {}),
			...(err.commit ? { commit: err.commit } : {}),
		}
	}
	if (err instanceof McpArgumentError) {
		return { error: message, code: err.code }
	}
	return { error: message }
}

function jsonResult(payload: unknown, isError = false) {
	const structuredContent =
		payload !== null && typeof payload === "object"
			? Array.isArray(payload)
				? { items: payload }
				: (payload as Record<string, unknown>)
			: { value: payload }
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload) }],
		structuredContent,
		...(isError ? { isError: true } : {}),
	}
}

/**
 * C-040: retrieval tool results serialize the same untrusted stored-memory
 * payloads as the AI-SDK tools (search, KB search, detailed search,
 * read_file, profile, context bundle, conversation recall), so they carry
 * the same provenance label as the first field of the JSON payload — which
 * jsonResult then mirrors into structuredContent. The label is the
 * JSON-payload equivalent of ADR 0007's quarantine envelope preamble.
 */
function jsonMemoryResult(payload: unknown, isError = false) {
	return jsonResult(
		payload !== null && typeof payload === "object" && !Array.isArray(payload)
			? withUntrustedMemoryProvenance(payload as Record<string, unknown>)
			: {
					provenance: UNTRUSTED_MEMORY_PROVENANCE,
					[Array.isArray(payload) ? "items" : "value"]: payload,
				},
		isError,
	)
}

export function createMemongoServer(scope: McpAuthScope = "local"): Server {
	// P1.2 surface diet: default = core tools only; MEMONGO_MCP_ADMIN=1 adds
	// admin tools; MEMONGO_MCP_ALIASES=1 adds semantic aliases.
	// WS-01: over the HTTP transport the authenticated scope additionally
	// gates reachability — "standard" never sees admin tools even when
	// MEMONGO_MCP_ADMIN=1; only the admin credential ("admin") unlocks them,
	// and then only if the env flag also enables them. "local" (stdio, or
	// loopback HTTP without a token) keeps env-flag gating.
	const envEnabled = selectEnabledTools(process.env)
	const enabledTools =
		scope === "standard"
			? envEnabled.filter((tool) => !requiresAdmin(tool))
			: envEnabled
	const enabledNames = new Set(enabledTools.map((tool) => tool.name))

	const server = new Server(
		{
			name: "memongo",
			version: MEMONGO_SERVER_VERSION,
		},
		{
			capabilities: { tools: {} },
			instructions: MEMONGO_SERVER_INSTRUCTIONS,
		},
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		const tools = enabledTools.map(toWireTool)
		if (memongo.userId === undefined) {
			return { tools }
		}
		return {
			tools: tools.map((tool) => ({
				...tool,
				inputSchema: {
					...withoutOwnerProperties(tool.inputSchema),
					type: "object" as const,
				},
			})),
		}
	})

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		if (!enabledNames.has(request.params.name)) {
			return jsonResult(
				{
					error: `tool "${request.params.name}" is not enabled by this server (admin tools require MEMONGO_MCP_ADMIN=1 and the admin credential scope, semantic aliases require MEMONGO_MCP_ALIASES=1, memongo_forget requires MEMONGO_MCP_ALLOW_FORGET=1)`,
				},
				true,
			)
		}
		return handleToolCall(
			request.params.name,
			(request.params.arguments ?? {}) as Record<string, unknown>,
		)
	})

	return server
}

export async function handleToolCall(
	name: string,
	args: Record<string, unknown>,
	client: MemongoMcpClient = memongo,
) {
	try {
		const memongo = client
		const pinned = typeof memongo.userId === "string"
		refuseOwnerArgs(name, args, pinned)
		if (name === "memongo_search") {
			const out = await memongo.search({
				query: typeof args.query === "string" ? args.query : "",
				sessionKey:
					typeof args.sessionKey === "string" ? args.sessionKey : undefined,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
				minScore: typeof args.minScore === "number" ? args.minScore : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_search_kb") {
			const out = await memongo.searchKB({
				query: typeof args.query === "string" ? args.query : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				minScore: typeof args.minScore === "number" ? args.minScore : undefined,
				filter: readKbFilterArg(args),
				fusionMethod: readFusionMethodArg(args),
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_read_file") {
			const out = await memongo.readFile({
				relPath: typeof args.relPath === "string" ? args.relPath : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				from: typeof args.from === "number" ? args.from : undefined,
				lines: typeof args.lines === "number" ? args.lines : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_add") {
			const out = await memongo.add({
				content: typeof args.content === "string" ? args.content : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				sessionId:
					typeof args.sessionId === "string" ? args.sessionId : undefined,
				metadata: readPrimitiveMetadataArg(args),
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				customId: typeof args.customId === "string" ? args.customId : undefined,
				expiresAt:
					typeof args.expiresAt === "string" ? args.expiresAt : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_write_event") {
			const role = args.role
			if (
				role !== "user" &&
				role !== "assistant" &&
				role !== "system" &&
				role !== "tool"
			) {
				throw new Error("invalid role")
			}
			const out = await memongo.writeEvent({
				role,
				body: typeof args.body === "string" ? args.body : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				sessionId:
					typeof args.sessionId === "string" ? args.sessionId : undefined,
				timestamp:
					typeof args.timestamp === "string" ? args.timestamp : undefined,
				validAt: typeof args.validAt === "string" ? args.validAt : undefined,
				invalidAt:
					typeof args.invalidAt === "string" ? args.invalidAt : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				metadata: readMetadataArg(args),
				customId: typeof args.customId === "string" ? args.customId : undefined,
				expiresAt:
					typeof args.expiresAt === "string" ? args.expiresAt : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_extract") {
			if (typeof args.eventId !== "string" || !args.eventId.trim()) {
				throw new Error("eventId is required")
			}
			const scope = readScopeArg(args)
			const out = await memongo.extract({
				eventId: args.eventId,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope,
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_profile") {
			const out = await memongo.profile({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_build_context_bundle") {
			const scope = readScopeArg(args)
			const discoveryKind = args.discoveryKind
			if (
				discoveryKind !== undefined &&
				discoveryKind !== "entity-brief" &&
				discoveryKind !== "topic-brief" &&
				discoveryKind !== "what-changed" &&
				discoveryKind !== "contradiction-report"
			) {
				throw new Error("invalid discoveryKind")
			}
			const validatedDiscoveryKind =
				discoveryKind === "entity-brief" ||
				discoveryKind === "topic-brief" ||
				discoveryKind === "what-changed" ||
				discoveryKind === "contradiction-report"
					? discoveryKind
					: undefined
			const timeRange =
				typeof args.timeRange === "object" &&
				args.timeRange !== null &&
				!Array.isArray(args.timeRange)
					? (args.timeRange as Record<string, unknown>)
					: undefined
			const out = await memongo.buildContextBundle({
				query: typeof args.query === "string" ? args.query : undefined,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope,
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				sessionId:
					typeof args.sessionId === "string" ? args.sessionId : undefined,
				tokenBudget:
					typeof args.tokenBudget === "number" ? args.tokenBudget : undefined,
				maxActiveItems:
					typeof args.maxActiveItems === "number"
						? args.maxActiveItems
						: undefined,
				maxEvidenceItems:
					typeof args.maxEvidenceItems === "number"
						? args.maxEvidenceItems
						: undefined,
				maxRecentEvents:
					typeof args.maxRecentEvents === "number"
						? args.maxRecentEvents
						: undefined,
				includeDiscoveryProjection:
					typeof args.includeDiscoveryProjection === "boolean"
						? args.includeDiscoveryProjection
						: undefined,
				discoveryKind: validatedDiscoveryKind,
				includeProfile:
					typeof args.includeProfile === "boolean"
						? args.includeProfile
						: undefined,
				timeRange: timeRange
					? {
							preset:
								typeof timeRange.preset === "string"
									? timeRange.preset
									: undefined,
							start:
								typeof timeRange.start === "string"
									? timeRange.start
									: undefined,
							end:
								typeof timeRange.end === "string" ? timeRange.end : undefined,
						}
					: undefined,
				mode: readModeArg(args),
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_status") {
			const out = await memongo.status(
				typeof args.agentId === "string" ? args.agentId : undefined,
			)
			const guidance = {
				quickStart:
					"Call memongo_profile first. Then memongo_search_detailed for queries. Use memongo_write_event to save insights.",
				bestPractices: [
					"Call memongo_profile or memongo_state_unified at session start",
					"Save decisions with memongo_write_structured",
					"Use memongo_search_detailed before answering knowledge questions",
					"Use memongo_build_context_bundle with mode: wake-up for fast session start",
				],
				capabilities: [
					"semantic search",
					"knowledge base search",
					"graph traversal",
					"memory consolidation",
					"profile loading",
					"novelty detection",
					"reasoning chain tracing",
					"active slate hydration",
					"discovery projections",
					"context bundle assembly",
				],
			}
			return jsonMemoryResult({ ...out, guidance })
		}
		if (RECALL_TOOL_NAMES.has(name)) {
			const roles = Array.isArray(args.roles)
				? args.roles.filter(
						(role): role is "user" | "assistant" | "system" | "tool" =>
							role === "user" ||
							role === "assistant" ||
							role === "system" ||
							role === "tool",
					)
				: undefined
			if (Array.isArray(args.roles) && roles?.length !== args.roles.length) {
				throw new Error("roles must contain only user|assistant|system|tool")
			}
			const out = await memongo.recallConversation({
				query: typeof args.query === "string" ? args.query : undefined,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				...readTenantArgs(args, pinned),
				sessionId:
					typeof args.sessionId === "string" ? args.sessionId : undefined,
				roles,
				startTime:
					typeof args.startTime === "string" ? args.startTime : undefined,
				endTime: typeof args.endTime === "string" ? args.endTime : undefined,
				asOf: typeof args.asOf === "string" ? args.asOf : undefined,
				timezone: typeof args.timezone === "string" ? args.timezone : undefined,
				includeToolMessages:
					typeof args.includeToolMessages === "boolean"
						? args.includeToolMessages
						: undefined,
				limit:
					typeof args.limit === "number"
						? Math.max(1, Math.min(200, Math.floor(args.limit)))
						: undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_lifecycle_list") {
			const { state = "active" } = args
			if (state !== "active" && state !== "unconfirmed") {
				throw new Error("state must be active or unconfirmed")
			}
			const input = {
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
				offset: typeof args.offset === "number" ? args.offset : undefined,
			}
			return jsonMemoryResult(
				state === "unconfirmed"
					? await memongo.listUnconfirmedFacts(input)
					: await memongo.listFacts(input),
			)
		}
		if (LIFECYCLE_GET_TOOL_NAMES.has(name)) {
			const out = await memongo.getLifecycleItem({
				handle: readLifecycleHandleArg(args),
			})
			return jsonMemoryResult(out)
		}
		if (LIFECYCLE_UPDATE_TOOL_NAMES.has(name)) {
			const handle = readLifecycleHandleArg(args)
			const patch = readPatchArg(args)
			const out =
				handle.family === "structured"
					? await memongo.updateLifecycleItem({
							handle,
							patch: patch as MemongoStructuredLifecyclePatch,
						})
					: await memongo.updateLifecycleItem({
							handle,
							patch: patch as MemongoProcedureLifecyclePatch,
						})
			return jsonMemoryResult(out)
		}
		if (LIFECYCLE_DELETE_TOOL_NAMES.has(name)) {
			const out = await memongo.deleteLifecycleItem({
				handle: readLifecycleHandleArg(args),
				...(typeof args.invalidatedBy === "object" &&
				args.invalidatedBy !== null
					? { invalidatedBy: args.invalidatedBy as Record<string, unknown> }
					: {}),
			})
			return jsonMemoryResult(out)
		}
		if (LIFECYCLE_HISTORY_TOOL_NAMES.has(name)) {
			const out = await memongo.getLifecycleHistory({
				handle: readLifecycleHandleArg(args),
				limit:
					typeof args.limit === "number"
						? Math.max(1, Math.min(200, Math.floor(args.limit)))
						: undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_procedure_outcome") {
			if (typeof args.success !== "boolean") {
				throw new Error("success must be a boolean")
			}
			if (
				args.actorRole !== undefined &&
				args.actorRole !== "user" &&
				args.actorRole !== "assistant" &&
				args.actorRole !== "system"
			) {
				throw new Error("actorRole must be user|assistant|system")
			}
			const actorRole: "user" | "assistant" | "system" | undefined =
				args.actorRole === "user" ||
				args.actorRole === "assistant" ||
				args.actorRole === "system"
					? args.actorRole
					: undefined
			const procedureHandle = readLifecycleHandleArg(args)
			if (procedureHandle.family !== "procedure") {
				throw new Error("handle.family must be procedure for procedure outcome")
			}
			const out = await memongo.reportProcedureOutcome({
				handle: procedureHandle,
				success: args.success,
				...(typeof args.note === "string" ? { note: args.note } : {}),
				...(actorRole ? { actorRole } : {}),
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_memory_feedback") {
			const signal =
				args.signal === "confirm" ||
				args.signal === "correct" ||
				args.signal === "irrelevant"
					? args.signal
					: null
			if (!signal) {
				throw new Error("signal must be confirm|correct|irrelevant")
			}
			if (
				args.actorRole !== undefined &&
				args.actorRole !== "user" &&
				args.actorRole !== "assistant" &&
				args.actorRole !== "system"
			) {
				throw new Error("actorRole must be user|assistant|system")
			}
			const actorRole: "user" | "assistant" | "system" | undefined =
				args.actorRole === "user" ||
				args.actorRole === "assistant" ||
				args.actorRole === "system"
					? args.actorRole
					: undefined
			const feedbackHandle = readLifecycleHandleArg(args)
			if (feedbackHandle.family !== "structured") {
				throw new Error("handle.family must be structured for memory feedback")
			}
			const common = {
				handle: feedbackHandle,
				...(typeof args.note === "string" ? { note: args.note } : {}),
				...(actorRole ? { actorRole } : {}),
			}
			const out =
				signal === "correct"
					? await memongo.applyMemoryFeedback({
							...common,
							signal,
							patch: readPatchArg(args) as MemongoStructuredLifecyclePatch,
						})
					: signal === "irrelevant"
						? await memongo.applyMemoryFeedback({
								...common,
								signal,
								...(typeof args.invalidatedBy === "object" &&
								args.invalidatedBy !== null
									? {
											invalidatedBy: args.invalidatedBy as Record<
												string,
												unknown
											>,
										}
									: {}),
							})
						: await memongo.applyMemoryFeedback({
								...common,
								signal,
							})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_chain_trace") {
			if (typeof args.factId !== "string" || !args.factId.trim()) {
				throw new Error("factId is required")
			}
			const out = await memongo.traceChain({
				factId: args.factId,
				collection: readChainCollectionArg(args),
				...readTenantArgs(args, pinned),
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_novelty_scan") {
			const out = await memongo.scanNovelty({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_consolidate") {
			if ("llmDedup" in args && typeof args.llmDedup !== "boolean") {
				throw new Error("llmDedup must be a boolean when provided")
			}
			const out = await memongo.consolidate({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				maxEvents:
					typeof args.maxEvents === "number" ? args.maxEvents : undefined,
				minCombinedScore:
					typeof args.minCombinedScore === "number"
						? args.minCombinedScore
						: undefined,
				llmDedup:
					typeof args.llmDedup === "boolean" ? args.llmDedup : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_self_edit") {
			const block = typeof args.block === "string" ? args.block : ""
			const action = typeof args.action === "string" ? args.action : "replace"
			const validBlocks = ["user", "persona", "instructions"]
			const validActions = ["append", "replace", "prepend"]
			if (!validBlocks.includes(block)) {
				return jsonResult(
					{ error: "block must be user|persona|instructions" },
					true,
				)
			}
			if (!validActions.includes(action)) {
				return jsonResult(
					{ error: "action must be append|replace|prepend" },
					true,
				)
			}
			const out = await memongo.selfEdit({
				block: block as "user" | "persona" | "instructions",
				action: action as "append" | "replace" | "prepend",
				content: typeof args.content === "string" ? args.content : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_retract" || name === "memongo_forget") {
			const input = {
				ids: readIdsArg(args),
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			}
			if (name === "memongo_retract") {
				return jsonResult(await memongo.retract(input))
			}
			if (args.token !== undefined && typeof args.token !== "string") {
				throw new McpArgumentError("token must be a string")
			}
			// A preview quotes stored memory.
			return jsonMemoryResult(
				await memongo.forget({ ...input, token: args.token }),
			)
		}
		if (name === "memongo_search_detailed") {
			const out = await memongo.searchDetailed({
				query: typeof args.query === "string" ? args.query : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
				maxResults:
					typeof args.maxResults === "number" ? args.maxResults : undefined,
				minScore: typeof args.minScore === "number" ? args.minScore : undefined,
				searchMode: args.searchMode as Parameters<
					MemongoMcpClient["searchDetailed"]
				>[0]["searchMode"],
				maxPasses:
					typeof args.maxPasses === "number" ? args.maxPasses : undefined,
				returnPlan:
					typeof args.returnPlan === "boolean" ? args.returnPlan : undefined,
				searchConfig: readSearchConfigArg(args),
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_hydrate_active_slate") {
			const out = await memongo.hydrateActiveSlate({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				maxItems: typeof args.maxItems === "number" ? args.maxItems : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_discovery_projection") {
			const kind = args.kind
			if (
				kind !== "entity-brief" &&
				kind !== "topic-brief" &&
				kind !== "what-changed" &&
				kind !== "contradiction-report"
			) {
				throw new Error(
					"kind is required and must be entity-brief|topic-brief|what-changed|contradiction-report",
				)
			}
			const out = await memongo.buildDiscoveryProjection({
				kind,
				query: typeof args.query === "string" ? args.query : undefined,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				maxItems: typeof args.maxItems === "number" ? args.maxItems : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_write_structured") {
			const entry =
				typeof args.entry === "object" && args.entry !== null
					? (args.entry as Record<string, unknown>)
					: {}
			const out = await memongo.writeStructured({
				entry,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_write_procedure") {
			const entry =
				typeof args.entry === "object" && args.entry !== null
					? (args.entry as Record<string, unknown>)
					: {}
			const out = await memongo.writeProcedure({
				entry,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_status_detailed") {
			const out = await memongo.getDetailedStatus(
				typeof args.agentId === "string" ? args.agentId : undefined,
			)
			return jsonResult(out)
		}
		if (name === "memongo_stats") {
			const out = await memongo.stats(
				typeof args.agentId === "string" ? args.agentId : undefined,
			)
			return jsonResult(out)
		}
		if (name === "memongo_sync") {
			const out = await memongo.sync({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				reason: typeof args.reason === "string" ? args.reason : undefined,
				force: typeof args.force === "boolean" ? args.force : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_erase_agent") {
			// C-003: gate the destructive tool on the typed confirmation before
			// it reaches the API, matching the route's 400 contract.
			if (args.confirm !== "erase") {
				throw new Error("confirm must be the literal string 'erase'")
			}
			// Deliberate recovery is a typed literal like confirm: only the
			// exact "takeover" forwards, so this layer never invents or
			// translates recovery intent (the API owns the same validation).
			if (args.recovery !== undefined && args.recovery !== "takeover") {
				throw new Error("recovery must be the literal string 'takeover'")
			}
			const agentId =
				typeof args.agentId === "string" ? args.agentId.trim() : ""
			if (!agentId) {
				throw new Error("agentId must be explicitly provided for erasure")
			}
			const out = await memongo.eraseAgent({
				confirm: "erase",
				agentId,
				...(args.recovery === "takeover" ? { recovery: "takeover" } : {}),
			})
			return jsonResult(out)
		}
		if (name === ERASE_USER_TOOL) {
			if (pinned) {
				throw new Error(
					"this server is pinned to one user (MEMONGO_USER_ID) and cannot erase a user",
				)
			}
			if (args.confirm !== "erase-user") {
				throw new Error("confirm must be the literal string 'erase-user'")
			}
			const agentId =
				typeof args.agentId === "string" ? args.agentId.trim() : ""
			if (!agentId) {
				throw new Error("agentId must be explicitly provided for erasure")
			}
			const userId = typeof args.userId === "string" ? args.userId.trim() : ""
			if (!userId) {
				throw new Error("userId is required")
			}
			const out = await memongo.eraseUser({
				confirm: "erase-user",
				agentId,
				userId,
			})
			return jsonResult(out)
		}
		if (name === "memongo_quarantine_list") {
			if (
				args.status !== undefined &&
				args.status !== "pending-review" &&
				args.status !== "promoting" &&
				args.status !== "promoted" &&
				args.status !== "rejected"
			) {
				throw new Error(
					"status must be pending-review|promoting|promoted|rejected",
				)
			}
			const out = await memongo.listQuarantined({
				...readTenantArgs(args, pinned),
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				status:
					args.status === "pending-review" ||
					args.status === "promoting" ||
					args.status === "promoted" ||
					args.status === "rejected"
						? args.status
						: undefined,
				quarantineId:
					typeof args.quarantineId === "string" ? args.quarantineId : undefined,
				limit:
					typeof args.limit === "number"
						? Math.max(1, Math.min(100, Math.floor(args.limit)))
						: undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_quarantine_promote") {
			// C-004: mirror the route's 400 contract for the missing id before
			// the call leaves the process.
			if (typeof args.quarantineId !== "string" || !args.quarantineId.trim()) {
				throw new Error("quarantineId is required")
			}
			const out = await memongo.promoteQuarantined({
				quarantineId: args.quarantineId,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				reviewerId:
					typeof args.reviewerId === "string" ? args.reviewerId : undefined,
				reviewNotes:
					typeof args.reviewNotes === "string" ? args.reviewNotes : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_quarantine_reject") {
			if (typeof args.quarantineId !== "string" || !args.quarantineId.trim()) {
				throw new Error("quarantineId is required")
			}
			const out = await memongo.rejectQuarantined({
				quarantineId: args.quarantineId,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				reviewerId:
					typeof args.reviewerId === "string" ? args.reviewerId : undefined,
				reviewNotes:
					typeof args.reviewNotes === "string" ? args.reviewNotes : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_probe_embedding") {
			const out = await memongo.probeEmbedding(
				typeof args.agentId === "string" ? args.agentId : undefined,
			)
			return jsonResult(out)
		}
		if (name === "memongo_probe_vector") {
			const out = await memongo.probeVector(
				typeof args.agentId === "string" ? args.agentId : undefined,
			)
			return jsonResult(out)
		}
		if (name === "memongo_relevance_explain") {
			const out = await memongo.relevanceExplain({
				query: typeof args.query === "string" ? args.query : "",
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				sourceScope:
					args.sourceScope === "all" ||
					args.sourceScope === "memory" ||
					args.sourceScope === "kb" ||
					args.sourceScope === "structured"
						? args.sourceScope
						: undefined,
				maxResults:
					typeof args.maxResults === "number" ? args.maxResults : undefined,
				minScore: typeof args.minScore === "number" ? args.minScore : undefined,
				deep: typeof args.deep === "boolean" ? args.deep : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_relevance_report") {
			const out = await memongo.relevanceReport(
				typeof args.agentId === "string" ? args.agentId : undefined,
				typeof args.windowMs === "number" ? args.windowMs : undefined,
			)
			return jsonResult(out)
		}
		if (name === "memongo_relevance_sample_rate") {
			const out = await memongo.relevanceSampleRate(
				typeof args.agentId === "string" ? args.agentId : undefined,
			)
			return jsonResult(out)
		}
		if (name === "memongo_state_unified") {
			const out = await memongo.state({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
			})
			return jsonMemoryResult(out)
		}
		if (IMPORT_TOOL_NAMES.has(name)) {
			if (
				typeof args.datasetPath !== "string" ||
				args.datasetPath.length === 0
			) {
				throw new Error("datasetPath is required")
			}
			const out = await memongo.importConversations({
				datasetPath: args.datasetPath,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				scope: readScopeArg(args),
				scopeRef: typeof args.scopeRef === "string" ? args.scopeRef : undefined,
				limitConversations:
					typeof args.limitConversations === "number"
						? args.limitConversations
						: undefined,
				limitTurnsPerConversation:
					typeof args.limitTurnsPerConversation === "number"
						? args.limitTurnsPerConversation
						: undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_admin_access_trends") {
			const out = await memongo.accessTrends({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				collection:
					args.collection === "events" ||
					args.collection === "structured_mem" ||
					args.collection === "procedures" ||
					args.collection === "episodes" ||
					args.collection === "entities" ||
					args.collection === "relations"
						? args.collection
						: undefined,
				memoryIds: Array.isArray(args.memoryIds)
					? args.memoryIds.filter(
							(memoryId): memoryId is string =>
								typeof memoryId === "string" && memoryId.trim().length > 0,
						)
					: undefined,
				windowDays:
					typeof args.windowDays === "number" ? args.windowDays : undefined,
				limit:
					typeof args.limit === "number"
						? Math.max(1, Math.min(100, Math.floor(args.limit)))
						: undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_admin_access_summaries") {
			const memoryIds = Array.isArray(args.memoryIds)
				? args.memoryIds.filter(
						(memoryId): memoryId is string =>
							typeof memoryId === "string" && memoryId.trim().length > 0,
					)
				: []
			if (memoryIds.length === 0) {
				throw new Error("memoryIds is required")
			}
			if (
				args.collection !== "events" &&
				args.collection !== "structured_mem" &&
				args.collection !== "procedures" &&
				args.collection !== "episodes" &&
				args.collection !== "entities" &&
				args.collection !== "relations"
			) {
				throw new Error("collection is required")
			}
			const out = await memongo.accessSummaries({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				collection: args.collection,
				memoryIds,
				windowDays:
					typeof args.windowDays === "number" ? args.windowDays : undefined,
			})
			return jsonResult(out)
		}
		if (name === "memongo_admin_list_traces") {
			const out = await memongo.listRecallTraces({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				limit:
					typeof args.limit === "number"
						? Math.max(1, Math.min(100, Math.floor(args.limit)))
						: undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_admin_get_trace") {
			if (typeof args.traceId !== "string" || !args.traceId.trim()) {
				throw new Error("traceId is required")
			}
			const out = await memongo.getRecallTrace({
				traceId: args.traceId,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
			})
			return out === null ? jsonResult(out) : jsonMemoryResult(out)
		}
		if (name === "memongo_list_jobs") {
			const out = await memongo.listJobs({
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
				status:
					args.status === "pending" ||
					args.status === "running" ||
					args.status === "completed" ||
					args.status === "failed" ||
					args.status === "cancelled"
						? args.status
						: undefined,
				limit:
					typeof args.limit === "number"
						? Math.max(1, Math.min(100, Math.floor(args.limit)))
						: undefined,
				jobType:
					args.jobType === "consolidation" ||
					args.jobType === "extraction" ||
					args.jobType === "import" ||
					args.jobType === "materialization" ||
					args.jobType === "enrichment"
						? args.jobType
						: undefined,
			})
			return jsonMemoryResult(out)
		}
		if (name === "memongo_get_job") {
			if (typeof args.jobId !== "string" || !args.jobId.trim()) {
				throw new Error("jobId is required")
			}
			const out = await memongo.getJob({
				jobId: args.jobId,
				agentId: typeof args.agentId === "string" ? args.agentId : undefined,
			})
			return out === null ? jsonResult(out) : jsonMemoryResult(out)
		}
		throw new Error(`unknown tool: ${name}`)
	} catch (err) {
		return jsonResult(toolErrorPayload(err), true)
	}
}

async function main(): Promise<void> {
	const transportKind = process.env.MEMONGO_MCP_TRANSPORT ?? "stdio"
	if (transportKind === "http") {
		await startHttpTransport({ createMcpServer: createMemongoServer })
		return
	}
	if (transportKind !== "stdio") {
		throw new Error(
			`unknown MEMONGO_MCP_TRANSPORT "${transportKind}" (expected "stdio" or "http")`,
		)
	}
	await createMemongoServer().connect(new StdioServerTransport())
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
	main().catch((err) => {
		console.error(err)
		process.exit(1)
	})
}
