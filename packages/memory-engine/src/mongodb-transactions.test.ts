import type { ClientSession } from "mongodb"
import { describe, expect, it } from "vitest"
import {
	guardTransactionSize,
	isTransactionTooLargeForCache,
	needsSmallerTransactions,
	TransactionTooLargeError,
	isTransactionUnsupported,
	withTransactionBatched,
} from "./mongodb-transactions.js"

describe("isTransactionUnsupported", () => {
	it("recognizes standalone topology errors", () => {
		const error = Object.assign(
			new Error(
				"Transaction numbers are only allowed on a replica set member or mongos",
			),
			{ code: 20 },
		)

		expect(isTransactionUnsupported(error)).toBe(true)
	})

	it.each([
		[251, "NoSuchTransaction"],
		[263, "OperationNotSupportedInTransaction"],
		[225, "TransactionTooOld"],
		[388, "TransactionTooLargeForCache"],
		[11000, "duplicate key"],
	])(
		"does not downgrade code %i (%s) to sequential writes",
		(code, message) => {
			expect(
				isTransactionUnsupported(Object.assign(new Error(message), { code })),
			).toBe(false)
		},
	)
})

describe("isTransactionTooLargeForCache", () => {
	it("recognizes code 388", () => {
		expect(
			isTransactionTooLargeForCache(
				Object.assign(new Error("TransactionTooLargeForCache"), { code: 388 }),
			),
		).toBe(true)
	})

	it("recognizes the message without a code", () => {
		expect(
			isTransactionTooLargeForCache(new Error("TransactionTooLargeForCache")),
		).toBe(true)
	})

	it("does NOT match TransactionTooOld (code 225)", () => {
		expect(
			isTransactionTooLargeForCache(
				Object.assign(new Error("TransactionTooOld"), { code: 225 }),
			),
		).toBe(false)
	})

	it("does not match other errors", () => {
		expect(
			isTransactionTooLargeForCache(
				Object.assign(new Error("duplicate key"), { code: 11000 }),
			),
		).toBe(false)
	})
})

/** Fake session whose withTransaction simply runs the callback. */
function fakeSession(): Pick<ClientSession, "withTransaction"> {
	return {
		withTransaction: ((fn: () => Promise<unknown>) => fn()) as Pick<
			ClientSession,
			"withTransaction"
		>["withTransaction"],
	}
}

describe("withTransactionBatched", () => {
	it("retries by splitting the batch when TransactionTooLargeForCache is thrown", async () => {
		const executed: number[][] = []
		const runBatch = async (batch: number[]) => {
			if (batch.length > 2) {
				throw Object.assign(new Error("TransactionTooLargeForCache"), {
					code: 388,
				})
			}
			executed.push(batch)
		}

		await withTransactionBatched(fakeSession(), [1, 2, 3, 4], runBatch, {
			minBatchSize: 1,
		})

		expect(executed.flat().sort((a, b) => a - b)).toEqual([1, 2, 3, 4])
		expect(executed.every((b) => b.length <= 2)).toBe(true)
	})

	it("re-throws non-TransactionTooLargeForCache errors unchanged", async () => {
		const runBatch = async () => {
			throw Object.assign(new Error("duplicate key"), { code: 11000 })
		}

		await expect(
			withTransactionBatched(fakeSession(), [1, 2], runBatch),
		).rejects.toThrow("duplicate key")
	})

	it("re-throws at minBatchSize floor when a single op is too large", async () => {
		const runBatch = async () => {
			throw Object.assign(new Error("TransactionTooLargeForCache"), {
				code: 388,
			})
		}

		await expect(
			withTransactionBatched(fakeSession(), [1], runBatch, {
				minBatchSize: 1,
			}),
		).rejects.toThrow("TransactionTooLargeForCache")
	})

	it("runs the whole batch in one transaction when it fits", async () => {
		const executed: number[][] = []
		const runBatch = async (batch: number[]) => {
			executed.push(batch)
		}

		await withTransactionBatched(fakeSession(), [1, 2, 3], runBatch)

		expect(executed).toEqual([[1, 2, 3]])
	})
})

// The errors MongoDB 9.0.9 sent when one transaction outgrew a 256 MB cache
// (#71). It seldom sends code 388; the driver retries these for 120 seconds.
const OLDEST_PINNED =
	"Caused by :: WiredTigerRecordStore::insertRecord -31800: Transaction has the oldest pinned transaction ID :: Please retry your operation or multi-document transaction."
const CACHE_OVERFLOW =
	"Caused by :: Rollback occurred while performing initial write to '9c79af71'. Reason: 'Cache capacity has overflown' :: Please retry your operation or multi-document transaction."
const writeConflict = (message: string) =>
	Object.assign(new Error(message), { code: 112 })

describe("needsSmallerTransactions", () => {
	it.each([
		["the oldest pinned transaction", writeConflict(OLDEST_PINNED)],
		["a full cache", writeConflict(CACHE_OVERFLOW)],
		["code 388", Object.assign(new Error("too large"), { code: 388 })],
		["the guard's own error", new TransactionTooLargeError(new Error("x"))],
	])("recognizes %s", (_name, error) => {
		expect(needsSmallerTransactions(error)).toBe(true)
	})

	it.each([
		["an ordinary write conflict", writeConflict("Write conflict during plan")],
		["the same words without the code", new Error(OLDEST_PINNED)],
		["a duplicate key", Object.assign(new Error("E11000"), { code: 11000 })],
	])("leaves %s alone", (_name, error) => {
		expect(needsSmallerTransactions(error)).toBe(false)
	})
})

describe("guardTransactionSize", () => {
	it("lets the driver retry cache pressure twice, then gives an error it does not retry", async () => {
		const pressure = writeConflict(OLDEST_PINNED)
		const guarded = guardTransactionSize(async () => {
			throw pressure
		})
		await expect(guarded()).rejects.toBe(pressure)
		await expect(guarded()).rejects.toBe(pressure)
		const last = await guarded().catch((error: unknown) => error)
		expect(last).toBeInstanceOf(TransactionTooLargeError)
		expect(last).toMatchObject({ cause: pressure })
		expect(last).not.toHaveProperty("code")
	})

	it("passes results and other errors through, however often they come", async () => {
		const other = writeConflict("Write conflict during plan")
		let calls = 0
		const guarded = guardTransactionSize(async () => {
			if (++calls < 6) throw other
			return "stored"
		})
		for (let i = 0; i < 5; i++) await expect(guarded()).rejects.toBe(other)
		await expect(guarded()).resolves.toBe("stored")
	})
})
