// #79: text reached memory through writers that nobody had listed. A new file
// that writes to the database fails here until someone decides whether its text
// needs screenWrite.
import { readdirSync, readFileSync } from "node:fs"
import { expect, it } from "vitest"

const SCREENED = [
	"mongodb-consolidator.ts",
	"mongodb-derived-memory.ts",
	"mongodb-events.ts",
	"mongodb-kb.ts",
	"mongodb-migration.ts",
	"mongodb-procedures.ts",
	"mongodb-structured-memory.ts",
]

const EXEMPT: Record<string, string[]> = {
	"derives only from messages that are not flagged": [
		"mongodb-episodes.ts",
		"mongodb-graph.ts",
	],
	"projects files and transcripts the operator syncs; a documented limit": [
		"mongodb-sync.ts",
	],
	"builds each message with buildCanonicalEventDocument, which flags it": [
		"mongodb-manager-write.ts",
	],
	"stores a document that mongodb-kb.ts has screened": [
		"mongodb-kb-large-import.ts",
	],
	"writes the review queue itself": [
		"mongodb-held-writes.ts",
		"mongodb-quarantine-review.ts",
		"mongodb-write-screen.ts",
	],
	"changes counters, states or copies of stored text, adds no text": [
		"mongodb-access-tracker.ts",
		"mongodb-forget-copies.ts",
		"mongodb-manager-read.ts",
		"mongodb-manager-sync.ts",
		"mongodb-retract.ts",
		"mongodb-search-index-repair-store.ts",
		"mongodb-user-erasure.ts",
	],
	"writes operational records that no recall returns as memory": [
		"mongodb-cost-ledger.ts",
		"mongodb-erasure-epoch.ts",
		"mongodb-lane-coverage.ts",
		"mongodb-memory-jobs.ts",
		"mongodb-mutations.ts",
		"mongodb-ops.ts",
		"mongodb-recall-traces.ts",
		"mongodb-relevance.ts",
		"mongodb-search-index-repair-loop.ts",
		"mongodb-telemetry.ts",
		"mongodb-write-fence.ts",
	],
}

const WRITES =
	/\.(insertOne|insertMany|updateOne|updateMany|replaceOne|bulkWrite|findOneAndUpdate|findOneAndReplace)\(|\$merge\b|\$out\b/

const sources = readdirSync(import.meta.dirname, { recursive: true })
	.map(String)
	.filter(
		(name) =>
			name.endsWith(".ts") &&
			!name.endsWith(".test.ts") &&
			!name.startsWith("test-helpers"),
	)
const read = (name: string) =>
	readFileSync(`${import.meta.dirname}/${name}`, "utf8")

it("every file that writes to the database is screened or exempt", () => {
	const listed = [...SCREENED, ...Object.values(EXEMPT).flat()]
	expect(sources.filter((name) => WRITES.test(read(name))).sort()).toEqual(
		listed.sort(),
	)
})

it.each(SCREENED)("%s calls the shared screen", (name) => {
	expect(read(name)).toMatch(/\b(screenWrite|messageFlag)\(/)
})
