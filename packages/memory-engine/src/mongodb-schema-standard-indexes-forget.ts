// The lookups a forget makes inside its transaction. Without these they would
// scan an agent's rows while holding its write gate.
import type { Db } from "mongodb"
import { isEvidenceMirrorEnabled } from "./mongodb-evidence-mirror.js"
import {
	chunksCollection,
	entitiesCollection,
	entityLinksCollection,
	episodesCollection,
	memoryEvidenceCollection,
	memoryJobsCollection,
	memoryQuarantineCollection,
	procedureRevisionsCollection,
	proceduresCollection,
	recallTracesCollection,
	relationsCollection,
	sessionChunksCollection,
	structuredMemCollection,
	structuredMemRevisionsCollection,
} from "./mongodb-schema-collections.js"

const CITED = "sourceEventIds"
const SUPPORTING = "provenance.supportingEventIds"
const RUN = "sourceAgent.runId"
const FACT_QUOTES = [
	"provenance.derivedFrom",
	"invalidatedBy.byValue",
	"invalidatedBy.byKey",
]

/** Every index starts with agentId. */
const FORGET_INDEXES = [
	// structured_mem and procedures already index {agentId, sourceEventIds}.
	[structuredMemCollection, "structured", [SUPPORTING, RUN, ...FACT_QUOTES]],
	[
		structuredMemRevisionsCollection,
		"structuredrev",
		[CITED, SUPPORTING, RUN, ...FACT_QUOTES],
	],
	[proceduresCollection, "procedures", [SUPPORTING, RUN]],
	[procedureRevisionsCollection, "procedurerev", [CITED, SUPPORTING, RUN]],
	[
		memoryQuarantineCollection,
		"quarantine",
		[CITED, ["structuredCandidate.type", "structuredCandidate.key"]],
	],
	[episodesCollection, "episodes", [CITED]],
	[entitiesCollection, "entities", [CITED]],
	[relationsCollection, "relations", [CITED]],
	[
		entityLinksCollection,
		"entitylinks",
		[CITED, ["scope", "scopeRef", "toEntityId"]],
	],
	[chunksCollection, "chunks", ["metadata.sourceEventIds"]],
	[memoryJobsCollection, "jobs", ["payload.eventId"]],
	[
		memoryEvidenceCollection,
		"evidence",
		[CITED, "provenance.sourceEventIds", ["scope", "scopeRef", "path"]],
	],
	[sessionChunksCollection, "sessionchunks", ["metadata.sourceEventIds"]],
	[recallTracesCollection, "recalltraces", ["topHitIds"]],
] as const

export async function ensureForgetStandardIndexes(
	db: Db,
	prefix: string,
): Promise<number> {
	let created = 0
	for (const [collection, name, lookups] of FORGET_INDEXES) {
		// An index would create the collection a disabled mirror never has.
		if (name === "evidence" && !isEvidenceMirrorEnabled()) continue
		for (const lookup of lookups) {
			const fields = typeof lookup === "string" ? [lookup] : lookup
			await collection(db, prefix).createIndex(
				Object.fromEntries(["agentId", ...fields].map((field) => [field, 1])),
				{ name: `idx_${name}_forget_${fields.at(-1)?.replace(".", "_")}` },
			)
			created++
		}
	}
	return created
}
