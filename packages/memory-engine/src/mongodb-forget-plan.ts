import { createHash } from "node:crypto"
import type { ClientSession, Collection, Db, Document } from "mongodb"
import {
	episodeEntryId,
	factId,
	type MemoryId,
	messageId,
	type Partition,
	parseMemoryIds,
	procedureId,
	quarantineEntryId,
} from "./mongodb-memory-ids.js"
import {
	episodesCollection,
	eventsCollection,
	memoryQuarantineCollection,
	procedureRevisionsCollection,
	proceduresCollection,
	structuredMemCollection,
	structuredMemRevisionsCollection,
} from "./mongodb-schema.js"

/** The last two are only ever related: no id of theirs can be passed. */
export type ForgetKind = MemoryId["kind"] | "document" | "derived"

export type ForgetItem = {
	id: string
	kind: ForgetKind
	text: string
	reason: string
}

export type ForgetEntry = ForgetItem & {
	kind: MemoryId["kind"]
	target: MemoryId
	doc: Document
	revision: string
	/** Deleted with its message, whether or not the caller passes its id. */
	copy: boolean
	/** Every message it cites, in its history too. */
	cites: string[]
}

export type ForgetPlan = {
	items: Map<string, ForgetEntry>
	related: Map<string, ForgetItem>
	missing: string[]
}

const project = (...fields: string[]): Document => ({
	_id: 0,
	...Object.fromEntries(fields.map((field) => [field, 1])),
})

const OWNER = ["agentId", "scope", "scopeRef"]
const SOURCES = ["sourceEventIds", "provenance.supportingEventIds"]

/** What names one fact or procedure. */
export const IDENTITY = project(...OWNER, "type", "key", "procedureId")

/** All a plan, its report and the delete read from an item. */
const FIELDS: Record<MemoryId["kind"], Document> = {
	message: project(
		...OWNER,
		"eventId",
		"sessionId",
		"role",
		"timestamp",
		"body",
		"invalidAt",
		"idempotencyKey",
	),
	fact: project(
		...OWNER,
		...SOURCES,
		"type",
		"key",
		"value",
		"revision",
		"updatedAt",
		"provenance.derivedFrom",
		"sourceAgent.runId",
	),
	procedure: project(
		...OWNER,
		...SOURCES,
		"procedureId",
		"name",
		"steps",
		"searchText",
		"revision",
		"updatedAt",
		"sourceAgent.runId",
	),
	quarantine: project(
		...OWNER,
		"quarantineId",
		"content",
		"status",
		"sourceEventIds",
	),
	episode: project(
		...OWNER,
		"episodeId",
		"title",
		"summary",
		"updatedAt",
		"sourceEventIds",
	),
}

export const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.map((item) => String(item)) : []

export function citedEventIds(doc: Document): string[] {
	return [
		...strings(doc.sourceEventIds),
		...strings(doc.provenance?.supportingEventIds),
	]
}

export function textOf(kind: MemoryId["kind"], doc: Document): string {
	switch (kind) {
		case "message":
			return String(doc.body ?? "")
		case "fact":
			return String(doc.value ?? "")
		case "procedure":
			return [doc.name, ...strings(doc.steps)].filter(Boolean).join("\n")
		case "quarantine":
			return String(doc.content ?? "")
		case "episode":
			return [doc.title, doc.summary].filter(Boolean).join("\n")
	}
}

function revisionOf(kind: MemoryId["kind"], doc: Document): string {
	const updated =
		doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : ""
	switch (kind) {
		case "message":
			return doc.invalidAt instanceof Date ? doc.invalidAt.toISOString() : ""
		case "quarantine":
			return String(doc.status ?? "")
		case "episode":
			return updated
		default:
			return `${String(doc.revision ?? "")}:${updated}`
	}
}

export function itemDigest(partition: Partition, entry: ForgetEntry): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				partition.agentId,
				partition.scope,
				partition.scopeRef,
				entry.id,
				entry.revision,
			]),
		)
		.digest("hex")
		.slice(0, 32)
}

export const inPartition = (partition: Partition, doc: Document) =>
	(doc.scope ?? "agent") === partition.scope &&
	(doc.scopeRef ?? `agent:${partition.agentId}`) === partition.scopeRef

/** An id in another partition carries it, and keeps its text to itself. */
export function relatedEntry(
	partition: Partition,
	{ id, kind, text }: Pick<ForgetItem, "id" | "kind" | "text">,
	doc: Document,
	reason: string,
): ForgetItem {
	if (inPartition(partition, doc)) return { id, kind, text, reason }
	const where = new URLSearchParams({
		scope: String(doc.scope ?? "agent"),
		scopeRef: String(doc.scopeRef ?? `agent:${partition.agentId}`),
	})
	return { id: `${id}?${where}`, kind, text: "", reason }
}

