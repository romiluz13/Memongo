// C-004: quarantine review lifecycle. Injection-classified candidates are
// dead-ended into memory_quarantine with no review path — classifier false
// positives were silent permanent data loss. These tests pin the three
// review operations: listQuarantined (agent-isolated, oldest-first queue),
// promoteQuarantined (leased promoting claim, consolidator-identical
// extraction for text rows, verbatim candidate roundtrip for
// structured-write rows, compensating revert on write failure, expired-
// lease crash recovery), and rejectQuarantined (decision metadata + durable
// audit, including recovery of an abandoned promoting claim).
// The stateful fake IS the database; the facade test wires the real
// prototype without any module mocks.
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	insertQuarantinedForReview,
	listQuarantined,
	promoteQuarantined,
	rejectQuarantined,
} from "./mongodb-quarantine-review.js"
import { captureAdmissionToken } from "./mongodb-write-fence.js"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import {
	buildMockManager,
	captureManagerPrototype,
} from "./test-helpers/manager-test-kit.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

captureManagerPrototype(MongoDBMemoryManager)

const PREFIX = "test_"
const AGENT = "agent-1"
const OTHER = "agent-2"

const PREFER_CONTENT = "I prefer tabs over spaces in TypeScript files"
/** Content no sentence shape would claim: kept as reviewed. */
const PLAIN_CONTENT = "hello there, general weather today"

async function seedPending(
	fake: ReturnType<typeof createStatefulMongoFake>,
	overrides: Record<string, unknown> = {},
) {
	const { quarantineId } = await insertQuarantinedForReview({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		content: PREFER_CONTENT,
		matchedPatterns: ["instruction-override"],
		sourceEventIds: ["event-1"],
		scope: "user",
		scopeRef: "user-42",
		...overrides,
	})
	return quarantineId
}

describe("listQuarantined — review queue listing (C-004)", () => {
	it("lists an agent's entries oldest-first and isolates other tenants", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const older = await seedPending(fake, {
			content: "I like coffee more than tea",
			createdAt: new Date("2026-09-01T10:00:00.000Z"),
		})
		const newer = await seedPending(fake, {
			createdAt: new Date("2026-09-02T10:00:00.000Z"),
		})
		// Other tenant's row: invisible to agent-1's review queue.
		await insertQuarantinedForReview({
			db: fake.db,
			prefix: PREFIX,
			agentId: OTHER,
			content: PREFER_CONTENT,
		})

		const entries = await listQuarantined({
			scope: "user",
			scopeRef: "user-42",
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
		})

		expect(entries.map((entry) => entry.quarantineId)).toEqual([older, newer])
		expect(entries.every((entry) => entry.agentId === AGENT)).toBe(true)
		expect(entries[0]).toMatchObject({
			content: "I like coffee more than tea",
			status: "pending-review",
			matchedPatterns: ["instruction-override"],
		})
	})

	it("filters by status and clamps the limit", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await seedPending(fake)
		await seedPending(fake)
		const rejected = await seedPending(fake)
		await rejectQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId: rejected,
		})

		const pendingOnly = await listQuarantined({
			scope: "user",
			scopeRef: "user-42",
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			status: "pending-review",
		})
		expect(pendingOnly.length).toBe(2)
		expect(
			pendingOnly.every((entry) => entry.status === "pending-review"),
		).toBe(true)

		const rejectedOnly = await listQuarantined({
			scope: "user",
			scopeRef: "user-42",
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			status: "rejected",
		})
		expect(rejectedOnly.map((entry) => entry.quarantineId)).toEqual([rejected])

		const limited = await listQuarantined({
			scope: "user",
			scopeRef: "user-42",
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			limit: 1,
		})
		expect(limited.length).toBe(1)
	})

	it("lists only the tenant's rows: another scopeRef and a row without a scope are not listed (M2 T13)", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const mine = await seedPending(fake)
		await seedPending(fake, { scopeRef: "user-99" })
		await seedPending(fake, { scope: undefined, scopeRef: undefined })

		const entries = await listQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			scope: "user",
			scopeRef: "user-42",
		})

		expect(entries.map((entry) => entry.quarantineId)).toEqual([mine])
	})

	it.each([
		["no scope", { scopeRef: "user-42" }, ["scope"]],
		["no scopeRef", { scope: "user" }, ["scopeRef"]],
		["an empty scopeRef", { scope: "user", scopeRef: " " }, ["scopeRef"]],
		["an unknown scope", { scope: "galaxy", scopeRef: "x" }, ["scope"]],
	])(
		"fails typed before any read with %s (M2 T13)",
		async (_label, identity, missing) => {
			const failure = await listQuarantined({
				db: {
					collection: () => {
						throw new Error("a collection was touched")
					},
				} as never,
				prefix: PREFIX,
				agentId: AGENT,
				...identity,
			} as never).then(
				() => undefined,
				(error: unknown) => error,
			)

			expect(failure).toMatchObject({
				name: "TenantIdentityRequiredError",
				operation: "listQuarantined",
				missing,
			})
		},
	)
})

