import type { Collection, Db } from "mongodb"
import { describe, expect, it, vi } from "vitest"
import {
	writeStructuredMemory,
	type StructuredMemoryEntry,
} from "./mongodb-structured-memory.js"

const JAN = new Date("2026-01-01T00:00:00.000Z")
const JUN = new Date("2026-06-01T00:00:00.000Z")

function collection(existing: Record<string, unknown> | null = null) {
	return {
		findOne: vi.fn(async () => existing),
		insertOne: vi.fn(async (_doc: Record<string, unknown>) => ({})),
		updateOne: vi.fn(async (..._args: unknown[]) => ({ matchedCount: 1 })),
		updateMany: vi.fn(async (..._args: unknown[]) => ({})),
		replaceOne: vi.fn(async (..._args: unknown[]) => ({})),
		deleteMany: vi.fn(async () => ({})),
	}
}

async function write(
	stored: Record<string, unknown>,
	entry: Partial<StructuredMemoryEntry>,
) {
	const document: Record<string, unknown> = {
		_id: "row",
		agentId: "main",
		scope: "agent",
		scopeRef: "agent:main",
		type: "fact",
		key: "city",
		value: "Rome",
		revision: 1,
		state: "active",
		createdAt: JUN,
		updatedAt: JUN,
		...stored,
	}
	if ("revision" in stored && stored.revision === undefined) {
		delete document.revision
	}
	const current = collection(document)
	const revisions = collection()
	const byName: Record<string, unknown> = {
		test_structured_mem: current,
		test_structured_mem_revisions: revisions,
	}
	await writeStructuredMemory({
		db: {
			collection: (name: string) =>
				(byName[name] ?? collection()) as unknown as Collection,
		} as unknown as Db,
		prefix: "test_",
		entry: {
			agentId: "main",
			type: "fact",
			key: "city",
			value: "Paris",
			...entry,
		},
		embeddingMode: "automated",
	})
	return { current, revisions }
}

describe("structured fact valid time", () => {
	it("closes an in-order old value where the new one begins", async () => {
		const { revisions } = await write({ validFrom: JAN }, { validFrom: JUN })

		expect(revisions.insertOne.mock.calls[0][0]).toMatchObject({
			value: "Rome",
			validFrom: JAN,
			validTo: JUN,
		})
	})

	it("files a late older value without replacing the current one", async () => {
		const { current, revisions } = await write(
			{ validFrom: JUN, provenance: { validTimeSource: "stated" } },
			{ validFrom: JAN },
		)

		expect(current.updateOne.mock.calls[0][1]).toEqual({
			$set: { revision: 2 },
		})
		expect(revisions.replaceOne.mock.calls[0][1]).toMatchObject({
			value: "Paris",
			validFrom: JAN,
			validTo: JUN,
			revision: 1,
		})
	})

	it("lets the last write win at an equal start", async () => {
		const { current, revisions } = await write(
			{ validFrom: JAN },
			{ validFrom: JAN },
		)

		expect(current.updateOne.mock.calls[0][1]).toMatchObject({
			$set: { value: "Paris" },
		})
		expect(revisions.insertOne.mock.calls[0][0]).toMatchObject({
			validFrom: JAN,
			validTo: JAN,
		})
	})

	it("files an older event value behind a current value without validFrom", async () => {
		const { revisions } = await write(
			{},
			{ validFrom: JAN, provenance: { validTimeSource: "event" } },
		)

		expect(revisions.insertOne).not.toHaveBeenCalled()
		expect(revisions.replaceOne.mock.calls[0][1]).toMatchObject({
			validFrom: JAN,
			validTo: JUN,
		})
	})

	it("lets a direct dated write replace a value nobody dated", async () => {
		const { current, revisions } = await write(
			{ validFrom: JUN },
			{ validFrom: JAN },
		)

		expect(current.updateOne.mock.calls[0][1]).toMatchObject({
			$set: {
				value: "Paris",
				provenance: { validTimeSource: "stated" },
			},
		})
		expect(revisions.insertOne.mock.calls[0][0]).toMatchObject({
			validFrom: JUN,
			validTo: JUN,
		})
	})

	it("swaps a document that has no revision field", async () => {
		const { current } = await write(
			{ validFrom: JAN, revision: undefined },
			{ validFrom: JUN },
		)

		expect(current.updateOne.mock.calls[0][0]).toMatchObject({
			revision: { $exists: false },
		})
	})
})
