import { adminTools } from "./tools/admin.js"
import { aliasTools } from "./tools/aliases.js"
import { coreTools } from "./tools/core.js"

// P1.2: the MCP surface is partitioned into three categories so hosts only pay
// prompt tokens for the core write/recall loop by default.
// - core: always registered.
// - admin: operator tooling, requires MEMONGO_MCP_ADMIN=1.
// - alias: semantic duplicates of canonical tools, requires MEMONGO_MCP_ALIASES=1.
export type McpToolCategory = "core" | "admin" | "alias"

export type McpToolInputSchema = {
	type: string
	properties?: Record<string, unknown>
	required?: readonly string[]
}

export type McpToolAnnotations = {
	readOnlyHint?: boolean
	destructiveHint?: boolean
	idempotentHint?: boolean
	openWorldHint?: boolean
}

export type McpToolDefinition = {
	name: string
	description: string
	inputSchema: McpToolInputSchema
	category: McpToolCategory
	canonical?: string
	annotations?: McpToolAnnotations
	/** Offered only when this variable is switched on, whatever the category. */
	switchedBy?: "MEMONGO_MCP_ALLOW_FORGET"
}

/** Tool shape served over the wire (category is server-internal metadata). */
export type McpWireTool = {
	name: string
	description: string
	inputSchema: McpToolInputSchema
	annotations?: McpToolAnnotations
}

export const toolCatalog: readonly McpToolDefinition[] = [
	...coreTools,
	...adminTools,
	...aliasTools,
]

// Mirrors apps/api parseBoolEnv: "1" | "true" | "yes" (case-insensitive).
function parseBoolEnv(raw: string | undefined): boolean {
	const value = raw?.trim().toLowerCase()
	return value === "1" || value === "true" || value === "yes"
}

export type McpToolFlags = {
	admin: boolean
	aliases: boolean
}

export type McpToolEnv = {
	MEMONGO_MCP_ADMIN?: string | undefined
	MEMONGO_MCP_ALIASES?: string | undefined
	MEMONGO_MCP_ALLOW_FORGET?: string | undefined
}

export function parseMcpToolFlags(env: McpToolEnv): McpToolFlags {
	return {
		admin: parseBoolEnv(env.MEMONGO_MCP_ADMIN),
		aliases: parseBoolEnv(env.MEMONGO_MCP_ALIASES),
	}
}

export function requiresAdmin(tool: McpToolDefinition): boolean {
	if (tool.category !== "alias") return tool.category === "admin"
	const canonical = toolCatalog.find((target) => target.name === tool.canonical)
	return canonical?.category !== "core"
}

export function selectEnabledTools(env: McpToolEnv): McpToolDefinition[] {
	const flags = parseMcpToolFlags(env)
	return toolCatalog.filter(
		(tool) =>
			(!tool.switchedBy || parseBoolEnv(env[tool.switchedBy])) &&
			(tool.category !== "alias" || flags.aliases) &&
			(!requiresAdmin(tool) || flags.admin),
	)
}

export function toWireTool(definition: McpToolDefinition): McpWireTool {
	return {
		name: definition.name,
		description: definition.description,
		inputSchema: definition.inputSchema,
		...(definition.annotations ? { annotations: definition.annotations } : {}),
	}
}
