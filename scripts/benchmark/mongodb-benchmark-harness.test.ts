import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	IMPORT_WRITE_BATCH_SIZE,
	ingestBenchmarkConversations,
	ingestBenchmarkDataset,
	importConversationDataset,
	loadBenchmarkDataset,
	type ConversationReplayBatchTurn,
	type ConversationReplayTurn,
} from "./mongodb-benchmark-harness.js"

describe("benchmark explicit timestamp preflight", () => {
	it.each([null, "", "2024-02-30T00:00:00Z", "2024-01-02T10:00:00"])(
		"rejects an invalid explicit value before any write (%s)",
		async (timestamp) => {
			const dir = await mkdtemp(path.join(os.tmpdir(), "benchmark-date-"))
			const datasetPath = path.join(dir, "dataset.json")
			const writeTurn = vi.fn(async () => {})
			try {
				await writeFile(
					datasetPath,
					JSON.stringify([
						{
							turns: [
								{ role: "user", body: "valid first", timestamp: "2024-01-01" },
								{ role: "user", body: "invalid second", timestamp },
							],
						},
					]),
				)
				await expect(
					ingestBenchmarkDataset({ datasetPath, writeTurn }),
				).rejects.toThrow("timestamp")
				expect(writeTurn).not.toHaveBeenCalled()
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		},
	)
	it("preflights direct replay before writing the first valid conversation", async () => {
		const writeTurns = vi.fn(async () => [{ ok: true as const }])
		await expect(
			ingestBenchmarkConversations({
				datasetPath: "synthetic.json",
				conversations: [
					{ turns: [{ role: "user", body: "first", timestamp: "2024-01-01" }] },
					{ turns: [{ role: "user", body: "second", timestamp: "bad" }] },
				],
				writeTurns,
			}),
		).rejects.toThrow("timestamp")
		expect(writeTurns).not.toHaveBeenCalled()
	})
})

describe("benchmark harness", () => {
	it("loads a benchmark conversation dataset from JSON", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "dataset.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					name: "LongMemEval sample",
					conversations: [
						{
							conversationId: "conv-1",
							scope: "workspace",
							turns: [
								{
									role: "user",
									body: "Please remember that Phoenix ships on Friday.",
								},
								{
									role: "assistant",
									body: "Got it, Phoenix ships on Friday.",
								},
							],
						},
					],
				}),
			)

			const dataset = await loadBenchmarkDataset(datasetPath)

			expect(dataset.name).toBe("LongMemEval sample")
			expect(dataset.conversations).toHaveLength(1)
			expect(dataset.conversations[0]?.turns).toHaveLength(2)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("imports conversation datasets through the canonical write callback without benchmark metadata", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-import-"))
		const datasetPath = path.join(dir, "history.json")
		const writeTurn = vi.fn(async (_turn: ConversationReplayTurn) => undefined)
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversations: [
						{
							conversationId: "conv-7",
							sessionId: "sess-7",
							turns: [
								{
									role: "user",
									body: "We agreed to deploy Atlas Local benchmarks nightly.",
									timestamp: "2026-04-11T07:00:00.000Z",
								},
							],
						},
					],
				}),
			)

			const result = await importConversationDataset({
				datasetPath,
				scope: "agent",
				writeTurn,
			})

			expect(result.datasetKind).toBe("generic")
			expect(result.conversationsImported).toBe(1)
			expect(result.turnsImported).toBe(1)
			expect(writeTurn).toHaveBeenCalledOnce()
			expect(writeTurn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: "sess-7",
					scope: "agent",
					timestamp: new Date("2026-04-11T07:00:00.000Z"),
					metadata: expect.objectContaining({
						importConversationId: "conv-7",
						importDataset: "history.json",
						importDatasetKind: "generic",
					}),
				}),
			)
			expect(
				(writeTurn.mock.calls[0]?.[0] as { metadata?: Record<string, unknown> })
					.metadata,
			).not.toHaveProperty("benchmarkDataset")
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("normalizes LongMemEval sessions and evaluation cases", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "longmemeval.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify([
					{
						question_id: "q1",
						question_type: "single-session",
						question: "When is the Phoenix launch?",
						answer: "Friday",
						question_date: "2026-04-01",
						haystack_session_ids: ["s1"],
						haystack_dates: ["2026-03-31T12:00:00.000Z"],
						haystack_sessions: [
							[
								{
									role: "user",
									content: "Reminder: Phoenix launches on Friday.",
									has_answer: true,
								},
							],
						],
						answer_session_ids: ["s1"],
					},
				]),
			)

			const dataset = await loadBenchmarkDataset(datasetPath)

			expect(dataset.datasetKind).toBe("longmemeval")
			const imported = await importConversationDataset({
				datasetPath,
				writeTurn: async () => {},
			})
			expect(imported.datasetKind).toBe("longmemeval")
			expect(dataset.scenarios).toHaveLength(1)
			expect(dataset.scenarios?.[0]?.conversations[0]?.sessionId).toBe("q1::s1")
			expect(dataset.scenarios?.[0]?.evaluations[0]).toEqual(
				expect.objectContaining({
					caseId: "q1",
					expectedSessionIds: ["q1::s1"],
					expectedTurnIds: ["q1::s1::turn_1"],
					questionType: "single-session",
					abstention: false,
					officialRetrieval: {
						evaluator: "longmemeval-main-run",
						eligible: true,
						expectedSessionIds: ["q1::s1"],
						expectedTurnIds: ["q1::s1::turn_1"],
					},
				}),
			)
			expect(
				dataset.scenarios?.[0]?.conversations[0]?.turns[0]?.metadata,
			).toEqual(
				expect.objectContaining({
					benchmarkTurnId: "q1::s1::turn_1",
					benchmarkHasAnswer: true,
				}),
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("separates LongMemEval main-run eligibility from assistant evidence", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "longmemeval-assistant.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify([
					{
						question_id: "q-assistant",
						question_type: "single-session-assistant",
						question: "What did the assistant recommend?",
						answer: "Use the blue deployment.",
						haystack_session_ids: ["answer_s1"],
						haystack_sessions: [
							[
								{ role: "user", content: "Which deployment?" },
								{
									role: "assistant",
									content: "Use the blue deployment.",
									has_answer: true,
								},
							],
						],
						answer_session_ids: ["answer_s1"],
					},
				]),
			)

			const dataset = await loadBenchmarkDataset(datasetPath)
			const evaluation = dataset.scenarios?.[0]?.evaluations[0]

			expect(evaluation?.expectedSessionIds).toEqual(["q-assistant::answer_s1"])
			expect(evaluation?.expectedTurnIds).toEqual([
				"q-assistant::answer_s1::turn_2",
			])
			expect(evaluation?.officialRetrieval).toEqual({
				evaluator: "longmemeval-main-run",
				eligible: false,
				expectedSessionIds: [],
				expectedTurnIds: [],
				ineligibleReason: "no-user-answer-target",
			})
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("normalizes LoCoMo conversations and evidence-backed evaluations", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "locomo.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify([
					{
						sample_id: "sample-1",
						conversation: {
							speaker_a: "Alice",
							speaker_b: "Bob",
							session_1_date_time: "2026-04-01T10:00:00.000Z",
							session_1: [
								{
									speaker: "Alice",
									dia_id: "D1:1",
									text: "Let’s meet next Tuesday.",
								},
								{
									speaker: "Bob",
									dia_id: "D1:2",
									text: "Tuesday works for me.",
								},
							],
						},
						qa: [
							{
								question: "When are they meeting?",
								answer: "Next Tuesday",
								category: 2,
								evidence: ["D1:1"],
							},
						],
					},
				]),
			)

			const dataset = await loadBenchmarkDataset(datasetPath)

			expect(dataset.datasetKind).toBe("locomo")
			const imported = await importConversationDataset({
				datasetPath,
				writeTurn: async () => {},
			})
			expect(imported.datasetKind).toBe("locomo")
			expect(dataset.scenarios).toHaveLength(1)
			expect(dataset.scenarios?.[0]?.conversations[0]?.turns).toHaveLength(2)
			expect(dataset.scenarios?.[0]?.evaluations[0]).toEqual(
				expect.objectContaining({
					caseId: "sample-1::qa_1",
					expectedSessionIds: ["sample-1::session_1"],
					expectedDialogIds: ["D1:1"],
					questionType: "category-2",
					abstention: false,
				}),
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("replays benchmark turns through the canonical write callback", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "dataset.jsonl")
		const writeTurn = vi.fn(async (_turn: ConversationReplayTurn) => undefined)
		try {
			await writeFile(
				datasetPath,
				`${JSON.stringify({
					conversationId: "conv-1",
					turns: [
						{
							role: "user",
							body: "I decided to deploy on Friday.",
							timestamp: "2026-04-09T09:00:00.000Z",
						},
						{
							role: "assistant",
							body: "Friday deployment noted.",
						},
					],
				})}\n`,
			)

			const result = await ingestBenchmarkDataset({
				datasetPath,
				scope: "agent",
				writeTurn,
			})

			expect(result.conversationsIngested).toBe(1)
			expect(result.turnsIngested).toBe(2)
			expect(result.failedLines).toBe(0)
			expect(result.failedTurns).toBe(0)
			expect(writeTurn).toHaveBeenCalledTimes(2)
			expect(writeTurn).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({
					role: "user",
					body: "I decided to deploy on Friday.",
					sessionId: "conv-1",
					scope: "agent",
					timestamp: new Date("2026-04-09T09:00:00.000Z"),
					metadata: expect.objectContaining({
						benchmarkConversationId: "conv-1",
						benchmarkDataset: "dataset.jsonl",
					}),
				}),
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("skips malformed JSONL lines and tracks failedLines", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "dataset.jsonl")
		try {
			await writeFile(
				datasetPath,
				[
					JSON.stringify({
						conversationId: "conv-1",
						turns: [{ role: "user", body: "First line is fine." }],
					}),
					"{ not valid json",
				].join("\n"),
			)

			const dataset = await loadBenchmarkDataset(datasetPath)
			expect(dataset.conversations).toHaveLength(1)
			expect(dataset.failedLines).toBe(1)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("continues after failed writes and tracks failedTurns", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-bench-"))
		const datasetPath = path.join(dir, "dataset.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversations: [
						{
							conversationId: "conv-7",
							turns: [{ role: "user", body: "Broken write" }],
						},
					],
				}),
			)

			const result = await ingestBenchmarkDataset({
				datasetPath,
				writeTurn: async () => {
					throw new Error("write failed")
				},
			})
			expect(result.conversationsIngested).toBe(1)
			expect(result.turnsIngested).toBe(0)
			expect(result.failedTurns).toBe(1)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("rejects benchmark datasets outside allowed roots", async () => {
		const allowedDir = await mkdtemp(
			path.join(os.tmpdir(), "memongo-bench-allow-"),
		)
		const outsideDir = await mkdtemp(
			path.join(os.tmpdir(), "memongo-bench-outside-"),
		)
		const datasetPath = path.join(outsideDir, "dataset.jsonl")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversationId: "conv-1",
					turns: [{ role: "user", body: "outside root" }],
				}),
			)

			await expect(
				loadBenchmarkDataset(datasetPath, {
					allowedRoots: [allowedDir],
				}),
			).rejects.toThrow(
				"datasetPath must resolve inside the workspace or configured benchmark dataset directory",
			)
		} finally {
			await rm(allowedDir, { recursive: true, force: true })
			await rm(outsideDir, { recursive: true, force: true })
		}
	})
})

