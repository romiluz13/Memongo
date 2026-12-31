import type { MemoryScope } from "@memongo/lib"
import type { Db } from "mongodb"
import type { Unverified } from "./mongodb-forget-copies.js"
import { deleteForgotten } from "./mongodb-forget-delete.js"
import {
	elsewhereRows,
	type ForgetEntry,
	type ForgetItem,
	itemDigest,
	planForget,
	withInferred,
} from "./mongodb-forget-plan.js"
import { RELATED_LIMIT, reportForget } from "./mongodb-forget-report.js"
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
	/** More rows are related than `related` holds. */
	moreRelated: boolean
	/** Copies no id names, counted by collection. */
	unverified: Unverified[]
	missing: string[]
	/** One digest per previewed item and revision; nothing is stored. */
	token: string
}

export type ForgetReceipt = {
	kind: "forgotten"
	forgotten: string[]
	missing: string[]
	/** What cites a forgotten message, or was shown as an item and not passed. */
	related: ForgetItem[]
	moreRelated: boolean
	/** Rows that could not be settled safely, left in place. */
	unverified: Unverified[]
}

export class ForgetStaleError extends Error {
	constructor(readonly ids: string[]) {
		super(
			`the preview is out of date for ${ids.join(", ")}; preview again before forgetting`,
		)
		this.name = "ForgetStaleError"
	}
}

// Listing pending entries is for admins only, so a preview does not quote them.
const shown = ({ id, kind, text, reason }: ForgetItem): ForgetItem =>
	kind === "quarantine"
		? {
				id,
				kind,
				text: "",
				reason: "a pending entry is concerned; reviewers can read it",
			}
		: { id, kind, text, reason }

const byId = (a: ForgetItem, b: ForgetItem) => a.id.localeCompare(b.id)

// The graph's lines of counts come first, so the cap cannot drop them.
const graphFirst = (a: ForgetItem, b: ForgetItem) =>
	Number(b.kind === "derived") - Number(a.kind === "derived") || byId(a, b)

const capped = (rows: ForgetItem[], more = false) => ({
	related: rows.sort(graphFirst).slice(0, RELATED_LIMIT),
	moreRelated: more || rows.length > RELATED_LIMIT,
})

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
		const plan = await planForget({
			db,
			prefix,
			partition,
			ids: params.ids,
		})
		const report = await reportForget({ db, prefix, partition, plan })
		const listed = capped(report.related.map(shown), report.moreRelated)
		return {
			kind: "preview",
			items: [...plan.items.values()].map(shown).sort(byId),
			related: [...listed.related, ...report.echoes],
			moreRelated: listed.moreRelated,
			unverified: report.unverified,
			missing: plan.missing,
			token: previewToken(partition, plan.items.values()),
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
			const messages = new Set(
				entries.flatMap(({ target }) =>
					target.kind === "message" && requested.has(target.id)
						? [target.eventId]
						: [],
				),
			)
			// The ids passed, what goes with a passed message, and what was
			// inferred from those. All of it has to be what the preview showed; an
			// item only listed does not count.
			const deleting = withInferred(
				entries,
				(entry) =>
					requested.has(entry.id) ||
					(entry.copy && entry.cites.some((id) => messages.has(id))),
			)
			const unseen = deleting.filter(
				(entry) => !seen.has(itemDigest(partition, entry)),
			)
			if (unseen.length > 0)
				throw new ForgetStaleError(unseen.map((entry) => entry.id))
			const { forgotten, unverified } = await deleteForgotten(
				{ db, prefix, partition, session },
				deleting,
				accessSink?.type !== "timeseries",
			)
			const deleted = new Set(forgotten)
			return {
				kind: "forgotten" as const,
				forgotten,
				missing: current.missing,
				...capped(
					[...entries, ...current.related.values()]
						.map(shown)
						.filter((row) => !deleted.has(row.id)),
				),
				unverified: [...unverified, ...elsewhereRows(current.elsewhere)],
			}
		},
	})
}
