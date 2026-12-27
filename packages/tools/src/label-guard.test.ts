// Stored text is untrusted, and #82 found tools that returned it without the
// label. A new tool fails here until someone decides which list it belongs to.
import type { MemongoClient } from "@memongo/client"
import { UNTRUSTED_MEMORY_PROVENANCE } from "@memongo/lib"
import { expect, it } from "vitest"
import { createMemongoTools } from "./index.js"

const RETURNS_STORED_TEXT = [
	"memongo_admin_access_trends",
	"memongo_admin_get_trace",
	"memongo_admin_list_traces",
	"memongo_build_context_bundle",
	"memongo_chain_trace",
	"memongo_consolidate",
	"memongo_forget",
	"memongo_get_job",
	"memongo_lifecycle_delete",
	"memongo_lifecycle_get",
	"memongo_lifecycle_history",
	"memongo_lifecycle_update",
	"memongo_memory_feedback",
	"memongo_list_jobs",
	"memongo_novelty_scan",
	"memongo_procedure_outcome",
	"memongo_profile",
	"memongo_read_file",
	"memongo_recall_conversation",
	"memongo_search",
	"memongo_search_kb",
	"memongo_state_unified",
	"memongo_status",
]
const RETURNS_NO_STORED_TEXT: Record<string, string[]> = {
	"a receipt: ids, counts and states": [
		"memongo_add",
		"memongo_import_conversations",
		"memongo_retract",
		"memongo_self_edit",
		"memongo_write_event",
	],
	"counts for the ids the caller sent": ["memongo_admin_access_summaries"],
}

type AnyTool = {
	execute: (input: unknown, options: unknown) => Promise<object>
}
const client = new Proxy({} as MemongoClient, {
	get: (_target, key) =>
		key === "userId" ? undefined : async () => ({ stored: "text" }),
})
const tools = Object.entries(createMemongoTools(client, { allowForget: true }))

it("every tool is on one list", () => {
	const listed = [
		...RETURNS_STORED_TEXT,
		...Object.values(RETURNS_NO_STORED_TEXT).flat(),
	]

	expect(listed.toSorted()).toEqual(tools.map(([name]) => name).toSorted())
})

it.each(tools)("%s says whether its text is untrusted", async (name, tool) => {
	const out = await (tool as unknown as AnyTool).execute({}, {})

	expect("provenance" in out ? out.provenance : undefined).toBe(
		RETURNS_STORED_TEXT.includes(name)
			? UNTRUSTED_MEMORY_PROVENANCE
			: undefined,
	)
})

it.each([
	["memongo_admin_access_trends", "accessTrends"],
	["memongo_admin_list_traces", "listRecallTraces"],
	["memongo_lifecycle_history", "getLifecycleHistory"],
	["memongo_list_jobs", "listJobs"],
])("%s keeps its list under items", async (name, method) => {
	const items = [{ stored: "text" }]
	const listTools = createMemongoTools({
		[method]: async () => items,
	} as unknown as MemongoClient) as unknown as Record<string, AnyTool>

	expect(await listTools[name].execute({}, {})).toEqual({
		provenance: UNTRUSTED_MEMORY_PROVENANCE,
		items,
	})
})

it.each([
	["memongo_admin_get_trace", "getRecallTrace"],
	["memongo_get_job", "getJob"],
])("%s stays null when there is none", async (name, method) => {
	const emptyTools = createMemongoTools({
		[method]: async () => null,
	} as unknown as MemongoClient) as unknown as Record<string, AnyTool>

	expect(await emptyTools[name].execute({}, {})).toBeNull()
})
