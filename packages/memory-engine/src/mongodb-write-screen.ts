// The one admission seam for memory writes (#79): a writer passes its free text
// through screenWrite, and stores a match that has to wait with holdForReview.
// mongodb-write-screen-writers.test.ts lists the writers and the exceptions.
import { BSON, type ClientSession, type Db, type Document } from "mongodb"
import { createHash, randomUUID } from "node:crypto"
import {
	classifyInjection,
	INJECTION_PATTERNS,
	type InjectionVerdict,
} from "./mongodb-injection-classifier.js"
import { memoryQuarantineCollection } from "./mongodb-schema.js"

const PATTERN_IDS = new Set(INJECTION_PATTERNS.map((entry) => entry.id))

/**
 * Every string inside a value, object keys included. A string that is exactly
 * a pattern id is left out: approved memory names its patterns in provenance,
 * and "ignore-previous-instructions" matches its own pattern.
 */
export function freeTextOf(value: unknown): string[] {
	const found: string[] = []
	const seen = new Set<object>()
	const visit = (item: unknown): void => {
		if (typeof item === "string") {
			if (item.trim() !== "" && !PATTERN_IDS.has(item)) found.push(item)
			return
		}
		if (item === null || typeof item !== "object" || seen.has(item)) return
		seen.add(item)
		if (Array.isArray(item)) {
			for (const part of item) visit(part)
			return
		}
		const proto = Object.getPrototypeOf(item)
		if (proto !== Object.prototype && proto !== null) return
		for (const [key, part] of Object.entries(item)) {
			visit(key)
			visit(part)
		}
	}
	visit(value)
	return found
}

/**
 * The texts of a write that its stored version does not hold already: those
 * were admitted, maybe by a reviewer, and are not screened again.
 */
export function newTextOf(value: unknown, stored: unknown): string[] {
	const known = new Set(freeTextOf(stored))
	return freeTextOf(value).filter((text) => !known.has(text))
}

/** What matched; null from screenWrite means the text may be stored. */
export type ScreenMatch = Pick<InjectionVerdict, "tier" | "matchedPatterns">

/**
 * Screens each text on its own: joined, two harmless fields can match a
 * pattern that neither holds.
 */
export function screenWrite(texts: string[]): ScreenMatch | null {
	const matched = new Set<string>()
	for (const content of texts)
		for (const id of classifyInjection({ content }).matchedPatterns)
			matched.add(id)
	return matched.size > 0
		? { tier: "pattern", matchedPatterns: [...matched] }
		: null
}

/** The flag of a stored message; absent means nothing matched. */
export function messageFlag(message: {
	body: string
	channel?: string
	metadata?: Record<string, unknown>
}): { injectionPatterns?: string[] } {
	const { body, channel, metadata } = message
	const match = screenWrite([body, ...freeTextOf([channel, metadata])])
	return match ? { injectionPatterns: match.matchedPatterns } : {}
}

/** Selects messages that something may be derived from. */
export const UNFLAGGED_MESSAGE = {
	injectionPatterns: { $exists: false },
} as const

/** The fields a reviewer must see next to the main text of a held write. */
export function otherFields(fields: Record<string, unknown>): string[] {
	const present = Object.fromEntries(
		Object.entries(fields).filter(
			([, value]) =>
				value !== undefined && !(Array.isArray(value) && value.length === 0),
		),
	)
	return Object.keys(present).length > 0
		? [`Other fields: ${BSON.EJSON.stringify(present)}`]
		: []
}

/**
 * Stores a matched write in memory_quarantine. `same` finds the pending row of
 * an earlier attempt, which is reused. When the text shown to the reviewer
 * changed, the row gets a new quarantineId, so an approval of the older text
 * finds nothing.
 */
export async function holdForReview(params: {
	db: Db
	prefix: string
	session?: ClientSession
	agentId: string
	scope: string
	scopeRef: string
	match: ScreenMatch
	same: Document
	payload: Document
	/** Everything of this write a reviewer reads. */
	shown: string
	sourceEventIds?: string[]
	/** Date of the source event, stored together with its ids. */
	validFrom?: Date
}): Promise<string> {
	const { agentId, scope, scopeRef, match, session, validFrom } = params
	const rows = memoryQuarantineCollection(params.db, params.prefix)
	const options = session ? { session } : {}
	const payload = {
		// A server that does not know a row's kind would store `content` as a
		// fact, and refuses a row without any.
		content: "",
		...params.payload,
		classification: "injection-likely",
		tier: match.tier,
		matchedPatterns: match.matchedPatterns,
	}
	const shownHash = createHash("sha256").update(params.shown).digest("hex")
	const sources = params.sourceEventIds ?? []
	const existing = await rows.findOne(
		{ agentId, status: "pending-review", scope, scopeRef, ...params.same },
		{
			projection: { quarantineId: 1, shownHash: 1, validFrom: 1 },
			...options,
		},
	)
	if (typeof existing?.quarantineId === "string") {
		const unchanged = existing.shownHash === shownHash
		const quarantineId = unchanged ? existing.quarantineId : randomUUID()
		const reused = await rows.updateOne(
			{ quarantineId: existing.quarantineId, status: "pending-review" },
			{
				$set: {
					...payload,
					shownHash,
					quarantineId,
					...(unchanged ? {} : { createdAt: new Date() }),
					...(validFrom ? { validFrom, sourceEventIds: sources } : {}),
				},
				// Set by an approval of an earlier text, whose answer was lost.
				$unset: { memoryId: "" },
				// The row's date belongs to the event stored with it.
				...(!validFrom && !existing.validFrom && sources.length > 0
					? { $addToSet: { sourceEventIds: { $each: sources } } }
					: {}),
			},
			options,
		)
		// Zero when a reviewer claimed the row in between: this is a new one.
		if (reused.matchedCount > 0) return quarantineId
	}
	const quarantineId = randomUUID()
	await rows.insertOne(
		{
			quarantineId,
			agentId,
			scope,
			scopeRef,
			...payload,
			shownHash,
			status: "pending-review",
			createdAt: new Date(),
			...(validFrom ? { validFrom } : {}),
			...(params.sourceEventIds ? { sourceEventIds: sources } : {}),
		},
		options,
	)
	return quarantineId
}
