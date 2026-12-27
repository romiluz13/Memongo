// The one admission seam for memory writes (#79): every writer passes its free
// text through screenWrite, and a writer that holds a match stores it with
// holdForReview. mongodb-write-screen-writers.test.ts lists the writers.
import type { ClientSession, Db, Document } from "mongodb"
import { randomUUID } from "node:crypto"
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

/** What matched, or null when the text may be stored as it is. */
export type ScreenMatch = Pick<InjectionVerdict, "tier" | "matchedPatterns"> & {
	/** The screened text, for the reviewer. */
	content: string
}

/** Screens the text a caller could have written, read as one text. */
export function screenWrite(text: string[]): ScreenMatch | null {
	const content = text.join("\n\n")
	const verdict = classifyInjection({ content })
	return verdict.classification === "injection-likely"
		? { tier: verdict.tier, matchedPatterns: verdict.matchedPatterns, content }
		: null
}

/**
 * Stores a matched write in memory_quarantine. A pending row that `same`
 * finds is reused with the latest payload, so a retry adds no second row.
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
	onInsert?: Document
	onReuse?: Document
}): Promise<string> {
	const { agentId, scope, scopeRef, match, session } = params
	const rows = memoryQuarantineCollection(params.db, params.prefix)
	const existing = await rows.findOne(
		{
			agentId,
			status: "pending-review",
			scope,
			scopeRef,
			...params.same,
		},
		{ projection: { quarantineId: 1 }, ...(session ? { session } : {}) },
	)
	const screened = {
		content: match.content,
		classification: "injection-likely",
		tier: match.tier,
		matchedPatterns: match.matchedPatterns,
	}
	if (typeof existing?.quarantineId === "string") {
		await rows.updateOne(
			{ quarantineId: existing.quarantineId },
			{ $set: { ...screened, ...params.payload, ...params.onReuse } },
			session ? { session } : undefined,
		)
		return existing.quarantineId
	}
	const quarantineId = randomUUID()
	await rows.insertOne(
		{
			quarantineId,
			agentId,
			scope,
			scopeRef,
			...screened,
			status: "pending-review",
			createdAt: new Date(),
			...params.payload,
			...params.onInsert,
		},
		session ? { session } : undefined,
	)
	return quarantineId
}
