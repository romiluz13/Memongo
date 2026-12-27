// Reads and writes of the search index repair; the decisions are in
// mongodb-search-index-repair.ts.
import {
	Binary,
	type ClientSession,
	type Collection,
	type Db,
	type Document,
	ObjectId,
} from "mongodb"
import { KNOWN_MODEL_DIMENSIONS } from "./backend-config.js"
import { recordEmbeddingSpendInSession } from "./mongodb-cost-ledger.js"
import type { RequiredSearchIndex } from "./mongodb-required-index-manifest.js"
import { kbCollection } from "./mongodb-schema.js"
import { INDEX_AUTOEMBED_MODEL } from "./mongodb-schema-search-definitions.js"
import type {
	RepairRow,
	RepairSpec,
	RepairTry,
	SearchIndexRepairStore,
} from "./mongodb-search-index-repair-types.js"
import { type AdmissionToken, withFencedWrite } from "./mongodb-write-fence.js"

const PAGE_ROWS = 1_000
/** Rows inserted between the count and the lookup must not reach the limit. */
const LIMIT_SLACK = 1_000

type StoredRow = {
	_id: unknown
	group: string
	timestamp?: Date
	updatedAt?: unknown
	recordedAt?: unknown
	hasText: boolean
	bytes: number
}

const ORDER: Record<RepairSpec["collection"], Record<string, 1 | -1>> = {
	events: { scope: 1, scopeRef: 1, timestamp: -1 },
	chunks: { path: 1, startLine: 1 },
	structured_mem: { scope: 1, scopeRef: 1 },
	procedures: { scope: 1, scopeRef: 1 },
	kb_chunks: { scopeRef: 1, path: 1 },
}

function rowProjection(spec: RepairSpec): Document {
	const text = `$${spec.text}`
	const isText = { $eq: [{ $type: text }, "string"] }
	return {
		_id: 1,
		group: `$${spec.group}`,
		...(spec.collection === "events" ? { timestamp: 1 } : {}),
		updatedAt: 1,
		recordedAt: 1,
		hasText: { $and: [isText, { $ne: [text, ""] }] },
		bytes: { $cond: [isText, { $strLenBytes: text }, 0] },
	}
}

function toRow(row: StoredRow): RepairRow {
	const times = [
		row._id instanceof ObjectId ? row._id.getTimestamp() : undefined,
		row.updatedAt,
		row.recordedAt,
	].flatMap((time) => (time instanceof Date ? [time.getTime()] : []))
	return {
		id: row._id,
		group: row.group,
		...(row.timestamp ? { timestamp: row.timestamp } : {}),
		changedAt: Math.max(0, ...times),
		hasText: row.hasText,
		bytes: row.bytes,
	}
}

function mapsAgentId(index: RequiredSearchIndex): boolean {
	return index.type === "search"
		? index.definition.mappings?.fields?.agentId !== undefined
		: index.definition.fields.some(
				(field: Document) =>
					field.type === "filter" && field.path === "agentId",
			)
}

/** A constant vector in the type the index stores, so the lookup embeds nothing. */
function anyVector(index: RequiredSearchIndex): number[] | Binary {
	const embedded = index.definition.fields.find(
		(field: Document) => field.type === "autoEmbed",
	)
	const dimensions = KNOWN_MODEL_DIMENSIONS[INDEX_AUTOEMBED_MODEL]
	return embedded.quantization === "scalar"
		? Binary.fromInt8Array(new Int8Array(dimensions).fill(1))
		: Array.from({ length: dimensions }, (_, i) => (i === 0 ? 1 : 0))
}

function indexLookupPipeline(
	spec: RepairSpec,
	index: RequiredSearchIndex,
	filter: { agentId?: string; groups: string[]; timestamps?: Date[] },
	limit: number,
): Document[] {
	const { agentId, groups, timestamps } = filter
	if (index.type === "vectorSearch") {
		return [
			{
				$vectorSearch: {
					index: index.name,
					path: spec.text,
					queryVector: anyVector(index),
					exact: true,
					limit,
					filter: {
						...(agentId === undefined ? {} : { agentId }),
						[spec.group]: { $in: groups },
						...(timestamps ? { timestamp: { $in: timestamps } } : {}),
					},
				},
			},
			{ $project: { _id: 1 } },
		]
	}
	return [
		{
			$search: {
				index: index.name,
				compound: {
					filter: [
						...(agentId === undefined
							? []
							: [{ equals: { path: "agentId", value: agentId } }]),
						{ in: { path: spec.group, value: groups } },
						...(timestamps
							? [{ in: { path: "timestamp", value: timestamps } }]
							: []),
					],
				},
			},
		},
		{ $limit: limit },
		{ $project: { _id: 1 } },
	]
}

