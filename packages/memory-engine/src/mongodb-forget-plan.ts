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

/** Rows of other scopes, by collection: counted, never named. */
export type Elsewhere = Map<string, Set<string>>

export type ForgetPlan = {
	items: Map<string, ForgetEntry>
	related: Map<string, ForgetItem>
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
 * Everything `ids` would take with it in this partition (`items`) and what else
 * is affected (`related`). Runs inside the delete's transaction.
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
			.find(identity, read(FIELDS[kind.kind]))
			.sort({ revision: 1 })
			.toArray()

	// An update's audit snapshot has no revision number, so the newest audit
	// row is what says which value an ended item held last.
	const lastValue = async (kind: Kind, identity: Document) => {
		const match = Object.fromEntries(
			Object.entries(identity)
				.filter(([field]) => field !== "agentId")
				.map(([field, value]) => [`newValue.${field}`, value]),
		)
		const [row] = await mutationsCollection(db, prefix)
			.find(
				{ agentId, collectionName: kind.name, ...match },
				read(project("newValue", "timestamp")),
			)
			.sort({ timestamp: -1 })
			.limit(1)
			.toArray()
		return row?.newValue as Document | undefined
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
				read(project("collectionName", ...AUDIT_SIDES)),
			)
			.toArray()

		// A fact or procedure that cites a forgotten message anywhere goes whole:
		// the stored ids cannot say which message wrote which of its values.
		for (const kind of [facts, procedures]) {
			const found = new Map<
				string,
				{ identity: Document; snapshots: Document[] }
			>()
			const note = (row: Document, snapshots: Document[] = []) => {
				const identity = kind.identity(row)
				const key = JSON.stringify(identity)
				const entry = found.get(key) ?? { identity, snapshots: [] }
				entry.snapshots.push(...snapshots)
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
					note(
						{ ...side, agentId },
						[row.oldValue, row.newValue].filter(Boolean),
					)
			}

			for (const [key, { identity, snapshots }] of found) {
				if (!inPartition(partition, identity)) {
					noteElsewhere(elsewhere, kind.name, key)
					continue
				}
				const current = await kind.current.findOne(
					identity,
					read(FIELDS[kind.kind]),
				)
				const history = await versionsOf(kind, identity)
				const versions = [
					...snapshots,
					...history,
					...(current ? [current] : []),
				]
				// One that expired or was removed is shown by its last value.
				const last =
					current ??
					(await lastValue(kind, identity)) ??
					history.at(-1) ??
					snapshots[0]
				if (!last) continue
				const doc = { ...last, ...identity }
				const cites = [...new Set(versions.flatMap(citedBy))]
				const others = cites.filter((eventId) => !cited.has(eventId)).length
				const ended = current
					? ""
					: "; it had already ended, and its history goes too"
				const supported =
					others > 0
						? `; ${others} other message(s) also support it and stay`
						: ""
				add(
					kind.target(doc),
					doc,
					`built from a forgotten message and deleted with it${ended}${supported}`,
					cites,
					true,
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

	return {
		items,
		related,
		elsewhere,
		missing: missing.filter((id) => !items.has(id)),
	}
}
