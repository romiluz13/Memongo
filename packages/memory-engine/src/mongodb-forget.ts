import type { MemoryScope } from "@memongo/lib"
import type { Db } from "mongodb"
import type { Unverified } from "./mongodb-forget-copies.js"
import { deleteForgotten } from "./mongodb-forget-delete.js"
import {
	type ForgetEntry,
	type ForgetItem,
	itemDigest,
	planForget,
} from "./mongodb-forget-plan.js"
import {
	parseMemoryIds,
	type Partition,
	resolvePartition,
} from "./mongodb-memory-ids.js"
import { type AdmissionToken, withFencedWrite } from "./mongodb-write-fence.js"

export type { ForgetItem, ForgetKind } from "./mongodb-forget-plan.js"

export type ForgetPreview = {
	kind: "preview"
	items: ForgetItem[]
	related: ForgetItem[]
	missing: string[]
	/** One digest per previewed item and revision; nothing is stored. */
	token: string
}

export type ForgetReceipt = {
	kind: "forgotten"
	forgotten: string[]
	missing: string[]
	/** What still mentions the forgotten text, or was shown and not passed. */
	related: ForgetItem[]
	/** Rows that could not be settled safely, left in place. */
	unverified: Unverified[]
}

export class ForgetStaleError extends Error {
	constructor(ids: string[]) {
		super(
			`the preview is out of date for ${ids.join(", ")}; preview again before forgetting`,
		)
		this.name = "ForgetStaleError"
	}
}

const shown = ({ id, kind, text, reason }: ForgetItem): ForgetItem => ({
	id,
	kind,
	text,
	reason,
})

const byId = (a: ForgetItem, b: ForgetItem) => a.id.localeCompare(b.id)

function previewToken(partition: Partition, items: Iterable<ForgetEntry>) {
	return [...items]
		.map((entry) => itemDigest(partition, entry))
		.sort()
		.join(".")
}

/**
 * Without a token, deletes nothing and returns what would go. With the token of
 * that preview, deletes exactly the passed ids and their copies in one fenced
 * transaction.
 */
export async function forgetMemories(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef?: string
	ids: string[]
	token?: string
	admission: AdmissionToken
}): Promise<ForgetPreview | ForgetReceipt> {
	const { db, prefix, token } = params
	const partition = resolvePartition(params)
	if (token === undefined) {
		const preview = await planForget({
			db,
			prefix,
			partition,
			ids: params.ids,
		})
		return {
			kind: "preview",
			items: [...preview.items.values()].map(shown).sort(byId),
			related: [...preview.related.values()].sort(byId),
			missing: preview.missing,
			token: previewToken(partition, preview.items.values()),
		}
	}
	const seen = new Set(token.split("."))
	const { parsed } = parseMemoryIds(params.ids, partition)
	const requested = new Set(parsed.map((target) => target.id))
	// Read outside the transaction: listCollections cannot run inside one.
	const [accessSink] = await db
		.listCollections({ name: `${prefix}access_events` }, { nameOnly: false })
		.toArray()
	return withFencedWrite({
		db,
		prefix,
		token: params.admission,
		fn: async (session) => {
			const current = await planForget({
				db,
				prefix,
				partition,
				ids: params.ids,
				session,
			})
			const entries = [...current.items.values()]
			const unseen = entries.filter(
				(entry) => !entry.copy && !seen.has(itemDigest(partition, entry)),
			)
			if (unseen.length > 0)
				throw new ForgetStaleError(unseen.map((entry) => entry.id))
			const { forgotten, unverified } = await deleteForgotten(
				{ db, prefix, partition, session },
				entries.filter((entry) => requested.has(entry.id)),
				accessSink?.type !== "timeseries",
			)
			const deleted = new Set(forgotten)
			return {
				kind: "forgotten" as const,
				forgotten,
				missing: current.missing,
				related: [...entries.map(shown), ...current.related.values()]
					.filter((row) => !deleted.has(row.id))
					.sort(byId),
				unverified,
			}
		},
	})
}
