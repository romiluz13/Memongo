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

export type ForgetKind = MemoryId["kind"]

export type ForgetItem = {
	id: string
	kind: ForgetKind
	text: string
	reason: string
}

export type ForgetEntry = ForgetItem & {
	target: MemoryId
	doc: Document
	revision: string
	/** Deleted with its message, whether or not the caller passes its id. */
	copy: boolean
}

export type ForgetPlan = {
	items: Map<string, ForgetEntry>
	related: Map<string, ForgetItem>
	missing: string[]
}

// A shorter text such as "yes" occurs inside unrelated rows.
const MIN_CONTAINED_TEXT = 12
const MAX_COMPARED_TEXT = 1000

export const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.map((item) => String(item)) : []

export function citedEventIds(doc: Document): string[] {
	return [
		...strings(doc.sourceEventIds),
		...strings(doc.provenance?.supportingEventIds),
	]
}

// ASCII only, as MongoDB's $toLower is, so both tests below fold alike.
const fold = (text: string) =>
	text.replace(/[A-Z]+/g, (run) => run.toLowerCase())

const needleOf = (original: string) => ({
	wanted: fold(original.slice(0, MAX_COMPARED_TEXT)),
	contained: original.length >= MIN_CONTAINED_TEXT,
})

/** Whether `text` repeats `original`: contains it, or for a short one equals it. */
export function repeats(text: unknown, original: string): boolean {
	if (typeof text !== "string") return false
	const { wanted, contained } = needleOf(original)
	return contained ? fold(text).includes(wanted) : fold(text) === wanted
}

/**
 * `repeats` as a filter: a literal scan inside the transaction, where Search
 * cannot be read and would lag behind the writes anyway.
 */
export function repeatsFilter(field: string, original: string): Document {
	const { wanted, contained } = needleOf(original)
	const value = {
		$toLower: {
			$cond: [{ $eq: [{ $type: `$${field}` }, "string"] }, `$${field}`, ""],
		},
	}
	// $literal: a text that starts with "$" is not a field path.
	const needle = { $literal: wanted }
	return {
		$expr: contained
			? { $gte: [{ $indexOfCP: [value, needle] }, 0] }
			: { $eq: [value, needle] },
	}
}