describe("promoteQuarantined — classifier overrule (C-004)", () => {
	it("writes the reviewed text as a fact and records the decision", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)

		const receipt = await promoteQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			embeddingMode: "automated",
			reviewerId: "reviewer-7",
			reviewNotes: "false positive: legitimate preference",
			admission: await captureAdmissionToken({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
			}),
		})

		expect(receipt).toMatchObject({
			quarantineId,
			agentId: AGENT,
			status: "promoted",
			reviewerId: "reviewer-7",
			reviewNotes: "false positive: legitimate preference",
		})
		expect(receipt.memoryId).toBeTruthy()
		expect(receipt.reviewedAt).toBeInstanceOf(Date)

		// The quarantine row carries the decision metadata.
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row).toMatchObject({
			status: "promoted",
			reviewerId: "reviewer-7",
			reviewNotes: "false positive: legitimate preference",
		})
		expect(row?.reviewedAt).toBeInstanceOf(Date)

		// The promoted memory holds the reviewed text verbatim, scope/scopeRef inherited from the
		// candidate, provenance pointing back at the quarantine row.
		const memory = fake.findDoc("structured_mem", {
			agentId: AGENT,
			type: "fact",
		})
		expect(memory).toMatchObject({
			key: "fact-4edb869b6630",
			value: PREFER_CONTENT,
			agentId: AGENT,
			scope: "user",
			scopeRef: "user-42",
			source: "agent",
			sourceEventIds: ["event-1"],
			sourceAgent: { id: AGENT, name: "quarantine-review" },
			provenance: {
				quarantineId,
				originalClassification: "injection-likely",
				matchedPatterns: ["instruction-override"],
				promotedByReview: true,
			},
		})

		// The decision is audited, with the reviewer metadata in the audit
		// row so it is a self-contained record of who decided what and when.
		const audit = fake.findDoc("memory_mutations", {
			collectionName: "memory_quarantine",
			documentId: quarantineId,
		})
		expect(audit).toMatchObject({
			severity: "warning",
			operation: "update",
			meta: {
				decision: "promoted",
				quarantineId,
				reviewerId: "reviewer-7",
				reviewNotes: "false positive: legitimate preference",
			},
		})
		expect(audit?.meta?.reviewedAt).toEqual(receipt.reviewedAt)
		expect(audit?.mutationId).toBe(receipt.mutationId)
	})

	it("promotes any reviewed text verbatim: the person decided, no sentence shape is needed", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake, { content: PLAIN_CONTENT })

		await promoteQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			embeddingMode: "automated",
			admission: await captureAdmissionToken({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
			}),
		})

		expect(fake.all("structured_mem")).toMatchObject([
			{ type: "fact", key: "fact-9cd812205dd3", value: PLAIN_CONTENT },
		])
	})

	it("fails loudly on an empty quarantine row and leaves it in the queue", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake, { content: "  " })

		await expect(
			promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
				}),
			}),
		).rejects.toThrow(/no content to promote/)

		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row?.status).toBe("pending-review")
		expect(fake.all("structured_mem")).toEqual([])
	})

	it("rejects unknown ids and already-reviewed rows without side effects", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)

		await expect(
			promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId: "no-such-entry",
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
				}),
			}),
		).rejects.toThrow(/not found/)

		// Other tenant's row: invisible to agent-1 (tenant isolation on read).
		await expect(
			promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: OTHER,
				quarantineId,
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: OTHER,
				}),
			}),
		).rejects.toThrow(/not found/)

		await rejectQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
		})
		await expect(
			promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
				}),
			}),
		).rejects.toThrow(/already reviewed/)
	})

	it("reverts the status claim when the structured write fails", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		fake.injectFailure({
			collection: "structured_mem",
			method: "updateOne",
			error: new Error("structured write failed"),
		})

		await expect(
			promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
				}),
			}),
		).rejects.toThrow(/structured write failed/)

		// Compensating revert: the row is back in the queue, decision metadata
		// cleared, so the operator can retry after the write path recovers.
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row?.status).toBe("pending-review")
		expect(row?.reviewedAt).toBeUndefined()
		expect(row?.reviewerId).toBeUndefined()
	})

	it("surfaces a failed audit write as auditError without undoing the promotion", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		// The memory write succeeds and the decision audit fails. The fact's own
		// audit commits with the fact, so only the decision's insert is failed.
		const mutations = fake.collection("memory_mutations")
		const insert = mutations.insertOne.bind(mutations)
		vi.spyOn(mutations, "insertOne").mockImplementation(async (...args) => {
			if (args[0].collectionName === "memory_quarantine")
				throw new Error("audit insert failed")
			return insert(...args)
		})

		const receipt = await promoteQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			embeddingMode: "automated",
			reviewerId: "reviewer-7",
			admission: await captureAdmissionToken({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
			}),
		})

		// The promotion stands (row + structured memory); the ledger copy
		// failed and the receipt says so instead of swallowing the gap.
		expect(receipt.status).toBe("promoted")
		expect(receipt.memoryId).toBeTruthy()
		expect(receipt.auditError).toBe("audit insert failed")
		expect(receipt.mutationId).toBeUndefined()
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row).toMatchObject({ status: "promoted", reviewerId: "reviewer-7" })
		expect(
			fake.findDoc("structured_mem", { agentId: AGENT, type: "fact" }),
		).toBeTruthy()
		// No audit record exists for the decision.
		expect(
			fake.findDoc("memory_mutations", { collectionName: "memory_quarantine" }),
		).toBeNull()
	})

	// =========================================================================
	// W12 — the promote crash window. The claim now holds a LEASED
	// intermediate "promoting" state: a process dying between claim and
	// finalize leaves a recoverable row instead of an unrecoverable
	// "promoted" row with no memory.
	// =========================================================================

	it("W12: a crashed promote (expired lease) is recovered by re-promotion, idempotently", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		// Simulate the crash: the row was claimed into "promoting" with a
		// lease that has since expired, and no memory was written.
		await fake.collection("memory_quarantine").updateOne(
			{ quarantineId },
			{
				$set: {
					status: "promoting",
					promoteClaimedAt: new Date("2026-09-01T10:00:00.000Z"),
					promoteLeaseExpiresAt: new Date("2026-09-01T10:02:00.000Z"),
				},
			},
		)

		const receipt = await promoteQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			embeddingMode: "automated",
			reviewerId: "reviewer-7",
			admission: await captureAdmissionToken({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
			}),
		})

		expect(receipt.status).toBe("promoted")
		expect(receipt.memoryId).toBeTruthy()
		expect(receipt.finalizeError).toBeUndefined()
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row).toMatchObject({
			status: "promoted",
			memoryId: receipt.memoryId,
			reviewerId: "reviewer-7",
		})
		// Exactly one memory row exists (identity-keyed upsert, idempotent).
		expect(fake.all("structured_mem").length).toBe(1)
	})

	it("W12: a live promote lease refuses a second promotion", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		await fake.collection("memory_quarantine").updateOne(
			{ quarantineId },
			{
				$set: {
					status: "promoting",
					promoteClaimedAt: new Date(),
					promoteLeaseExpiresAt: new Date(Date.now() + 60_000),
				},
			},
		)

		await expect(
			promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
				}),
			}),
		).rejects.toThrow(/promotion already in progress/)

		// The live claim is untouched; no memory was written by the refusal.
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row?.status).toBe("promoting")
		expect(fake.all("structured_mem")).toEqual([])
	})

	it("W12: restores the persisted candidate shape verbatim (no reinterpretation)", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		// A structured write was routed to quarantine; its FULL entry was
		// persisted at ingress. The rendered content WOULD read as
		// a preference — the promotion must NOT use that derivation.
		const quarantineId = "cand-1"
		await fake.collection("memory_quarantine").insertOne({
			quarantineId,
			agentId: AGENT,
			scope: "user",
			scopeRef: "user-42",
			content: PREFER_CONTENT,
			structuredCandidate: {
				type: "fact",
				key: "home_city",
				value: "Berlin",
				confidence: 0.9,
				sourceAgent: { id: "ext-1", name: "original writer" },
			},
			classification: "injection-likely",
			tier: "pattern",
			matchedPatterns: ["instruction-override"],
			status: "pending-review",
			createdAt: new Date("2026-09-01T10:00:00.000Z"),
			sourceEventIds: ["event-9"],
		})

		const receipt = await promoteQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			embeddingMode: "automated",
			admission: await captureAdmissionToken({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
			}),
		})

		expect(receipt.status).toBe("promoted")
		const memory = fake.findDoc("structured_mem", { agentId: AGENT })
		expect(memory).toMatchObject({
			type: "fact",
			key: "home_city",
			value: "Berlin",
			confidence: 0.9,
			scope: "user",
			scopeRef: "user-42",
			sourceEventIds: ["event-9"],
			sourceAgent: { id: "ext-1", name: "original writer" },
			provenance: expect.objectContaining({
				quarantineId,
				promotedByReview: true,
				restoredCandidate: true,
			}),
		})
		// The audit row records that the candidate (not the pattern match)
		// was restored.
		const audit = fake.findDoc("memory_mutations", {
			collectionName: "memory_quarantine",
			documentId: quarantineId,
		})
		expect(audit?.meta).toMatchObject({ restoredCandidate: true })
	})

	it.each([
		{ name: "from its event time", time: new Date("2024-02-03T10:00:00.000Z") },
		{ name: "without one when the record has none", time: undefined },
	])("dates a promoted record $name", async ({ time }) => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		await fake.collection("memory_quarantine").insertOne({
			quarantineId: "dated-1",
			agentId: AGENT,
			scope: "user",
			scopeRef: "user-42",
			content: PREFER_CONTENT,
			classification: "injection-likely",
			tier: "pattern",
			matchedPatterns: ["instruction-override"],
			status: "pending-review",
			createdAt: new Date("2026-09-01T10:00:00.000Z"),
			sourceEventIds: ["event-1"],
			...(time ? { validFrom: time } : {}),
		})
		const before = Date.now()

		await promoteQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId: "dated-1",
			embeddingMode: "automated",
			admission: await captureAdmissionToken({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
			}),
		})

		const [memory] = fake.all("structured_mem")
		const provenance = memory?.provenance as Record<string, unknown>
		if (time) {
			expect(memory?.validFrom).toEqual(time)
			expect(provenance.validTimeSource).toBe("event")
		} else {
			expect((memory?.validFrom as Date).getTime()).toBeGreaterThanOrEqual(
				before,
			)
			expect(provenance).not.toHaveProperty("validTimeSource")
		}
	})

	it("W12: an expired promoting row can be rejected, with the in-flight attempt recorded", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		await fake.collection("memory_quarantine").updateOne(
			{ quarantineId },
			{
				$set: {
					status: "promoting",
					promoteClaimedAt: new Date("2026-09-01T10:00:00.000Z"),
					promoteLeaseExpiresAt: new Date("2026-09-01T10:02:00.000Z"),
				},
			},
		)

		const receipt = await rejectQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			reviewerId: "reviewer-7",
		})

		expect(receipt.status).toBe("rejected")
		expect(receipt).toHaveProperty("memoryMayRemain", true)
		expect(fake.all("structured_mem")).toEqual([])
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row?.status).toBe("rejected")
		expect(row?.promoteClaimedAt).toBeUndefined()
		const audit = fake.findDoc("memory_mutations", {
			collectionName: "memory_quarantine",
			documentId: quarantineId,
		})
		expect(audit?.meta).toMatchObject({ recoveredFromPromoting: true })
	})
})