export type Kind = {
	kind: "fact" | "procedure"
	current: Collection
	revisions: Collection
	identity: (doc: Document) => Document
	target: (doc: Document) => MemoryId
}

export function derivedKinds(db: Db, prefix: string): [Kind, Kind] {
	return [
		{
			kind: "fact",
			current: structuredMemCollection(db, prefix),
			revisions: structuredMemRevisionsCollection(db, prefix),
			identity: (doc) => ({
				agentId: doc.agentId,
				scope: doc.scope,
				scopeRef: doc.scopeRef,
				type: doc.type,
				key: doc.key,
			}),
			target: (doc) => ({
				kind: "fact",
				id: factId(String(doc.type), String(doc.key)),
				type: String(doc.type),
				key: String(doc.key),
			}),
		},
		{
			kind: "procedure",
			current: proceduresCollection(db, prefix),
			revisions: procedureRevisionsCollection(db, prefix),
			identity: (doc) => ({
				agentId: doc.agentId,
				scope: doc.scope,
				scopeRef: doc.scopeRef,
				procedureId: doc.procedureId,
			}),
			target: (doc) => ({
				kind: "procedure",
				id: procedureId(String(doc.procedureId)),
				procedureId: String(doc.procedureId),
			}),
		},
	]
}

/**
 * Everything `ids` would take with it in this partition (`items`), and what
 * cites the same messages (`related`, never deleted unless asked by id). Runs
 * inside the delete's transaction: ids and keys only, no text.
 */
