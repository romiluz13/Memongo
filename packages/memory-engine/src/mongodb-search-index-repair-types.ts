// What the search index repair reads, writes and reports.
import type { IndexHealthCause } from "./mongodb-index-health.js"
import type { RequiredSearchIndex } from "./mongodb-required-index-manifest.js"

export type RepairSpec = {
	collection:
		| "events"
		| "chunks"
		| "structured_mem"
		| "procedures"
		| "kb_chunks"
	/** The embedded text field. */
	text: string
	/** A field both indexes can filter on, used to look up a page of rows. */
	group: "scopeRef" | "path" | "docId"
}

export const REPAIR_SPECS: readonly RepairSpec[] = [
	{ collection: "events", text: "body", group: "scopeRef" },
	{ collection: "chunks", text: "text", group: "path" },
	{ collection: "structured_mem", text: "value", group: "scopeRef" },
	{ collection: "procedures", text: "searchText", group: "scopeRef" },
	{ collection: "kb_chunks", text: "text", group: "docId" },
]

export type RepairRow = {
	id: unknown
	group: string
	/** Events only: narrows the lookup inside a long conversation. */
	timestamp?: Date
	/** The latest of the insert and update times, in ms. */
	changedAt: number
	/** The text field is a non-empty string. */
	hasText: boolean
	bytes: number
}

export interface SearchIndexRepairStore {
	/** The agent's rows, at most 1,000 at a time. */
	pages(spec: RepairSpec): AsyncIterable<RepairRow[]>
	/** The ids the index holds among these rows (others may be included). */
	indexedIds(
		spec: RepairSpec,
		index: RequiredSearchIndex,
		rows: readonly RepairRow[],
	): Promise<Set<string>>
	/** The rows that still exist, as they are now. */
	reread(spec: RepairSpec, ids: unknown[]): Promise<RepairRow[]>
	/**
	 * Makes MongoDB index these rows again without changing their content, and
	 * stores the tries with it: an interrupted run must not pay for them again.
	 */
	rewrite(
		spec: RepairSpec,
		ids: unknown[],
		tries: readonly RepairTry[],
	): Promise<void>
	/** Called often; throws when another process took this agent's repair over. */
	keepClaim(): Promise<void>
}

export type SearchIndexRepairReason =
	| IndexHealthCause
	/** Missing rows were still arriving by themselves. */
	| "catching-up"
	/** Rows were rewritten and none of them reached the index. */
	| "not-catching"
	| "row-limit"
	| "failed"

export type SearchIndexRepairReport = {
	index: string
	collection: string
	/** Rows that should be in the index. */
	checked: number
	missing: number
	repaired: number
	unresolved: number
	/** Why this index was not checked, or its repair not finished. */
	reason?: SearchIndexRepairReason
}

/** A row that was rewritten and is not known to have reached the index. */
export type RepairTry = {
	collection: string
	id: string
	tries: number
	changedAt: number
	/** Not rewritten again before this time, unless the row changes. */
	nextAt: number
}

export type SearchIndexRepairRun = {
	/** False: an index was not checked or not finished, so try again soon. */
	complete: boolean
	indexes: SearchIndexRepairReport[]
	tries: RepairTry[]
	/** Indexes that took in nothing of many rows: likely stuck for everyone. */
	stuck: string[]
}

export type RepairClock = {
	now(): number
	sleep(ms: number, signal?: AbortSignal): Promise<void>
}

/** Ends the whole run, not only one collection. */
export class SearchIndexRepairClaimLostError extends Error {
	constructor() {
		super("another process took over the search index repair")
		this.name = "SearchIndexRepairClaimLostError"
	}
}