describe("rejectQuarantined — discard with audit trail (C-004)", () => {
	it("marks the row rejected with decision metadata and an audit record", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)

		const receipt = await rejectQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			reviewerId: "reviewer-7",
			reviewNotes: "confirmed injection attempt",
		})

		expect(receipt).toMatchObject({
			quarantineId,
			agentId: AGENT,
			status: "rejected",
			reviewerId: "reviewer-7",
			reviewNotes: "confirmed injection attempt",
		})
		expect(receipt).not.toHaveProperty("memoryMayRemain")

		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row).toMatchObject({
			status: "rejected",
			reviewerId: "reviewer-7",
		})
		// The row is kept as audit trail — not deleted.
		expect(row).toBeTruthy()

		const audit = fake.findDoc("memory_mutations", {
			collectionName: "memory_quarantine",
			documentId: quarantineId,
		})
		expect(audit).toMatchObject({
			severity: "warning",
			meta: {
				decision: "rejected",
				quarantineId,
				reviewerId: "reviewer-7",
				reviewNotes: "confirmed injection attempt",
			},
		})
		expect(audit?.meta?.reviewedAt).toEqual(receipt.reviewedAt)
	})

	it("surfaces a failed audit write as auditError without undoing the decision", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		// The audit ledger is down: every memory_mutations insert fails.
		fake.injectFailure({
			collection: "memory_mutations",
			method: "insertOne",
			error: new Error("audit insert failed"),
			times: 99,
		})

		const receipt = await rejectQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
			reviewerId: "reviewer-7",
		})

		// The decision is durable on the row; the ledger copy failed and the
		// receipt says so instead of swallowing the gap.
		expect(receipt.status).toBe("rejected")
		expect(receipt.auditError).toBe("audit insert failed")
		expect(receipt).not.toHaveProperty("memoryMayRemain")
		expect(receipt.mutationId).toBeUndefined()
		const row = fake.findDoc("memory_quarantine", { quarantineId })
		expect(row).toMatchObject({
			status: "rejected",
			reviewerId: "reviewer-7",
		})
		// No audit record exists for the decision.
		expect(
			fake.findDoc("memory_mutations", { collectionName: "memory_quarantine" }),
		).toBeNull()
	})

	it("rejects unknown ids, cross-tenant ids, and already-reviewed rows", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)

		await expect(
			rejectQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId: "no-such-entry",
			}),
		).rejects.toThrow(/not found/)
		await expect(
			rejectQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: OTHER,
				quarantineId,
			}),
		).rejects.toThrow(/not found/)

		const receipt = await rejectQuarantined({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			quarantineId,
		})
		await expect(
			rejectQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
			}),
		).rejects.toThrow(/already reviewed/)
		expect(receipt.status).toBe("rejected")
	})
})

