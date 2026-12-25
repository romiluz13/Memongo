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
import type { Unverified } from "./mongodb-forget-copies.js"
import {
	episodesCollection,
	eventsCollection,
	memoryQuarantineCollection,
	mutationsCollection,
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

/** A fact or procedure that cites a forgotten message: it loses its history. */
export type Touched = {
	kind: "fact" | "procedure"
	identity: Document
	/** Every message a version or audit row of it cites. */
	cites: string[]
	/** The messages that wrote or repeated its current value. */
	writers: string[]
	/** The messages of the version that first wrote its context, and rationale. */
	context: string[]
	rationale: string[]
}

/** Rows of other scopes, by collection: counted, never named. */
export type Elsewhere = Map<string, Set<string>>

export type ForgetPlan = {
	items: Map<string, ForgetEntry>
	related: Map<string, ForgetItem>
	touched: Touched[]
	elsewhere: Elsewhere
	missing: string[]
}

export function noteElsewhere(
	elsewhere: Elsewhere,
	collection: string,
	row: string,
) {
	elsewhere.set(collection, (elsewhere.get(collection) ?? new Set()).add(row))
}

export const elsewhereRows = (elsewhere: Elsewhere): Unverified[] =>
	[...elsewhere].map(([collection, rows]) => ({
		collection,
		reason: `${rows.size} row(s) in other scopes cite a forgotten message; forget them there`,
	}))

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
		"context",
		"provenance.derivedFrom",
		"provenance.rationale",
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
		"provenance.rationale",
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

export const AUDIT_SIDES = ["oldValue", "newValue"] as const

const CITING = [...SOURCES, "sourceAgent.runId"]

/** The audit rows of facts and procedures whose snapshots cite `eventIds`. */
export const auditCiting = (agentId: string, eventIds: string[]): Document => ({
	agentId,
	collectionName: { $in: ["structured_mem", "procedures"] },
	$or: AUDIT_SIDES.flatMap((side) =>
		CITING.map((field) => ({ [`${side}.${field}`]: { $in: eventIds } })),
	),
})

/** Run before anything is deleted: what each version of an item added. */
function attribute(
	versions: Document[],
	current: Document | null,
	citedBy: (row: Document) => string[],
) {
	const value = (row: Document) => row.value ?? row.searchText
	const seen = new Set<string>()
	const vouched = new Set<string>()
	const writers: string[] = []
	let context: string[] | undefined
	let rationale: string[] | undefined
	for (const row of versions) {
		const cites = citedBy(row)
		// Supporting ids cite, but do not vouch for having written the value.
		const sources = cites.filter(
			(id) =>
				strings(row.sourceEventIds).includes(id) ||
				row.sourceAgent?.runId === id,
		)
		if (current && value(row) === value(current))
			writers.push(...sources.filter((id) => !vouched.has(id)))
		// The first version holding a text wrote it; one that added no message
		// speaks for all it cites.
		const added = cites.filter((id) => !seen.has(id))
		const origin = added.length > 0 ? added : cites
		if (current?.context !== undefined && row.context === current.context)
			context ??= origin
		const why = current?.provenance?.rationale
		if (why !== undefined && row.provenance?.rationale === why)
			rationale ??= origin
		for (const id of cites) seen.add(id)
		for (const id of sources) vouched.add(id)
	}
	return { writers, context: context ?? [], rationale: rationale ?? [] }
}

export type Kind = {
	kind: "fact" | "procedure"
	name: "structured_mem" | "procedures"
	current: Collection
	revisions: Collection
	identity: (doc: Document) => Document
	target: (doc: Document) => MemoryId
}

export function derivedKinds(db: Db, prefix: string): [Kind, Kind] {
	return [
		{
			kind: "fact",
			name: "structured_mem",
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
			name: "procedures",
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
 * Everything `ids` would take with it in this partition (`items`), what stays
 * but is affected (`related`), and what loses its history (`touched`). Runs
 * inside the delete's transaction.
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
	const touched: Touched[] = []
	const elsewhere: Elsewhere = new Map()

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
		const { id, kind } = target
		if (!items.has(id) && !related.has(id))
			related.set(id, { id, kind, text: textOf(kind, doc), reason })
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
	const versionsOf = (kind: Kind, identity: Document) =>
		kind.revisions
			.find(
				identity,
				read(
					project(
						...SOURCES,
						"revision",
						"value",
						"searchText",
						"context",
						"provenance.rationale",
						"sourceAgent.runId",
					),
				),
			)
			.sort({ revision: 1 })
			.toArray()

	const { parsed, foreign } = parseMemoryIds(params.ids, partition)
	const missing = [...foreign]
	const sources = new Map<string, string>()
	for (const target of parsed) {
		const doc = await load(target)
		if (!doc) {
			missing.push(target.id)
			continue
		}
		const kind =
			target.kind === "fact"
				? facts
				: target.kind === "procedure"
					? procedures
					: null
		const cited = kind
			? [
					...new Set(
						[...(await versionsOf(kind, kind.identity(doc))), doc].flatMap(
							citedEventIds,
						),
					),
				]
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
		else noteElsewhere(elsewhere, "events", eventId)
	}

	const eventIds = [...items.values()]
		.filter((entry) => entry.kind === "message")
		.map((entry) => String(entry.doc.eventId))
	const cited = new Set(eventIds)

	const citedBy = (row: Document) => {
		const runId = String(row.sourceAgent?.runId ?? "")
		return [...citedEventIds(row), ...(cited.has(runId) ? [runId] : [])]
	}

	if (eventIds.length > 0) {
		const citing = { agentId, sourceEventIds: { $in: eventIds } }
		const copy = (
			target: MemoryId,
			collection: string,
			row: Document,
			reason: string,
		) =>
			inPartition(partition, row)
				? add(target, row, reason, strings(row.sourceEventIds), true)
				: noteElsewhere(elsewhere, collection, target.id)
		// Before anything else can list these rows without marking them copies.
		const held = await quarantine
			.find(citing, read(FIELDS.quarantine))
			.toArray()
		for (const row of held)
			copy(
				quarantineTarget(row),
				"memory_quarantine",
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
				"episodes",
				row,
				`summarizes a forgotten message and is deleted with it; ${kept.length} other message(s) lose this summary`,
			)
		}

		const audited = await mutationsCollection(db, prefix)
			.find(
				auditCiting(agentId, eventIds),
				read(
					project(
						"collectionName",
						...AUDIT_SIDES.flatMap((side) =>
							[...OWNER, ...CITING, "type", "key", "procedureId"].map(
								(field) => `${side}.${field}`,
							),
						),
					),
				),
			)
			.toArray()

		for (const kind of [facts, procedures]) {
			const found = new Map<string, { identity: Document; cites: string[] }>()
			const note = (row: Document, cites: string[] = []) => {
				const identity = kind.identity(row)
				const key = JSON.stringify(identity)
				const entry = found.get(key) ?? { identity, cites: [] }
				entry.cites.push(...cites)
				found.set(key, entry)
			}
			const clauses = {
				agentId,
				$or: [
					{ sourceEventIds: { $in: eventIds } },
					{ "provenance.supportingEventIds": { $in: eventIds } },
					{ "sourceAgent.runId": { $in: eventIds } },
				],
			}
			for (const collection of [kind.current, kind.revisions])
				for (const row of await collection
					.find(clauses, read(IDENTITY))
					.toArray())
					note(row)
			for (const row of audited) {
				if (row.collectionName !== kind.name) continue
				const side = row.newValue ?? row.oldValue
				// A snapshot without its identity names no item; the row still goes.
				if (
					side?.scope &&
					side.scopeRef &&
					(kind.kind === "fact" ? side.type && side.key : side.procedureId)
				)
					note({ ...side, agentId }, [
						...citedBy(row.oldValue ?? {}),
						...citedBy(row.newValue ?? {}),
					])
			}

			for (const [key, { identity, cites }] of found) {
				if (!inPartition(partition, identity)) {
					noteElsewhere(elsewhere, kind.name, key)
					continue
				}
				const current = await kind.current.findOne(
					identity,
					read(FIELDS[kind.kind]),
				)
				const versions = await versionsOf(kind, identity)
				if (current) versions.push(current)
				const item: Touched = {
					kind: kind.kind,
					identity,
					cites: [...new Set([...cites, ...versions.flatMap(citedBy)])],
					...attribute(versions, current, citedBy),
				}
				touched.push(item)
				if (!current) continue
				if (item.writers.some((eventId) => !cited.has(eventId)))
					relate(
						kind.target(current),
						current,
						"its history is deleted with the message",
					)
				else
					add(
						kind.target(current),
						current,
						"no remaining message wrote its current value; earlier values go too",
						item.cites,
					)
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

	const promoted = [...items.values()].flatMap(({ target }) =>
		target.kind === "quarantine" ? [target.quarantineId] : [],
	)
	if (promoted.length > 0) {
		const rows = await facts.current
			.find(
				{ ...partition, "provenance.quarantineId": { $in: promoted } },
				read(FIELDS.fact),
			)
			.toArray()
		for (const doc of rows)
			relate(facts.target(doc), doc, "promoted from a forgotten pending entry")
	}

	return { items, related, touched, elsewhere, missing }
}
