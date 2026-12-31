// Delete one user of an agent: every row whose ref is `user:<userId>`.
//
// The agent's erasure gate stays open, so its other users keep working. Each
// pass sweeps in fenced batches. One last transaction then checks that no row
// of the user is left and moves the gate's epoch: a write admitted before it
// is refused, so nothing that already read the user's text can put it back.

import { createHash } from "node:crypto"
import { normalizeUserId, userScopeRef } from "@memongo/lib"
import type { Db, Document } from "mongodb"
import {
	accessorFor,
	sweepCollectionFenced,
	type TenantErasureCollectionReceipt,
} from "./mongodb-erasure.js"
import { admissionGateFilter } from "./mongodb-erasure-epoch.js"
import { recordMutation } from "./mongodb-mutations.js"
import {
	memoryJobsCollection,
	memoryQuarantineCollection,
	metaCollection,
} from "./mongodb-schema.js"
import {
	type AdmissionToken,
	captureAdmissionToken,
	isErasureGateConflictError,
	withFencedWrite,
} from "./mongodb-write-fence.js"

const MAX_PASSES = 5

const NOT_REACHED = [
	"rows the person wrote under a session, agent, workspace, tenant or global scope, or under any ref that is not user:<id>",
	"knowledge-base documents stored for the same user id through another agent, which this agent's search can still find: erase the user under that agent too",
	"search diagnostics that carry no scope, until they expire",
	"the error of a consolidation run or job without a scope ref, which can name the user",
	"failed extraction jobs that a release before 4.7 retried without a scope, whose error can quote the user",
	"files on disk, which a sync or an import can bring back",
	"backups",
	"copies held by model and embedding providers",
	"new writes and imports that are still running: stop them first",
	"setups where the agent id is the user: use the whole erase there",
]

export type UserErasureReceipt = {
	agentId: string
	userId: string
	/** "complete" only when every sweep was clean and the finish committed. */
	status: "complete" | "partial"
	receipts: TenantErasureCollectionReceipt[]
	/** Rows still there when they kept arriving through every pass. */
	remaining?: Array<{ collection: string; count: number }>
	/** The audit record; absent when the finish never committed. */
	mutationId?: string
	/** What this erase cannot delete, in plain words. */
	notReached: string[]
	completedAt: Date
}

type Target = { collection: string; filter: Document }

/** Rows arrived after the sweep: the finishing transaction aborts. */
class RowsRemainError extends Error {}

/**
 * In sweep order. Jobs go first, so no extraction starts on a row about to go.
 * The held-write queue goes last: its ids are the only owner of audit rows
 * written by older releases.
 */
function userTargets(
	agentId: string,
	ref: string,
	quarantineIds: string[],
): Target[] {
	const byRef = (collection: string): Target => ({
		collection,
		filter: { agentId, scopeRef: ref },
	})
	return [
		{
			collection: "memory_jobs",
			filter: {
				agentId,
				$or: [{ "payload.scopeRef": ref }, { "metadata.scopeRef": ref }],
			},
		},
		{
			collection: "memory_mutations",
			filter: {
				agentId,
				$or: [
					{ "oldValue.scopeRef": ref },
					{ "newValue.scopeRef": ref },
					{
						collectionName: "memory_quarantine",
						documentId: { $in: quarantineIds },
					},
				],
			},
		},
		...[
			"events",
			"chunks",
			"session_chunks",
			"structured_mem",
			"structured_mem_revisions",
			"procedures",
			"procedure_revisions",
			"knowledge_base",
			"kb_chunks",
			"entities",
			"relations",
			"entity_links",
			"episodes",
			"query_cache",
			"memory_evidence",
			"recall_traces",
			"consolidation_runs",
		].map(byRef),
		{
			collection: "access_events",
			filter: { "meta.agentId": agentId, scopeRef: ref },
		},
		byRef("memory_quarantine"),
	]
}

/**
 * The finishing transaction. Every fenced write updates the same gate
 * document, so it commits either before this and is counted, or after and is
 * refused. The agent's unfinished jobs move to the new epoch, or other users'
 * waiting work would be refused too.
 */