describe("conversation import batch routing (B6)", () => {
	it("routes imports through bounded batches in dataset order", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-import-batch-"))
		const datasetPath = path.join(dir, "history.json")
		const totalTurns = IMPORT_WRITE_BATCH_SIZE + 2
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversations: [
						{
							conversationId: "conv-batch",
							turns: Array.from({ length: totalTurns }, (_, index) => ({
								role: "user",
								body: `batch turn ${index}`,
							})),
						},
					],
				}),
			)
			const writeTurns = vi.fn(async (turns: ConversationReplayBatchTurn[]) =>
				turns.map(() => ({ ok: true as const })),
			)

			const result = await importConversationDataset({
				datasetPath,
				scope: "agent",
				writeTurns,
			})

			expect(result.turnsImported).toBe(totalTurns)
			expect(result.failedTurns).toBe(0)
			expect(writeTurns).toHaveBeenCalledTimes(2)
			expect(writeTurns.mock.calls[0]?.[0]).toHaveLength(
				IMPORT_WRITE_BATCH_SIZE,
			)
			expect(writeTurns.mock.calls[1]?.[0]).toHaveLength(2)
			const orderedBodies = writeTurns.mock.calls.flatMap(([turns]) =>
				turns.map((turn) => turn.body),
			)
			expect(orderedBodies).toEqual(
				Array.from({ length: totalTurns }, (_, index) => `batch turn ${index}`),
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("stamps a deterministic idempotency identity on every batched item", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-import-keys-"))
		const datasetPath = path.join(dir, "history.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversations: [
						{
							conversationId: "conv-keys",
							turns: [
								{ role: "user", body: "first keyed turn" },
								{ role: "assistant", body: "second keyed turn" },
								{ role: "user", body: "third keyed turn" },
							],
						},
					],
				}),
			)
			const runKeys: string[][] = []
			for (let run = 0; run < 2; run++) {
				const writeTurns = vi.fn(async (turns: ConversationReplayBatchTurn[]) =>
					turns.map(() => ({ ok: true as const })),
				)

				const result = await importConversationDataset({
					datasetPath,
					writeTurns,
				})

				expect(result.turnsImported).toBe(3)
				const keys = writeTurns.mock.calls.flatMap(([turns]) =>
					turns.map((turn) => turn.idempotencyKey),
				)
				expect(keys).toHaveLength(3)
				for (const key of keys) {
					expect(typeof key).toBe("string")
					expect(key.length).toBeGreaterThan(0)
				}
				runKeys.push(keys)
			}
			// Re-running the same import yields the same per-item identity, so
			// the batch write API replays instead of duplicating.
			expect(runKeys[0]).toEqual(runKeys[1])
			expect(new Set(runKeys[0]).size).toBe(3)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("counts failed batch items while keeping successful siblings", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-import-partial-"))
		const datasetPath = path.join(dir, "history.json")
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversations: [
						{
							conversationId: "conv-partial",
							turns: [
								{ role: "user", body: "succeeds" },
								{ role: "assistant", body: "fails" },
								{ role: "user", body: "also succeeds" },
							],
						},
					],
				}),
			)
			const writeTurns = vi.fn(async (turns: ConversationReplayBatchTurn[]) =>
				turns.map((_, index) =>
					index === 1
						? {
								ok: false as const,
								code: "WRITE_ERROR",
								message: "boom",
							}
						: { ok: true as const },
				),
			)

			const result = await importConversationDataset({
				datasetPath,
				writeTurns,
			})

			expect(result.conversationsImported).toBe(1)
			expect(result.turnsImported).toBe(2)
			expect(result.failedTurns).toBe(1)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("counts every item of a throwing batch as failed and continues with the next batch", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "memongo-import-throw-"))
		const datasetPath = path.join(dir, "history.json")
		const totalTurns = IMPORT_WRITE_BATCH_SIZE + 1
		try {
			await writeFile(
				datasetPath,
				JSON.stringify({
					conversations: [
						{
							conversationId: "conv-throw",
							turns: Array.from({ length: totalTurns }, (_, index) => ({
								role: "user",
								body: `throw turn ${index}`,
							})),
						},
					],
				}),
			)
			let call = 0
			const writeTurns = vi.fn(async (turns: ConversationReplayBatchTurn[]) => {
				call += 1
				if (call === 1) {
					throw new Error("batch exploded")
				}
				return turns.map(() => ({ ok: true as const }))
			})

			const result = await importConversationDataset({
				datasetPath,
				writeTurns,
			})

			expect(writeTurns).toHaveBeenCalledTimes(2)
			expect(result.turnsImported).toBe(1)
			expect(result.failedTurns).toBe(IMPORT_WRITE_BATCH_SIZE)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
