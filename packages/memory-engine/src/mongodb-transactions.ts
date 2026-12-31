import type { ClientSession, MongoClient, TransactionOptions } from "mongodb"

export const MAJORITY_TRANSACTION_OPTIONS: TransactionOptions = {
	// wtimeoutMS prevents indefinite blocking when majority is unachievable
	// (e.g. a secondary is down). 5000 ms matches the manual's write-concern
	// timeout example and tolerates transient replication lag — 1000 ms made
	// every commit spin through UnknownTransactionCommitResult retries under
	// lag. The `wtimeout` spelling is deprecated in driver 7.x (removed next
	// major).
	writeConcern: { w: "majority", wtimeoutMS: 5000 },
}

export async function runInTransaction<T>(
	client: MongoClient,
	fn: (session: ClientSession) => Promise<T>,
): Promise<T> {
	const session = client.startSession()
	try {
		return await session.withTransaction(
			() => fn(session),
			MAJORITY_TRANSACTION_OPTIONS,
		)
	} catch (error) {
		// Typed here, after the driver's retries: they read the driver's own
		// error.
		throw typedTransactionError(error)
	} finally {
		await session.endSession()
	}
}

/** Extract a MongoDB server error code from an error-like object. */
function getMongoErrorCode(error: unknown): number | undefined {
	if (error instanceof Error && "code" in error) {
		const code = (error as Error & { code?: unknown }).code
		if (typeof code === "number") {
			return code
		}
	}
	return undefined
}

export function isTransactionUnsupported(error: unknown): boolean {
	if (getMongoErrorCode(error) === 20) {
		return true
	}
	const message = error instanceof Error ? error.message : String(error)
	return message.includes(
		"Transaction numbers are only allowed on a replica set member or mongos",
	)
}

/**
 * A write path needed a transaction and the deployment cannot run one. Boot
 * requires a replica set or mongos, so this is a deployment defect to fix, not
 * a signal to write without a transaction.
 */
export class TransactionUnsupportedError extends Error {
	readonly code = "TRANSACTION_UNSUPPORTED"

	constructor(cause: unknown) {
		super(
			"MongoDB transactions are required but this deployment does not support them; run against a replica set or mongos",
			{ cause },
		)
		this.name = "TransactionUnsupportedError"
	}
}

/** The error to throw for a failed transaction: typed when it is the unsupported-deployment error. */
export function typedTransactionError(error: unknown): unknown {
	return isTransactionUnsupported(error)
		? new TransactionUnsupportedError(error)
		: error
}

/**
 * Detect a WiredTiger `TransactionTooLargeForCache` error (MongoDB 6.2+,
 * code 388). The driver's `withTransaction` does NOT auto-retry this — it
 * surfaces to the caller. Note: code 225 is `TransactionTooOld` (a different,
 * unrelated error). See https://www.mongodb.com/docs/manual/core/transactions/
 */
export function isTransactionTooLargeForCache(error: unknown): boolean {
	if (getMongoErrorCode(error) === 388) {
		return true
	}
	const message = error instanceof Error ? error.message : String(error)
	return message.includes("TransactionTooLargeForCache")
}

/** What MongoDB says when it stops a transaction to free its cache. */
const CACHE_PRESSURE_REASONS = [
	"oldest pinned transaction ID",
	"Cache capacity has overflown",
]

/** Two retries, because load from elsewhere can stop a small transaction too. */
const CACHE_PRESSURE_ATTEMPTS = 3

export class TransactionTooLargeError extends Error {
	constructor(cause: unknown) {
		super("the transaction is too large for the MongoDB cache", { cause })
		this.name = "TransactionTooLargeError"
	}
}

/**
 * True when the same work can pass in smaller transactions. MongoDB often
 * reports an oversized transaction as a write conflict (code 112) and not as
 * code 388, and labels it as worth retrying unchanged.
 */
export function needsSmallerTransactions(error: unknown): boolean {
	return (
		error instanceof TransactionTooLargeError ||
		isTransactionTooLargeForCache(error) ||
		isCachePressure(error)
	)
}

function isCachePressure(error: unknown): boolean {
	return (
		error instanceof Error &&
		getMongoErrorCode(error) === 112 &&
		CACHE_PRESSURE_REASONS.some((reason) => error.message.includes(reason))
	)
}

/**
 * Wraps the callback of one `withTransaction`. The driver retries cache
 * pressure for 120 seconds; the last attempt here throws an error that it
 * passes on at once.
 */
export function guardTransactionSize<T>(
	body: (session: ClientSession) => Promise<T>,
): (session: ClientSession) => Promise<T> {
	let attempts = 0
	return async (session) => {
		try {
			return await body(session)
		} catch (error) {
			if (isCachePressure(error) && ++attempts >= CACHE_PRESSURE_ATTEMPTS) {
				throw new TransactionTooLargeError(error)
			}
			throw error
		}
	}
}

/**
 * Run `ops` inside a transaction via `session.withTransaction`. If the batch
 * throws `TransactionTooLargeForCache`, split it in half and retry each half in
 * its own transaction — until a batch fits or it shrinks below `minBatchSize`.
 * This is a retry, not a downgrade: every op still runs transactionally; we only
 * split the work so each transaction's cache footprint is smaller.
 */
export async function withTransactionBatched<T>(
	session: Pick<ClientSession, "withTransaction">,
	ops: T[],
	runBatch: (batch: T[]) => Promise<void>,
	options?: { minBatchSize?: number },
): Promise<void> {
	const minBatchSize = options?.minBatchSize ?? 1
	try {
		await session.withTransaction(
			async () => runBatch(ops),
			MAJORITY_TRANSACTION_OPTIONS,
		)
	} catch (error) {
		if (isTransactionTooLargeForCache(error) && ops.length > minBatchSize) {
			const mid = Math.ceil(ops.length / 2)
			await withTransactionBatched(
				session,
				ops.slice(0, mid),
				runBatch,
				options,
			)
			await withTransactionBatched(session, ops.slice(mid), runBatch, options)
			return
		}
		throw error
	}
}
