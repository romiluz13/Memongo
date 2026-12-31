import type { Document } from "mongodb"
import { expect, it } from "vitest"
import { hashText } from "../internal.js"
import { ingestToKB, type KBDocument } from "../mongodb-kb.js"
import { captureAdmissionToken } from "../mongodb-write-fence.js"
import { createStatefulMongoFake } from "./stateful-mongo-fake.js"
import { storeDocumentRows } from "./stored-document.js"

const PREFIX = "test_"
const AGENT = "agent-1"
const CHUNKING = { tokens: 6, overlap: 0 }
const content = "first line of text\nsecond line of text\nthird line of text"
const document: KBDocument = {
	title: "guide.md",
	content,
	source: { type: "file", path: "/docs/guide.md", importedBy: "agent" },
	tags: ["handbook"],
	category: "policy",
	hash: hashText(content),
}

// Ids and times differ from one write to the next.
const comparable = (row: Document) =>
	JSON.parse(
		JSON.stringify(row, (key, value) => {
			if (key === "_id" || key === "docId") return "id"
			if (key === "updatedAt" || key === "importedAt") return typeof value
			return value
		}),
	)

it("writes the rows that a finished import writes", async () => {
	const imported = createStatefulMongoFake({ prefix: PREFIX })
	const result = await ingestToKB({
		db: imported.db,
		prefix: PREFIX,
		scope: { agentId: AGENT },
		documents: [document],
		embeddingMode: "automated",
		chunking: CHUNKING,
		admission: await captureAdmissionToken({
			db: imported.db,
			prefix: PREFIX,
			agentId: AGENT,
		}),
	})
	expect(result).toMatchObject({ errors: [], documentsProcessed: 1 })

	const written = createStatefulMongoFake({ prefix: PREFIX })
	await storeDocumentRows({
		db: written.db,
		prefix: PREFIX,
		agentId: AGENT,
		scope: "agent",
		scopeRef: `agent:${AGENT}`,
		document,
		chunking: CHUNKING,
	})

	for (const name of ["knowledge_base", "kb_chunks"]) {
		expect(written.all(name).map(comparable)).toStrictEqual(
			imported.all(name).map(comparable),
		)
	}
	expect(written.all("kb_chunks")).toHaveLength(3)
	const [parent] = written.all("knowledge_base")
	expect(new Set(written.all("kb_chunks").map((row) => row.docId))).toEqual(
		new Set([parent._id]),
	)
})