export async function planForget(params: {
	db: Db
	prefix: string
	partition: Partition
	ids: string[]
	session?: ClientSession
}): Promise<ForgetPlan> {
	const { db, prefix, partition, session } = params
	const { agentId } = partition
	const read = (projection: Document) =>
		session ? { session, projection } : { projection }
	const events = eventsCollection(db, prefix)
	const quarantine = memoryQuarantineCollection(db, prefix)
	const episodes = episodesCollection(db, prefix)
	const [facts, procedures] = derivedKinds(db, prefix)
	const items = new Map<string, ForgetEntry>()
	const related = new Map<string, ForgetItem>()

	const add = (
		target: MemoryId,
		doc: Document,
		reason: string,
		cites: string[] = [],
		copy = false,
	) => {
		if (items.has(target.id)) return
		related.delete(target.id)
		items.set(target.id, {
			id: target.id,
			kind: target.kind,
			text: textOf(target.kind, doc),
			reason,
			target,
			doc,
			revision: revisionOf(target.kind, doc),
			copy,
			cites,
		})
	}
	const relate = (target: MemoryId, doc: Document, reason: string) => {
		const text = textOf(target.kind, doc)
		const row = relatedEntry(partition, { ...target, text }, doc, reason)
		if (!items.has(row.id) && !related.has(row.id)) related.set(row.id, row)
	}
	const messageTarget = (doc: Document): MemoryId => ({
		kind: "message",
		id: messageId(String(doc.eventId)),
		eventId: String(doc.eventId),
	})
	const quarantineTarget = (doc: Document): MemoryId => ({
		kind: "quarantine",
		id: quarantineEntryId(String(doc.quarantineId)),
		quarantineId: String(doc.quarantineId),
	})

	const load = async (target: MemoryId): Promise<Document | null> => {
		switch (target.kind) {
			case "message":
				return events.findOne(
					{ ...partition, eventId: target.eventId },
					read(FIELDS.message),
				)
			case "fact":
				return facts.current.findOne(
					{ ...partition, type: target.type, key: target.key },
					read(FIELDS.fact),
				)
			case "procedure":
				return procedures.current.findOne(
					{ ...partition, procedureId: target.procedureId },
					read(FIELDS.procedure),
				)
			case "quarantine": {
				const row = await quarantine.findOne(
					{ agentId, quarantineId: target.quarantineId },
					read(FIELDS.quarantine),
				)
				return row && inPartition(partition, row) ? row : null
			}
			case "episode":
				return episodes.findOne(
					{ ...partition, episodeId: target.episodeId },
					read(FIELDS.episode),
				)
		}
	}
	// A correction keeps the older value in history, and that value came from
	// the older message. `introduced` is what the current value added.
	const sourcesOf = async (kind: Kind, doc: Document) => {
		const revisions = await kind.revisions
			.find(
				kind.identity(doc),
				read(project("revision", "value", "searchText", ...SOURCES)),
			)
			.sort({ revision: 1 })
			.toArray()
		const value = (row: Document) => row.value ?? row.searchText
		const rows = [...revisions, doc]
		let first = rows.length - 1
		while (first > 0 && value(rows[first - 1]) === value(doc)) first--
		const before = new Set(rows.slice(0, first).flatMap(citedEventIds))
		return {
			all: [...new Set(rows.flatMap(citedEventIds))],
			introduced: rows
				.slice(first)
				.flatMap(citedEventIds)
				.filter((id) => !before.has(id)),
		}
	}

	const { parsed, foreign } = parseMemoryIds(params.ids, partition)
	const missing = [...foreign]
	const sources = new Map<string, string>()
	for (const target of parsed) {
		const doc = await load(target)
		if (!doc) {
			missing.push(target.id)
			continue
		}
		const cited =
			target.kind === "fact"
				? (await sourcesOf(facts, doc)).all
				: target.kind === "procedure"
					? (await sourcesOf(procedures, doc)).all
					: target.kind === "message"
						? []
						: strings(doc.sourceEventIds)
		add(target, doc, "requested", cited)
		if (target.kind !== "episode")
			for (const eventId of cited) sources.set(eventId, target.id)
	}

	for (const [eventId, citer] of sources) {
		const event = await events.findOne(
			{ agentId, eventId },
			read(FIELDS.message),
		)
		if (!event) continue
		if (inPartition(partition, event))
			add(messageTarget(event), event, `source of ${citer}`)
		else
			relate(
				messageTarget(event),
				event,
				"a source message in another scope; forget it there",
			)
	}

	const eventIds = [...items.values()]
		.filter((entry) => entry.kind === "message")
		.map((entry) => String(entry.doc.eventId))
	const cited = new Set(eventIds)

	if (eventIds.length > 0) {
		for (const kind of [facts, procedures]) {
			const citing = {
				agentId,
				$or: [
					{ sourceEventIds: { $in: eventIds } },
					{ "provenance.supportingEventIds": { $in: eventIds } },
					{ "sourceAgent.runId": { $in: eventIds } },
				],
			}
			const rows = [
				...(await kind.current.find(citing, read(IDENTITY)).toArray()),
				...(await kind.revisions.find(citing, read(IDENTITY)).toArray()),
			]
			for (const row of rows) {
				const doc = await kind.current.findOne(
					kind.identity(row),
					read(FIELDS[kind.kind]),
				)
				if (!doc) continue
				const target = kind.target(doc)
				if (!inPartition(partition, doc)) {
					relate(target, doc, "cites a forgotten message, in another scope")
					continue
				}
				const { all, introduced } = await sourcesOf(kind, doc)
				const runId = String(doc.sourceAgent?.runId ?? "")
				if (cited.has(runId)) all.push(runId)
				const basis = introduced.length > 0 ? introduced : all
				if (basis.every((eventId) => cited.has(eventId)))
					add(target, doc, "built only from forgotten messages", all)
				else relate(target, doc, "also has other sources")
			}
		}
	}

	const chosenFacts = [...items.values()].flatMap((entry) =>
		entry.target.kind === "fact" ? [{ ...entry.target, text: entry.text }] : [],
	)
	if (chosenFacts.length > 0) {
		const values = new Set(chosenFacts.map((fact) => fact.text))
		const inferred = await facts.current
			.find(
				{ ...partition, "provenance.derivedFrom": { $in: [...values] } },
				read(FIELDS.fact),
			)
			.toArray()
		for (const doc of inferred) {
			if (strings(doc.provenance?.derivedFrom).every((v) => values.has(v)))
				add(facts.target(doc), doc, "inferred only from forgotten facts")
			else relate(facts.target(doc), doc, "also inferred from other facts")
		}
		const pending = await quarantine
			.find(
				{
					agentId,
					$or: chosenFacts.map((fact) => ({
						"structuredCandidate.type": fact.type,
						"structuredCandidate.key": fact.key,
					})),
				},
				read(FIELDS.quarantine),
			)
			.toArray()
		for (const row of pending)
			if (inPartition(partition, row))
				add(
					quarantineTarget(row),
					row,
					"a pending version of a forgotten fact",
					strings(row.sourceEventIds),
				)
	}

	if (eventIds.length > 0) {
		const citing = { agentId, sourceEventIds: { $in: eventIds } }
		const copy = (target: MemoryId, row: Document, reason: string) =>
			inPartition(partition, row)
				? add(target, row, reason, strings(row.sourceEventIds), true)
				: relate(target, row, "cites a forgotten message, in another scope")
		const held = await quarantine
			.find(citing, read(FIELDS.quarantine))
			.toArray()
		for (const row of held)
			copy(
				quarantineTarget(row),
				row,
				"holds a forgotten message and is deleted with it",
			)
		const summaries = await episodes
			.find(citing, read(FIELDS.episode))
			.toArray()
		for (const row of summaries) {
			const kept = strings(row.sourceEventIds).filter((id) => !cited.has(id))
			copy(
				{
					kind: "episode",
					id: episodeEntryId(String(row.episodeId)),
					episodeId: String(row.episodeId),
				},
				row,
				`summarizes a forgotten message and is deleted with it; ${kept.length} other message(s) lose this summary`,
			)
		}
	}

	return { items, related, missing }
}
