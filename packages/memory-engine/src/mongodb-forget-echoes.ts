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
	const messages = entries.filter((entry) => entry.kind === "message")
	// A fact with no stored source has no time to start from.
	const since =
		messages.length > 0
			? {
					timestamp: {
						$gte: new Date(
							Math.min(...messages.map((entry) => Number(entry.doc.timestamp))),
						),
					},
				}
			: {}
	// An assistant's words are not used: each reply added would pull in more.
	const sought = [
		...messages
			.filter((entry) => entry.doc.role === "user")
			.map((entry) => textOf(entry.kind, entry.doc)),
		...entries.flatMap((entry) => (entry.kind === "fact" ? entry.values : [])),
	]
		.map(distinctive)
		.filter(({ numbers, long }) => numbers.length > 0 || long.length >= 2)
	if (sought.length === 0) return { echoes: [], more: false }
	// One past the limit, to know whether the limit cut the scan.
	const replies = await eventsCollection(db, prefix)
		.find({ ...partition, ...since, role: "assistant" })
		.sort({ timestamp: -1 })
		.limit(SCAN_LIMIT + 1)
		.project({ _id: 0, eventId: 1, body: 1 })
		.toArray()
	const matching = replies.slice(0, SCAN_LIMIT).filter((doc) => {
		if (listed.has(messageId(String(doc.eventId)))) return false
		const words = wordsOf(textOf("message", doc))
		return sought.some(
			({ numbers, long }) =>
				numbers.some((word) => words.has(word)) ||
				long.filter((word) => words.has(word)).length >= 2,
		)
	})
	return {
		echoes: matching.slice(0, ECHO_LIMIT).map((doc) => ({
			id: messageId(String(doc.eventId)),
			kind: "message",
			text: textOf("message", doc),
			reason: REASON,
		})),
		more: replies.length > SCAN_LIMIT || matching.length > ECHO_LIMIT,
	}
}