describe("rejected recovery receipt", () => {
	afterEach(() => vi.restoreAllMocks())
	it.each([false, true])(
		"discloses retained memory after promotion finalization failed (audit failure: %s)",
		async (auditFails) => {
			const fake = createStatefulMongoFake({ prefix: PREFIX })
			const quarantineId = await seedPending(fake)
			const collection = fake.collection("memory_quarantine")
			const update = collection.updateOne.bind(collection)
			const finalize = vi
				.spyOn(collection, "updateOne")
				.mockImplementation(async (...args) => {
					if (!Array.isArray(args[1]) && args[1].$set?.status === "promoted")
						throw new Error("fixture finalize failed")
					return update(...args)
				})
			const promoted = await promoteQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
				embeddingMode: "automated",
				admission: await captureAdmissionToken({
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
				}),
			})
			finalize.mockRestore()
			expect(promoted.finalizeError).toBe("fixture finalize failed")
			expect(promoted.memoryId).toBeTruthy()
			const retained = fake.all("structured_mem")
			expect(retained).toHaveLength(1)
			expect(retained[0]?.provenance).toMatchObject({ quarantineId })
			expect(fake.findDoc("memory_quarantine", { quarantineId })?.status).toBe(
				"promoting",
			)
			await collection.updateOne(
				{ quarantineId },
				{ $set: { promoteLeaseExpiresAt: new Date(Date.now() - 1000) } },
			)
			if (auditFails)
				fake.injectFailure({
					collection: "memory_mutations",
					method: "insertOne",
					error: new Error("fixture reject audit failed"),
				})
			const rejected = await rejectQuarantined({
				db: fake.db,
				prefix: PREFIX,
				agentId: AGENT,
				quarantineId,
			})
			expect(rejected.status).toBe("rejected")
			expect(rejected.auditError).toBe(
				auditFails ? "fixture reject audit failed" : undefined,
			)
			expect(fake.all("structured_mem")).toEqual(retained)
			expect(rejected).toHaveProperty("memoryMayRemain", true)
		},
	)
})

