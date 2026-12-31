// Later replies that may repeat a forgotten text in part. They are only listed
// in a preview, for the caller to choose.
import type { Db } from "mongodb"
import { STOP_WORDS } from "./mongodb-entity-extractor.js"
import {
	type ForgetEntry,
	type ForgetItem,
	textOf,
} from "./mongodb-forget-plan.js"
import { messageId, type Partition } from "./mongodb-memory-ids.js"
import { eventsCollection } from "./mongodb-schema.js"

// Their own room beside the other related rows, so neither pushes the other out.
const ECHO_LIMIT = 20
// A preview reads at most this many later replies, the newest ones.
const SCAN_LIMIT = 1000

const REASON =
	"a later reply that uses words of a forgotten text and may repeat it"
// For an item with no time to start from, "later" would not be true.
const UNDATED_REASON =
	"a reply that uses words of a forgotten text and may repeat it"

// Marks stay inside their word; NFC makes both encodings of an accent equal.
const SEPARATORS = /[^\p{L}\p{M}\p{N}]+/u

// How people ask to have something kept or dropped, not what they asked about.
const REQUEST_WORDS = new Set(["please", "remember", "forget", "forgot"])

const wordsOf = (text: string) =>
	new Set(text.normalize("NFC").toLowerCase().split(SEPARATORS))

/** One word with a digit, or two long words, make a reply a likely repeat. */
function distinctive(text: string) {
	const words = [...wordsOf(text)]
	return {
		numbers: words.filter((word) => /\d/.test(word) && word.length >= 3),
		long: words.filter(
			(word) =>
				!/\d/.test(word) &&
				word.length >= 6 &&
				!STOP_WORDS.has(word) &&
				!REQUEST_WORDS.has(word),
		),
	}
}

export async function findEchoes(params: {
	db: Db
	prefix: string
	partition: Partition
	entries: ForgetEntry[]
	/** Ids the preview shows already. */
	listed: Set<string>
}): Promise<{ echoes: ForgetItem[]; more: boolean }> {
	const { db, prefix, partition, entries, listed } = params
	const times = await citedTimes(db, prefix, partition, entries)
	// Each item starts at its own time: a reply cannot repeat what was not said
	// yet. A fact with a value that cites no message, or one that is gone, has
	// no such time.
	// An assistant's words are not used: each reply added would pull in more.
	const sought = entries
		.flatMap((entry) => {
			if (entry.kind === "message") {
				return entry.doc.role === "user"
					? [
							{
								text: textOf(entry.kind, entry.doc),
								since: Number(entry.doc.timestamp),
							},
						]
					: []
			}
			if (entry.kind !== "fact") return []
			const said = (entry.saidIn ?? []).map((id) => times.get(id))
			const since =
				said.length > 0 && said.every((time) => time !== undefined)
					? Math.min(...said)
					: undefined
			return entry.values.map((text) => ({ text, since }))
		})
		.map(({ text, since }) => ({ since, ...distinctive(text) }))
		.filter(({ numbers, long }) => numbers.length > 0 || long.length >= 2)
	if (sought.length === 0) return { echoes: [], more: false }
	const starts = sought.flatMap(({ since }) => since ?? [])
	const window =
		starts.length === sought.length
			? { timestamp: { $gte: new Date(Math.min(...starts)) } }
			: {}
	// One past the limit, to know whether the limit cut the scan.
	const replies = await eventsCollection(db, prefix)
		.find({ ...partition, ...window, role: "assistant" })
		.sort({ timestamp: -1 })
		.limit(SCAN_LIMIT + 1)
		.project({ _id: 0, eventId: 1, body: 1, timestamp: 1 })
		.toArray()
	const matching = replies.slice(0, SCAN_LIMIT).flatMap((doc) => {
		if (listed.has(messageId(String(doc.eventId)))) return []
		const words = wordsOf(textOf("message", doc))
		const repeated = sought.filter(
			({ since, numbers, long }) =>
				(since === undefined || Number(doc.timestamp) >= since) &&
				(numbers.some((word) => words.has(word)) ||
					long.filter((word) => words.has(word)).length >= 2),
		)
		if (repeated.length === 0) return []
		const dated = repeated.some(({ since }) => since !== undefined)
		return [{ doc, reason: dated ? REASON : UNDATED_REASON }]
	})
	return {
		echoes: matching.slice(0, ECHO_LIMIT).map(({ doc, reason }) => ({
			id: messageId(String(doc.eventId)),
			kind: "message",
			text: textOf("message", doc),
			reason,
		})),
		more: replies.length > SCAN_LIMIT || matching.length > ECHO_LIMIT,
	}
}

/** When each message that a forgotten value cites was said, if it is stored. */
async function citedTimes(
	db: Db,
	prefix: string,
	partition: Partition,
	entries: ForgetEntry[],
): Promise<Map<string, number>> {
	const cited = entries.flatMap((entry) =>
		entry.kind === "fact" ? (entry.saidIn ?? []) : [],
	)
	if (cited.length === 0) return new Map()
	const rows = await eventsCollection(db, prefix)
		.find({ ...partition, eventId: { $in: [...new Set(cited)] } })
		.project({ _id: 0, eventId: 1, timestamp: 1 })
		.toArray()
	return new Map(
		rows.map((row) => [String(row.eventId), Number(row.timestamp)]),
	)
}
