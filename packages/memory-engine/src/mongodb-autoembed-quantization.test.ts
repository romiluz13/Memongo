import type { Db, Document } from "mongodb"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ensureSearchIndexes } from "./mongodb-schema-search-indexes.js"
import { autoEmbedVectorField } from "./mongodb-schema-search-definitions.js"

afterEach(() => vi.unstubAllEnvs())

function storage(rejectName?: string, existing = false) {
	const rejection = new Error("server rejected autoEmbed quantization")
	const attempts: Array<{ name: string; definition: Document }> = []
	let updates = 0
	const db = {
		admin: () => ({ command: async () => ({ versionArray: [9, 0, 4] }) }),
		collection: (collectionName: string) => ({
			collectionName,
			aggregate: () => ({
				toArray: async () =>
					existing &&
					rejectName !== undefined &&
					rejectName.startsWith(collectionName)
						? [
								{
									name: rejectName,
									type: "vectorSearch",
									latestDefinition: { fields: [autoEmbedVectorField("text")] },
								},
							]
						: [],
			}),
			updateSearchIndex: async () => {
				updates++
				throw rejection
			},
			createSearchIndex: async (index: {
				name: string
				definition: Document
			}) => {
				attempts.push(index)
				if (existing && index.name === rejectName)
					throw new Error("already exists")
				if (
					index.name === rejectName &&
					index.definition.fields.some((field: Document) => field.quantization)
				)
					throw rejection
				return index.name
			},
		}),
	} as unknown as Db
	return { db, rejection, attempts, updates: () => updates }
}

// M2: a rejected autoEmbed definition is a typed boot failure
// (autoembed-unavailable) naming the index, never retried without the option.
describe("explicit autoEmbed quantization at the real index ensure seam", () => {
	it.each(["scalar", "binary"] as const)(
		"propagates %s rejection without an omitted-option retry",
		async (mode) => {
			vi.stubEnv("MEMONGO_BENCHMARK_SEARCH_INDEX_PROFILE", "")
			const f = storage("test_chunks_vector")
			await expect(
				ensureSearchIndexes(f.db, "test_", "atlas-managed", "automated", mode),
			).rejects.toMatchObject({
				name: "MemongoBootError",
				code: "autoembed-unavailable",
			})
			const rejected = f.attempts.filter(
				(index) => index.name === "test_chunks_vector",
			)
			expect(rejected).toHaveLength(1)
			expect(rejected[0].definition.fields[0].quantization).toBe(mode)
		},
	)
	it("does not turn a rejected explicit update into already-exists success", async () => {
		vi.stubEnv("MEMONGO_BENCHMARK_SEARCH_INDEX_PROFILE", "")
		const f = storage("test_chunks_vector", true)
		await expect(
			ensureSearchIndexes(
				f.db,
				"test_",
				"atlas-managed",
				"automated",
				"scalar",
			),
		).rejects.toMatchObject({
			name: "MemongoBootError",
			code: "autoembed-unavailable",
		})
		expect(f.updates()).toBe(1)
		expect(f.attempts.map((index) => index.name)).not.toContain(
			"test_chunks_vector",
		)
	})
	it.each(["chunks", "kb_chunks", "structured_mem", "procedures", "events"])(
		"propagates rejection from the %s lane",
		async (lane) => {
			vi.stubEnv("MEMONGO_BENCHMARK_SEARCH_INDEX_PROFILE", "")
			vi.stubEnv("MEMONGO_SKIP_OPTIONAL_SEARCH_INDEXES", "0")
			const f = storage(`test_${lane}_vector`)
			await expect(
				ensureSearchIndexes(
					f.db,
					"test_",
					"atlas-managed",
					"automated",
					"scalar",
				),
			).rejects.toMatchObject({
				name: "MemongoBootError",
				code: "autoembed-unavailable",
			})
			const rejected = f.attempts.filter(
				(index) => index.name === `test_${lane}_vector`,
			)
			expect(rejected).toHaveLength(1)
			expect(rejected[0].definition.fields[0].quantization).toBe("scalar")
		},
	)
	it.each([undefined, "none", "scalar", "binary"] as const)(
		"preserves accepted %s definition",
		async (mode) => {
			vi.stubEnv("MEMONGO_BENCHMARK_SEARCH_INDEX_PROFILE", "")
			const f = storage()
			await expect(
				ensureSearchIndexes(f.db, "test_", "atlas-managed", "automated", mode),
			).resolves.toEqual({ text: true, vector: true })
			const field = f.attempts.find(
				(index) => index.name === "test_chunks_vector",
			)!.definition.fields[0]
			if (!mode || mode === "none")
				expect(field).not.toHaveProperty("quantization")
			else expect(field.quantization).toBe(mode)
		},
	)
})
