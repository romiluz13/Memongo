import type { MemoryScope } from "@memongo/lib"
import type { Db } from "mongodb"
import {
	type ForgetEntry,
	type ForgetItem,
	itemDigest,
	planForget,
} from "./mongodb-forget-plan.js"
import { type Partition, resolvePartition } from "./mongodb-memory-ids.js"
import type { AdmissionToken } from "./mongodb-write-fence.js"

export type { ForgetItem, ForgetKind } from "./mongodb-forget-plan.js"

export type ForgetPreview = {
	kind: "preview"
	items: ForgetItem[]
	related: ForgetItem[]
	missing: string[]
	/** One digest per previewed item and revision; nothing is stored. */
	token: string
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

export async function forgetMemories(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef?: string
	ids: string[]
	token?: string
	admission: AdmissionToken
}): Promise<ForgetPreview> {
	const { db, prefix } = params
	const partition = resolvePartition(params)
	const plan = await planForget({ db, prefix, partition, ids: params.ids })
	return {
		kind: "preview",
		items: [...plan.items.values()].map(shown).sort(byId),
		related: [...plan.related.values()].sort(byId),
		missing: plan.missing,
		token: previewToken(partition, plan.items.values()),
	}
}