function textOf(kind: ForgetKind, doc: Document): string {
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

function revisionOf(kind: ForgetKind, doc: Document): string {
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

const inPartition = (partition: Partition, doc: Document) =>
	(doc.scope ?? "agent") === partition.scope &&
	(doc.scopeRef ?? `agent:${partition.agentId}`) === partition.scopeRef

type Kind = {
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
 * only mentions it (`related`, never deleted unless the caller asks by id).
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
	const options = session ? { session } : {}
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
		})
	}
	// An id in another partition carries it, so it cannot be read as our own.
	const relate = (target: MemoryId, doc: Document, reason: string) => {
		const id = inPartition(partition, doc)
			? target.id
			: `${target.id}?${new URLSearchParams({
					scope: String(doc.scope ?? "agent"),
					scopeRef: String(doc.scopeRef ?? `agent:${agentId}`),
				})}`
		if (items.has(id) || related.has(id)) return
		related.set(id, {
			id,
			kind: target.kind,
			text: textOf(target.kind, doc),
			reason,
		})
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
					options,
				)
			case "fact":
				return facts.current.findOne(
					{ ...partition, type: target.type, key: target.key },
					options,
				)
			case "procedure":
				return procedures.current.findOne(
					{ ...partition, procedureId: target.procedureId },
					options,
				)
			case "quarantine": {
				const row = await quarantine.findOne(
					{ agentId, quarantineId: target.quarantineId },
					options,
				)
				return row && inPartition(partition, row) ? row : null
			}
			case "episode":
				return episodes.findOne(
					{ ...partition, episodeId: target.episodeId },
					options,
				)
		}
	}
	// A correction keeps the older value in history, and that value came from
	// the older message.
	const citationsWithHistory = async (kind: Kind, doc: Document) => {
		const revisions = await kind.revisions
			.find(kind.identity(doc), options)
			.toArray()
		return [...new Set([doc, ...revisions].flatMap(citedEventIds))]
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
		add(target, doc, "requested")
		const cited =
			target.kind === "fact"
				? await citationsWithHistory(facts, doc)
				: target.kind === "procedure"
					? await citationsWithHistory(procedures, doc)
					: target.kind === "quarantine"
						? strings(doc.sourceEventIds)
						: []
		for (const eventId of cited) sources.set(eventId, target.id)
	}

	for (const [eventId, citer] of sources) {
		const event = await events.findOne({ agentId, eventId }, options)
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

	const messages = () =>
		[...items.values()].filter((entry) => entry.kind === "message")
	const eventIds = messages().map((entry) => String(entry.doc.eventId))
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
				...(await kind.current.find(citing, options).toArray()),
				...(await kind.revisions.find(citing, options).toArray()),
			]
			for (const row of rows) {
				const doc = await kind.current.findOne(kind.identity(row), options)
				if (!doc) continue
				const target = kind.target(doc)
				if (!inPartition(partition, doc)) {
					relate(
						target,
						doc,
						"built from a forgotten message, in another scope",
					)
					continue
				}
				const all = await citationsWithHistory(kind, doc)
				const runId = String(doc.sourceAgent?.runId ?? "")
				if (cited.has(runId)) all.push(runId)
				if (all.every((eventId) => cited.has(eventId)))
					add(target, doc, "built only from forgotten messages")
				else relate(target, doc, "also has other sources")
			}
		}
	}

	const values = new Set(
		[...items.values()]
			.filter((entry) => entry.kind === "fact")
			.map((entry) => entry.text),
	)
	if (values.size > 0) {
		const inferred = await facts.current
			.find(
				{ ...partition, "provenance.derivedFrom": { $in: [...values] } },
				options,
			)
			.toArray()
		for (const doc of inferred) {
			if (strings(doc.provenance?.derivedFrom).every((v) => values.has(v)))
				add(facts.target(doc), doc, "inferred only from forgotten facts")
			else relate(facts.target(doc), doc, "also inferred from other facts")
		}
	}

	const texts = [
		...new Set(
			[...items.values()]
				.filter((entry) => entry.kind === "message" || entry.kind === "fact")
				.map((entry) => entry.text)
				.filter(Boolean),
		),
	]
	const repeatsForgotten = (text: unknown) =>
		texts.some((original) => repeats(text, original))

	if (eventIds.length > 0) {
		const quarantined = await quarantine
			.find({ agentId, sourceEventIds: { $in: eventIds } }, options)
			.toArray()
		for (const row of quarantined)
			add(
				quarantineTarget(row),
				row,
				"holds a forgotten message and is deleted with it",
				true,
			)
	}
	if (texts.length > 0) {
		const identities = new Set([...items.keys()])
		for (const row of await quarantine.find({ agentId }, options).toArray()) {
			if (!inPartition(partition, row)) continue
			const candidate = row.structuredCandidate
			if (
				repeatsForgotten(row.content) ||
				repeatsForgotten(candidate?.value) ||
				(candidate &&
					identities.has(factId(String(candidate.type), String(candidate.key))))
			)
				add(quarantineTarget(row), row, "a pending copy of a forgotten text")
		}
	}

	if (eventIds.length > 0) {
		const summaries = await episodes
			.find({ agentId, sourceEventIds: { $in: eventIds } }, options)
			.toArray()
		for (const row of summaries) {
			const kept = strings(row.sourceEventIds).filter((id) => !cited.has(id))
			add(
				{
					kind: "episode",
					id: episodeEntryId(String(row.episodeId)),
					episodeId: String(row.episodeId),
				},
				row,
				`summarizes a forgotten message and is deleted with it; ${kept.length} other message(s) lose this summary`,
				true,
			)
		}
	}

	for (const { doc } of messages()) {
		if (doc.role !== "user" || !doc.sessionId) continue
		const [reply] = await events
			.find(
				{
					...partition,
					sessionId: doc.sessionId,
					$or: [
						{ timestamp: { $gt: doc.timestamp } },
						{ timestamp: doc.timestamp, eventId: { $gt: doc.eventId } },
					],
				},
				options,
			)
			.sort({ timestamp: 1, eventId: 1 })
			.limit(1)
			.toArray()
		if (reply?.role === "assistant")
			relate(messageTarget(reply), reply, "the reply to a forgotten message")
	}

	if (texts.length > 0) {
		const repeatedIn = async (collection: Collection, field: string) =>
			collection
				.find(
					{
						...partition,
						$or: texts.map((original) => repeatsFilter(field, original)),
					},
					options,
				)
				.toArray()
		for (const doc of await repeatedIn(events, "body"))
			relate(messageTarget(doc), doc, "repeats a forgotten text")
		for (const doc of await repeatedIn(facts.current, "value"))
			relate(facts.target(doc), doc, "repeats a forgotten text")
		for (const doc of await repeatedIn(procedures.current, "searchText"))
			relate(procedures.target(doc), doc, "repeats a forgotten text")
	}

	return { items, related, missing }
}