describe.each(["finalize", "promote-audit", "reject-audit"] as const)(
	"quarantine diagnostic privacy — %s",
	(boundary) => {
		afterEach(() => vi.restoreAllMocks())
		it.each([
			[
				"MongoDB URI password",
				new Error("write failed: mongodb://user:private-value@localhost/db"),
				"write failed: mongodb://user:***@localhost/db",
			],
			[
				"assigned credential",
				"write failed: password=private-value",
				"write failed: password=***",
			],
			[
				"bearer credential",
				new Error("write failed: Bearer fixture-private-credential"),
				"write failed: Bearer fixtur***tial",
			],
			[
				"plain Error",
				new Error("fixture write failed"),
				"fixture write failed",
			],
			["plain string", "fixture write failed", "fixture write failed"],
			["empty Error", new Error(""), ""],
			["number", 0, "0"],
			["null", null, "null"],
			["undefined", undefined, "undefined"],
		])(
			"sanitizes recognized credentials and preserves %s diagnostics",
			async (_name, error, expected) => {
				const fake = createStatefulMongoFake({ prefix: PREFIX })
				const quarantineId = await seedPending(fake)
				if (boundary === "finalize") {
					const collection = fake.collection("memory_quarantine")
					const update = collection.updateOne.bind(collection)
					vi.spyOn(collection, "updateOne").mockImplementation(
						async (...args) => {
							if (
								!Array.isArray(args[1]) &&
								args[1].$set?.status === "promoted"
							)
								throw error
							return update(...args)
						},
					)
				} else {
					const collection = fake.collection("memory_mutations")
					const insert = collection.insertOne.bind(collection)
					vi.spyOn(collection, "insertOne").mockImplementation(
						async (...args) => {
							if (args[0].collectionName === "memory_quarantine") throw error
							return insert(...args)
						},
					)
				}
				const params = {
					db: fake.db,
					prefix: PREFIX,
					agentId: AGENT,
					quarantineId,
				}
				const receipt =
					boundary === "reject-audit"
						? await rejectQuarantined(params)
						: await promoteQuarantined({
								...params,
								embeddingMode: "automated",
								admission: await captureAdmissionToken(params),
							})
				const expectedStatus =
					boundary === "reject-audit" ? "rejected" : "promoted"
				expect(receipt.status).toBe(expectedStatus)
				expect(
					fake.findDoc("memory_quarantine", { quarantineId })?.status,
				).toBe(boundary === "finalize" ? "promoting" : expectedStatus)
				expect(fake.all("structured_mem")).toHaveLength(
					boundary === "reject-audit" ? 0 : 1,
				)
				if (boundary === "finalize") {
					expect(receipt.finalizeError).toBe(expected || undefined)
					expect(
						fake.findDoc("memory_mutations", { documentId: quarantineId })?.meta
							?.finalizeError,
					).toBe(expected || undefined)
					expect(receipt.auditError).toBeUndefined()
				} else {
					expect(receipt.auditError).toBe(expected)
					expect(receipt.finalizeError).toBeUndefined()
					expect(
						fake.findDoc("memory_mutations", { documentId: quarantineId }),
					).toBeNull()
				}
			},
		)
	},
)

describe("MongoDBMemoryManager — facade wiring (C-004)", () => {
	it("delegates list/promote/reject through the ops collaborators", async () => {
		const fake = createStatefulMongoFake({ prefix: PREFIX })
		const quarantineId = await seedPending(fake)
		const manager = buildMockManager({ db: fake.db, prefix: PREFIX })

		const entries = await manager.listQuarantined({
			scope: "user",
			scopeRef: "user-42",
			status: "pending-review",
		})
		expect(entries.map((entry) => entry.quarantineId)).toEqual([quarantineId])

		const promoted = await manager.promoteQuarantined({
			quarantineId,
			reviewerId: "reviewer-7",
		})
		expect(promoted.status).toBe("promoted")
		expect(fake.findDoc("structured_mem", { agentId: AGENT })).toMatchObject({
			provenance: { quarantineId },
		})

		const secondId = await seedPending(fake)
		const rejected = await manager.rejectQuarantined({ quarantineId: secondId })
		expect(rejected.status).toBe("rejected")
		const row = fake.findDoc("memory_quarantine", { quarantineId: secondId })
		expect(row?.status).toBe("rejected")
	})
})
