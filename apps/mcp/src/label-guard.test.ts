// Stored text is untrusted, and #82 found tools that returned it without the
// label. A new tool fails here until someone decides which list it belongs to.
import type { MemongoClient } from "@memongo/client"
import { UNTRUSTED_MEMORY_PROVENANCE } from "@memongo/lib"
import { expect, it } from "vitest"
import { handleToolCall } from "./server.js"
import { toolCatalog } from "./tool-registry.js"

const RETURNS_STORED_TEXT = [
	"memongo_admin_access_trends",
	"memongo_admin_get_trace",
	"memongo_admin_list_traces",
	"memongo_build_context_bundle",
	"memongo_chain_trace",
	"memongo_consolidate",
	"memongo_discovery_projection",
	"memongo_forget",
	"memongo_get_job",
	"memongo_hydrate_active_slate",
	"memongo_lifecycle_delete",
	"memongo_lifecycle_get",
	"memongo_lifecycle_history",
	"memongo_lifecycle_list",
	"memongo_lifecycle_update",
	"memongo_memory_feedback",
	"memongo_list_jobs",
	"memongo_novelty_scan",
	"memongo_procedure_outcome",
	"memongo_profile",
	"memongo_quarantine_list",
	"memongo_read_file",
	"memongo_recall_conversation",
	"memongo_relevance_explain",
	"memongo_search",
	"memongo_search_detailed",
	"memongo_search_kb",
	"memongo_state_unified",
	"memongo_status",
]
const RETURNS_NO_STORED_TEXT: Record<string, string[]> = {
	"a receipt: ids, counts and states": [
		"memongo_add",
		"memongo_erase_agent",
		"memongo_erase_user",
		"memongo_extract",
		"memongo_import_conversations",
		"memongo_quarantine_promote",
		"memongo_quarantine_reject",
		"memongo_retract",
		"memongo_self_edit",
		"memongo_sync",
		"memongo_write_event",
		"memongo_write_procedure",
		"memongo_write_structured",
	],
	"operational figures": [
		"memongo_probe_embedding",
		"memongo_probe_vector",
		"memongo_relevance_report",
		"memongo_relevance_sample_rate",
		"memongo_stats",
		"memongo_status_detailed",
	],
	"counts for the ids the caller sent": ["memongo_admin_access_summaries"],
}

const handle = {
	family: "structured",
	id: "fact",
	agentId: "owner",
	scope: "user",
	scopeRef: "user:dana",
	state: "active",
	revision: 1,
	structured: { type: "fact", key: "diet" },
}
const ARGS: Record<string, unknown> = {
	query: "diet",
	content: "no nuts",
	role: "user",
	body: "no nuts",
	entry: { type: "fact", key: "diet", value: "no nuts" },
	scope: "user",
	scopeRef: "user:dana",
	block: "user",
	action: "append",
	handle,
	signal: "confirm",
	eventId: "event-1",
	ids: ["event:1"],
	relPath: "notes.md",
	patch: { value: "no nuts" },
	success: true,
	factId: "fact-1",
	collection: "structured_mem",
	datasetPath: "a.json",
	memoryIds: ["m1"],
	traceId: "t1",
	jobId: "j1",
	kind: "topic-brief",
	confirm: "erase",
	agentId: "owner",
	quarantineId: "q1",
}
const SAMPLE: Record<string, Record<string, unknown>> = {
	memongo_erase_user: { confirm: "erase-user", userId: "dana" },
	memongo_discovery_projection: { query: "diet" },
	memongo_write_procedure: {
		entry: { procedureId: "p", name: "Deploy", steps: ["ship"] },
	},
	memongo_procedure_outcome: {
		handle: { ...handle, family: "procedure", procedure: { procedureId: "p" } },
	},
}

const clientReturning = (payload: unknown) =>
	new Proxy({} as MemongoClient, {
		get: (_target, key) => (key === "userId" ? undefined : async () => payload),
	})
const tools = toolCatalog.map((tool) => ({
	...tool,
	canonical: tool.canonical ?? tool.name,
}))

it("every tool is on one list", () => {
	const listed = [
		...RETURNS_STORED_TEXT,
		...Object.values(RETURNS_NO_STORED_TEXT).flat(),
	]
	const catalog = new Set(tools.map((tool) => tool.canonical))

	expect(listed.toSorted()).toEqual([...catalog].toSorted())
})

it.each(tools)("$name says whether its text is untrusted", async (tool) => {
	const args = {
		...Object.fromEntries(
			(tool.inputSchema.required ?? []).map((field) => [field, ARGS[field]]),
		),
		...SAMPLE[tool.canonical],
	}
	for (const payload of [{ stored: "text" }, [{ stored: "text" }]]) {
		const out = await handleToolCall(tool.name, args, clientReturning(payload))

		expect(out.isError, out.content[0].text).toBeUndefined()
		expect(JSON.parse(out.content[0].text).provenance).toBe(
			RETURNS_STORED_TEXT.includes(tool.canonical)
				? UNTRUSTED_MEMORY_PROVENANCE
				: undefined,
		)
	}
})

it.each(["memongo_admin_get_trace", "memongo_get_job"])(
	"%s stays null when there is none",
	async (name) => {
		const out = await handleToolCall(name, ARGS, clientReturning(null))

		expect(out.content[0].text).toBe("null")
	},
)
