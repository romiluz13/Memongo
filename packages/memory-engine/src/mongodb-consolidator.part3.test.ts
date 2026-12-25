import type { Collection, Db, Document, UpdateResult } from "mongodb"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { quietModel } from "./test-helpers/quiet-model.js"
import type { FactMergeVerdict } from "./mongodb-consolidation-adjudication.js"

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function mockCollection(
	overrides: Partial<Record<string, unknown>> = {},
): Collection {
	return {
		findOne: vi.fn(async () => null),
		findOneAndUpdate: vi.fn(async () => ({ status: "running" })),
		find: vi.fn(() => ({
			sort: vi.fn(() => ({
				limit: vi.fn(() => ({
					toArray: vi.fn(async () => []),
				})),
			})),
		})),
		updateMany: vi.fn(async () => ({ modifiedCount: 0 }) as UpdateResult),
		updateOne: vi.fn(async () => ({ modifiedCount: 1 }) as UpdateResult),
		insertOne: vi.fn(async () => ({ insertedId: "test" })),
		aggregate: vi.fn(() => ({
			toArray: vi.fn(async () => []),
		})),
		...overrides,
	} as unknown as Collection
}

function mockDb(collectionMap: Record<string, Collection> = {}): Db {
	const gate: Document = { agentId: "", epoch: 0, state: "open", serial: 0 }
	const meta = mockCollection({
		findOneAndUpdate: vi.fn(
			async (
				_filter: unknown,
				update: { $setOnInsert: { agentId: string } },
			) => {
				gate.agentId = update.$setOnInsert.agentId
				return { ...gate }
			},
		),
		findOne: vi.fn(async () => ({ ...gate })),
		updateOne: vi.fn(async () => {
			gate.serial += 1
			return { matchedCount: 1, modifiedCount: 1 }
		}),
	})
	const session = {
		inTransaction: () => false,
		withTransaction: async (fn: () => Promise<unknown>) => fn(),
		endSession: async () => {},
	}
	return {
		client: { startSession: () => session },
		collection: vi.fn((name: string) =>
			name === "test_meta" ? meta : (collectionMap[name] ?? mockCollection()),
		),
	} as unknown as Db
}

// ---------------------------------------------------------------------------
// Module-level mocks for dependencies
// ---------------------------------------------------------------------------

// These tests mock the data layer: every source row is still there. The recheck
// itself is tested in mongodb-forget-late-writers.test.ts.
vi.mock("./mongodb-source-events.js", () => ({
	factsStillPresent: vi.fn(async () => true),
	readSourceEvents: vi.fn(
		async ({ eventIds }: { eventIds: string[] }) =>
			new Map(eventIds.map((id) => [id, {}])),
	),
}))

vi.mock("@memongo/lib", async (importOriginal) => ({
	...(await importOriginal<typeof import("@memongo/lib")>()),
	createSubsystemLogger: () => ({
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	}),
}))

vi.mock("./mongodb-novelty.js", () => ({
	scanNovelty: vi.fn(async () => ({
		events: [],
		scannedCount: 0,
		agentId: "test-agent",
	})),
}))

vi.mock("./mongodb-reasoning-chain.js", () => ({
	traceReasoningChain: vi.fn(async () => ({
		factId: "",
		collection: "events",
		nodes: [],
		chainComplete: true,
		maxDepthReached: false,
		agentId: "test-agent",
	})),
}))

vi.mock("./mongodb-structured-memory.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-structured-memory.js")>()),
	writeStructuredMemory: vi.fn(async () => ({
		upserted: true,
		id: "test-id",
	})),
	invalidateStructuredMemoryByHandle: vi.fn(
		async (params: { handle: { revision: number } }) => ({
			handle: {
				...params.handle,
				state: "invalidated",
				revision: params.handle.revision + 1,
			},
			snapshot: {},
		}),
	),
}))

