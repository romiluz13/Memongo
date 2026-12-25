import { createHash } from "node:crypto"
import type { ClientSession, Db } from "mongodb"
import { IdempotencyConflictError } from "./mongodb-events.js"
import { mutationsCollection } from "./mongodb-schema.js"

export const hashIdempotencyKey = (agentId: string, key: string) =>
	createHash("sha256").update(`${agentId}\0${key}`).digest("hex")

/** Named as a conflict so callers that map idempotency conflicts map it too. */
export class ForgottenMessageError extends IdempotencyConflictError {
	constructor(idempotencyKey: string) {
		super(idempotencyKey)
		this.message = `idempotency key "${idempotencyKey}" belongs to a forgotten message; it is not stored again`
	}
}

/** Which of these keys a forget receipt of this agent holds a hash of. */
export async function forgottenKeys(params: {
	db: Db
	prefix: string
	agentId: string
	keys: string[]
	session?: ClientSession
}): Promise<Set<string>> {
	if (params.keys.length === 0) return new Set()
	const hashes = new Map(
		params.keys.map((key) => [hashIdempotencyKey(params.agentId, key), key]),
	)
	const receipts = await mutationsCollection(params.db, params.prefix)
		.find(
			{
				agentId: params.agentId,
				collectionName: "forget",
				"newValue.idempotencyKeyHashes": { $in: [...hashes.keys()] },
			},
			{ session: params.session },
		)
		.toArray()
	return new Set(
		receipts
			.flatMap((row) => row.newValue?.idempotencyKeyHashes ?? [])
			.flatMap((hash: string) => hashes.get(hash) ?? []),
	)
}