export function createSearchIndexRepairStore(params: {
	db: Db
	prefix: string
	agentId: string
	admission: AdmissionToken
	signal?: AbortSignal
	keepClaim: () => Promise<void>
	/** Runs inside the rewrite's transaction; throws when the claim is lost. */
	renewClaim: (
		session: ClientSession,
		tries: readonly RepairTry[],
	) => Promise<void>
}): SearchIndexRepairStore {
	const { db, prefix, agentId } = params
	const options = params.signal ? { signal: params.signal } : {}
	const of = (spec: RepairSpec): Collection =>
		db.collection(`${prefix}${spec.collection}`)

	return {
		keepClaim: params.keepClaim,

		async *pages(spec) {
			// kb_chunks has no index on agentId, but one that starts with scopeRef.
			const owned: Document =
				spec.collection === "kb_chunks"
					? {
							agentId,
							scopeRef: {
								$in: await kbCollection(db, prefix).distinct("scopeRef", {
									agentId,
								}),
							},
						}
					: { agentId }
			const cursor = of(spec).find<StoredRow>(
				{
					...owned,
					[spec.group]: { $type: "string" },
					...(spec.collection === "events"
						? { timestamp: { $type: "date" } }
						: {}),
				},
				{
					projection: rowProjection(spec),
					sort: ORDER[spec.collection],
					batchSize: PAGE_ROWS,
					...options,
				},
			)
			let page: RepairRow[] = []
			for await (const row of cursor) {
				page.push(toRow(row))
				if (page.length === PAGE_ROWS) {
					yield page
					page = []
				}
			}
			if (page.length > 0) yield page
		},

		async indexedIds(spec, index, rows) {
			const groups = [...new Set(rows.map((row) => row.group))]
			// Exact times, not a range: missing rows can be years apart.
			const times = new Set(
				rows.flatMap((row) => row.timestamp?.getTime() ?? []),
			)
			const exact =
				spec.collection === "events"
					? { timestamps: [...times].map((time) => new Date(time)) }
					: {}
			const agent = mapsAgentId(index) ? { agentId } : {}
			const stored = await of(spec).countDocuments(
				{
					...agent,
					[spec.group]: { $in: groups },
					...(exact.timestamps ? { timestamp: { $in: exact.timestamps } } : {}),
				},
				options,
			)
			const limit = stored + LIMIT_SLACK
			const held = await of(spec)
				.aggregate<{ _id: unknown }>(
					indexLookupPipeline(
						spec,
						index,
						{ ...agent, groups, ...exact },
						limit,
					),
					options,
				)
				.toArray()
			if (held.length >= limit)
				throw new Error(`index lookup on ${index.name} reached its limit`)
			return new Set(held.map((row) => String(row._id)))
		},

		async reread(spec, ids) {
			const rows = await of(spec)
				.find<StoredRow>(
					{
						_id: { $in: ids as ObjectId[] },
						agentId,
						[spec.group]: { $type: "string" },
					},
					{ projection: rowProjection(spec), ...options },
				)
				.toArray()
			return rows.map(toRow)
		},

		// Only a change of the text makes mongot embed a row again. Both changes
		// are in one transaction, so nobody can read the text in between.
		async rewrite(spec, ids, tries) {
			const text = `$${spec.text}`
			await withFencedWrite({
				db,
				prefix,
				token: params.admission,
				fn: async (session) => {
					await params.renewClaim(session, tries)
					const rows = {
						_id: { $in: ids as ObjectId[] },
						agentId,
						[spec.text]: { $type: "string", $ne: "" },
					}
					const changed = await of(spec).updateMany(
						rows,
						[{ $set: { [spec.text]: { $concat: [text, " "] } } }],
						{ session },
					)
					await of(spec).updateMany(
						rows,
						[
							{
								$set: {
									[spec.text]: {
										$substrCP: [
											text,
											0,
											{ $subtract: [{ $strLenCP: text }, 1] },
										],
									},
								},
							},
						],
						{ session },
					)
					await recordEmbeddingSpendInSession({
						db,
						prefix,
						agentId,
						kind: "indexing",
						units: changed.modifiedCount,
						session,
					})
				},
			})
		},
	}
}