const { resolveEnrichmentProviderMock } = vi.hoisted(() => ({
	resolveEnrichmentProviderMock: vi.fn<() => unknown>(),
}))

vi.mock("./mongodb-llm-enrichment.js", async () => {
	const actual = await vi.importActual<
		typeof import("./mongodb-llm-enrichment.js")
	>("./mongodb-llm-enrichment.js")
	return { ...actual, resolveEnrichmentProvider: resolveEnrichmentProviderMock }
})

const { adjudicateFactMergeMock } = vi.hoisted(() => ({
	adjudicateFactMergeMock: vi.fn(
		async (): Promise<FactMergeVerdict> => ({ verdict: "NO_MERGE" }),
	),
}))

vi.mock("./mongodb-consolidation-adjudication.js", async () => {
	const actual = await vi.importActual<
		typeof import("./mongodb-consolidation-adjudication.js")
	>("./mongodb-consolidation-adjudication.js")
	return {
		...actual,
		adjudicateFactMerge: adjudicateFactMergeMock,
	}
})

// ---------------------------------------------------------------------------
// Phase 3.7 — Quality filter: isDerivableFromContext
// ---------------------------------------------------------------------------

describe("isDerivableFromContext (quality filter 3.7)", async () => {
	const { isDerivableFromContext } = await import("./mongodb-consolidator.js")

	it("filters obvious tech-stack statements", () => {
		expect(isDerivableFromContext("uses TypeScript")).toBe(true)
		expect(isDerivableFromContext("runs on Node 20")).toBe(true)
		expect(isDerivableFromContext("built with React")).toBe(true)
		expect(isDerivableFromContext("written in Python")).toBe(true)
		expect(isDerivableFromContext("Use Bun")).toBe(true)
	})

	it("filters project-identity statements", () => {
		expect(isDerivableFromContext("this is a monorepo project")).toBe(true)
		expect(isDerivableFromContext("it is a TypeScript app")).toBe(true)
		expect(isDerivableFromContext("The codebase uses MongoDB")).toBe(true)
		expect(isDerivableFromContext("The repo has tests")).toBe(true)
	})

	it("filters version/runtime statements", () => {
		expect(isDerivableFromContext("Node 20")).toBe(true)
		expect(isDerivableFromContext("bun 1.2")).toBe(true)
		expect(isDerivableFromContext("python 3.12")).toBe(true)
	})

	it("passes through non-derivable memories", () => {
		expect(isDerivableFromContext("prefers tabs over spaces")).toBe(false)
		expect(isDerivableFromContext("deploys on Monday afternoon")).toBe(false)
		expect(
			isDerivableFromContext("risk-averse approach to production changes"),
		).toBe(false)
		expect(
			isDerivableFromContext("Phoenix release blocked by legal review"),
		).toBe(false)
	})

	it("passes through empty or long strings", () => {
		expect(isDerivableFromContext("")).toBe(false)
		expect(isDerivableFromContext("a".repeat(201))).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// P4.4.3 — LLM-adjudicated dedup between the NOOP gate and prune
// ---------------------------------------------------------------------------

describe("P4.4.3 LLM-adjudicated dedup", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	const stubProvider = {
		name: "stub",
		chatCompletion: vi.fn(quietModel.chatCompletion),
	}

	function makeDedupSetup(params: {
		dupScore: number
		keptSourceEventIds?: string[]
		mergedAwaySourceEventIds?: string[]
	}) {
		const consolidationRunsCol = mockCollection({
			findOne: vi.fn(async () => null),
		})
		// One event that matches no extraction pattern: phase 2 promotes
		// nothing, so any structured_mem writes observed come from the dedup
		// phase only.
		const eventsCol = mockCollection({
			find: vi.fn(() => ({
				sort: vi.fn(() => ({
					limit: vi.fn(() => ({
						toArray: vi.fn(async () => [
							{
								eventId: "e-plain",
								agentId: "agent-1",
								body: "just an ordinary chat line",
								timestamp: new Date(),
								role: "user",
							},
						]),
					})),
				})),
			})),
			updateMany: vi.fn(async () => ({ modifiedCount: 1 }) as UpdateResult),
		})
		const keptFact = {
			_id: "fact-kept",
			agentId: "agent-1",
			type: "fact",
			key: "city",
			value: "The user lives in Berlin",
			state: "active",
			revision: 1,
			scope: "agent",
			scopeRef: "agent:agent-1",
			updatedAt: new Date("2026-01-02T00:00:00Z"),
			sourceEventIds: params.keptSourceEventIds ?? ["k1"],
		}
		const dupFact = {
			_id: "fact-dup",
			agentId: "agent-1",
			type: "fact",
			key: "city-detail",
			value: "The user lives in Berlin, Germany",
			state: "active",
			revision: 1,
			scope: "agent",
			scopeRef: "agent:agent-1",
			updatedAt: new Date("2026-01-01T00:00:00Z"),
			sourceEventIds: params.mergedAwaySourceEventIds ?? ["d1"],
			score: params.dupScore,
		}
		const updateOneMock = vi.fn(
			async (_filter: Document, _update: Document) =>
				({ modifiedCount: 1 }) as UpdateResult,
		)
		const structuredCol = mockCollection({
			findOne: vi.fn(async (filter: Document) =>
				filter._id === keptFact._id
					? keptFact
					: filter._id === dupFact._id
						? dupFact
						: null,
			),
			find: vi.fn(() => ({
				sort: vi.fn(() => ({
					limit: vi.fn(() => ({
						toArray: vi.fn(async () => [keptFact]),
					})),
				})),
			})),
			aggregate: vi.fn(() => ({
				toArray: vi.fn(async () => [dupFact]),
			})),
			updateOne: updateOneMock,
		})
		const db = mockDb({
			test_consolidation_runs: consolidationRunsCol,
			test_events: eventsCol,
			test_structured_mem: structuredCol,
		})
		return { db, updateOneMock, keptFact, dupFact }
	}

	it.each([
		{ score: 0.74, expectedCalls: 0 },
		{ score: 0.75, expectedCalls: 1 },
		{ score: 0.92, expectedCalls: 1 },
		{ score: 0.93, expectedCalls: 0 },
	])(
		"adjudicates only inside the band [0.75, 0.92] (score=$score → $expectedCalls calls)",
		async ({ score, expectedCalls }) => {
			const { consolidateMemory } = await import("./mongodb-consolidator.js")
			const { db } = makeDedupSetup({ dupScore: score })
			resolveEnrichmentProviderMock.mockReturnValueOnce(stubProvider)

			await consolidateMemory({
				db,
				prefix: "test_",
				agentId: "agent-1",
				options: { minCombinedScore: 0, llmDedup: true },
			})

			expect(adjudicateFactMergeMock).toHaveBeenCalledTimes(expectedCalls)
		},
	)

	it("MERGE of two inferences keeps what both were inferred from", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const { db, keptFact, dupFact } = makeDedupSetup({ dupScore: 0.88 })
		const inferred = (derivedFrom: string[]) => ({
			provenance: { origin: "llm-inference", derivedFrom },
		})
		Object.assign(keptFact, inferred(["Has a Berlin address", "Speaks German"]))
		Object.assign(dupFact, inferred(["Speaks German", "Pays German tax"]))
		resolveEnrichmentProviderMock.mockReturnValueOnce(stubProvider)
		adjudicateFactMergeMock.mockResolvedValueOnce({
			verdict: "MERGE",
			mergedValue: "The user lives in Berlin, Germany",
		})

		await consolidateMemory({
			db,
			prefix: "test_",
			agentId: "agent-1",
			options: { minCombinedScore: 0, llmDedup: true },
		})

		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		expect(
			vi.mocked(writeStructuredMemory).mock.lastCall?.[0].entry,
		).toMatchObject({
			provenance: {
				origin: "llm-inference",
				derivedFrom: [
					"Has a Berlin address",
					"Speaks German",
					"Pays German tax",
				],
			},
		})
	})

	it("MERGE verdict writes union text and folds sourceEventIds (cap respected); loser invalidated", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const keptIds = Array.from({ length: 150 }, (_, i) => `k${i + 1}`)
		const dupIds = Array.from({ length: 100 }, (_, i) => `d${i + 1}`)
		const { db, updateOneMock, keptFact, dupFact } = makeDedupSetup({
			dupScore: 0.88,
			keptSourceEventIds: keptIds,
			mergedAwaySourceEventIds: dupIds,
		})
		resolveEnrichmentProviderMock.mockReturnValueOnce(stubProvider)
		adjudicateFactMergeMock.mockResolvedValueOnce({
			verdict: "MERGE",
			mergedValue: "The user lives in Berlin, Germany",
		})

		const result = await consolidateMemory({
			db,
			prefix: "test_",
			agentId: "agent-1",
			options: { minCombinedScore: 0, llmDedup: true },
		})

		expect(result.factsMerged).toBe(1)

		const { writeStructuredMemory, invalidateStructuredMemoryByHandle } =
			await import("./mongodb-structured-memory.js")
		expect(writeStructuredMemory).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedId: keptFact._id,
				expectedRevision: 1,
				entry: expect.objectContaining({
					value: "The user lives in Berlin, Germany",
					sourceEventIds: [...keptIds, ...dupIds].slice(-200),
					state: "active",
				}),
				session: db.client.startSession(),
				transactionalSideEffects: "inline",
			}),
		)
		expect(invalidateStructuredMemoryByHandle).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedId: dupFact._id,
				handle: expect.objectContaining({ revision: 1, state: "active" }),
				invalidatedBy: { reason: "llm-dedup-merge", runId: result.runId },
				session: db.client.startSession(),
				transactionalSideEffects: "inline",
			}),
		)
		expect(updateOneMock).not.toHaveBeenCalled()
	})

	it("NO-MERGE verdict leaves both facts untouched", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const { db, updateOneMock } = makeDedupSetup({ dupScore: 0.88 })
		resolveEnrichmentProviderMock.mockReturnValueOnce(stubProvider)
		adjudicateFactMergeMock.mockResolvedValueOnce({ verdict: "NO_MERGE" })

		const result = await consolidateMemory({
			db,
			prefix: "test_",
			agentId: "agent-1",
			options: { minCombinedScore: 0, llmDedup: true },
		})

		expect(result.factsMerged ?? 0).toBe(0)
		expect(updateOneMock).not.toHaveBeenCalled()
	})

	it("an adjudication failure fails the run and merges nothing, never NO_MERGE", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const { db, updateOneMock } = makeDedupSetup({ dupScore: 0.88 })
		resolveEnrichmentProviderMock.mockReturnValueOnce(stubProvider)
		const failure = new Error("llm down")
		adjudicateFactMergeMock.mockRejectedValueOnce(failure)

		await expect(
			consolidateMemory({
				db,
				prefix: "test_",
				agentId: "agent-1",
				options: { minCombinedScore: 0, llmDedup: true },
			}),
		).rejects.toBe(failure)
		expect(updateOneMock).not.toHaveBeenCalled()
	})

	it("flag off (default) makes no adjudication calls at all", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const { db } = makeDedupSetup({ dupScore: 0.88 })
		resolveEnrichmentProviderMock.mockReturnValueOnce(stubProvider)

		await consolidateMemory({
			db,
			prefix: "test_",
			agentId: "agent-1",
			options: { minCombinedScore: 0 },
		})

		expect(adjudicateFactMergeMock).not.toHaveBeenCalled()
	})
})