async function finish(params: {
	db: Db
	prefix: string
	token: AdmissionToken
	targets: Target[]
	audit: Document
}): Promise<string> {
	const { db, prefix, token, targets, audit } = params
	const { agentId } = token
	return withFencedWrite({
		db,
		prefix,
		token,
		fn: async (session) => {
			for (const { collection, filter } of targets) {
				const left = await accessorFor(db, prefix, collection).findOne(filter, {
					session,
					projection: { _id: 1 },
				})
				if (left) throw new RowsRemainError()
			}
			await metaCollection(db, prefix).updateOne(
				admissionGateFilter(token),
				{ $inc: { epoch: 1 } },
				{ session },
			)
			await memoryJobsCollection(db, prefix).updateMany(
				{
					agentId,
					status: { $in: ["pending", "running", "failed"] },
					admissionEpoch: { $exists: true },
				},
				{ $set: { admissionEpoch: token.epoch + 1 } },
				{ session },
			)
			const { mutationId } = await recordMutation({
				db,
				prefix,
				session,
				mutation: {
					collectionName: "*",
					documentId: agentId,
					operation: "delete",
					agentId,
					oldValue: null,
					newValue: null,
					severity: "critical",
					meta: audit,
				},
			})
			return mutationId
		},
	})
}

export async function eraseUser(params: {
	db: Db
	prefix: string
	agentId: string
	userId: string
}): Promise<UserErasureReceipt> {
	const { db, prefix, agentId } = params
	const userId = normalizeUserId(params.userId)
	const ref = userScopeRef(userId)
	const deleted = new Map<string, number>()
	const errors = new Map<string, string>()
	let targets: Target[] = []

	const answer = (
		status: UserErasureReceipt["status"],
		rest?: Pick<UserErasureReceipt, "mutationId" | "remaining">,
	): UserErasureReceipt => ({
		agentId,
		userId,
		status,
		receipts: targets
			.map(({ collection }) => {
				const error = errors.get(collection)
				return {
					collection,
					deleted: deleted.get(collection) ?? 0,
					...(error !== undefined ? { error } : {}),
				}
			})
			.sort((a, b) => a.collection.localeCompare(b.collection)),
		...rest,
		notReached: [...NOT_REACHED],
		completedAt: new Date(),
	})

	for (let pass = 0; pass < MAX_PASSES; pass++) {
		// A whole-agent erase that holds the gate throws the typed conflict here.
		const token = await captureAdmissionToken({ db, prefix, agentId })
		const quarantineIds = (
			await memoryQuarantineCollection(db, prefix)
				.find(
					{ agentId, scopeRef: ref },
					{ projection: { _id: 0, quarantineId: 1 } },
				)
				.toArray()
		).map((row) => String(row.quarantineId))
		targets = userTargets(agentId, ref, quarantineIds)

		let gateMoved = false
		for (const { collection, filter } of targets) {
			if (
				collection === "memory_quarantine" &&
				quarantineIds.length > 0 &&
				errors.has("memory_mutations")
			) {
				errors.set(
					collection,
					"kept until the audit rows that point at these entries are deleted",
				)
				continue
			}
			const sweep = await sweepCollectionFenced({
				db,
				prefix,
				token,
				collection,
				filter,
			})
			deleted.set(collection, (deleted.get(collection) ?? 0) + sweep.deleted)
			if (sweep.ownershipLost) {
				// Another erase moved the epoch: this token is no longer good.
				gateMoved = true
				break
			}
			if (sweep.error !== undefined) errors.set(collection, sweep.error)
			else errors.delete(collection)
		}
		if (gateMoved) continue

		const status = errors.size === 0 ? "complete" : "partial"
		try {
			const mutationId = await finish({
				db,
				prefix,
				token,
				targets: targets.filter(({ collection }) => !errors.has(collection)),
				audit: {
					kind: "user-erasure",
					userHash: createHash("sha256")
						.update(`${agentId}\0${ref}`)
						.digest("hex"),
					status,
					deletedTotal: [...deleted.values()].reduce((sum, n) => sum + n, 0),
					completedAt: new Date(),
				},
			})
			return answer(status, { mutationId })
		} catch (err) {
			if (!(err instanceof RowsRemainError || isErasureGateConflictError(err)))
				throw err
		}
	}

	const remaining: Array<{ collection: string; count: number }> = []
	for (const { collection, filter } of targets) {
		const count = await accessorFor(db, prefix, collection).countDocuments(
			filter,
		)
		if (count > 0) remaining.push({ collection, count })
	}
	return answer("partial", remaining.length > 0 ? { remaining } : undefined)
}