resolveEnrichmentProviderMock.mockImplementation(() => quietModel)

describe("consolidateMemory TTL expiry guards (B1)", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	const unexpiredClause = {
		$or: [
			{ expiresAt: { $exists: false } },
			{ expiresAt: { $gt: expect.any(Date) } },
		],
	}

	function makeTtlRunDb(structuredCol: Collection): Db {
		const consolidationRunsCol = mockCollection({
			findOne: vi.fn(async () => null),
		})
		const eventsCol = mockCollection({
			find: vi.fn(() => ({
				sort: vi.fn(() => ({
					limit: vi.fn(() => ({
						toArray: vi.fn(async () => [
							{
								eventId: "e-ttl",
								agentId: "agent-1",
								body: "I prefer TypeScript over JavaScript",
								timestamp: new Date("2026-01-02T00:00:00Z"),
								role: "user",
							},
						]),
					})),
				})),
			})),
			updateMany: vi.fn(async () => ({ modifiedCount: 1 }) as UpdateResult),
		})
		return mockDb({
			test_consolidation_runs: consolidationRunsCol,
			test_events: eventsCol,
			test_structured_mem: structuredCol,
		})
	}

	it("prune phase fact sweep excludes expired structured docs", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const findMock = vi.fn((_filter: Document) => ({
			sort: vi.fn(() => ({
				limit: vi.fn(() => ({
					toArray: vi.fn(async () => []),
				})),
			})),
		}))
		const structuredCol = mockCollection({ find: findMock })
		const db = makeTtlRunDb(structuredCol)

		await consolidateMemory({
			db,
			prefix: "test_",
			agentId: "agent-1",
			options: { minCombinedScore: 0 },
		})

		const pruneCall = findMock.mock.calls.find(
			(call) =>
				(call[0] as Document | undefined)?.state !== undefined &&
				(call[0] as Document).type === undefined,
		)
		expect(pruneCall).toBeDefined()
		expect(pruneCall?.[0]).toMatchObject(unexpiredClause)
	})

	it("reasoning and llm-dedup phases exclude expired structured docs", async () => {
		const { consolidateMemory } = await import("./mongodb-consolidator.js")
		const fact = {
			_id: "fact-1",
			agentId: "agent-1",
			type: "fact",
			key: "city",
			value: "The user lives in Berlin",
			state: "active",
			scope: "agent",
			scopeRef: "agent:agent-1",
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		}
		const findMock = vi.fn((_filter: Document) => ({
			sort: vi.fn(() => ({
				limit: vi.fn(() => ({
					toArray: vi.fn(async () => [fact]),
				})),
			})),
		}))
		const aggregateMock = vi.fn((_pipeline: Document[]) => ({
			toArray: vi.fn(async () => []),
		}))
		const structuredCol = mockCollection({
			find: findMock,
			aggregate: aggregateMock,
			findOne: vi.fn(async () => null),
		})
		const db = makeTtlRunDb(structuredCol)
		resolveEnrichmentProviderMock.mockReturnValueOnce({
			name: "stub",
			chatCompletion: vi.fn(quietModel.chatCompletion),
		})

		await consolidateMemory({
			db,
			prefix: "test_",
			agentId: "agent-1",
			options: { minCombinedScore: 0, llmDedup: true },
		})

		// Reasoning fact sweep, llm-dedup candidate sweep, and prune sweep —
		// every find against structured_mem must hide expired docs.
		expect(findMock.mock.calls.length).toBeGreaterThanOrEqual(3)
		for (const call of findMock.mock.calls) {
			expect(call[0]).toMatchObject(unexpiredClause)
		}
		// Every structured_mem aggregate pipeline (llm-dedup similars, prune
		// duplicates) must carry the clause in a
		// $match stage.
		expect(aggregateMock.mock.calls.length).toBeGreaterThanOrEqual(2)
		for (const call of aggregateMock.mock.calls) {
			const pipeline = call[0] as Document[]
			const matchStages = pipeline.filter((stage) => stage.$match)
			expect(matchStages).toEqual(
				expect.arrayContaining([
					{ $match: expect.objectContaining(unexpiredClause) },
				]),
			)
		}
	})
})
