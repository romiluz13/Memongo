import type { Collection, Document, FindCursor } from "mongodb"

/** Which call to a batch writer stored an event, and at which place in it. */
export type EventBatchPlace = { id: string; at: number }

/**
 * Turns in conversation order: by time, then by the place in one batch, then by
 * the order stored. `_id` ascends in the order one writer inserts.
 */
export function compareTurns(a: Document, b: Document): number {
	const time = a.timestamp.getTime() - b.timestamp.getTime()
	if (time !== 0) return time
	if (a.batch && a.batch.id === b.batch?.id) return a.batch.at - b.batch.at
	const first = String(a._id)
	const second = String(b._id)
	return first < second ? -1 : first > second ? 1 : 0
}

/** The `take` turns matching `filter` from one end of time, nearest first. */
export async function readNearest(
	collection: Collection,
	filter: Document,
	direction: 1 | -1,
	take: number,
	projection?: Document,
): Promise<Document[]> {
	const read = (query: Document, sort: Document, limit: number) => {
		const cursor = collection
			.find(query)
			.sort(sort as never)
			.limit(limit)
		return (
			projection ? (cursor as FindCursor).project(projection) : cursor
		).toArray()
	}
	// Nothing after the time in this sort: no events index covers a tie break, so
	// the server would read the whole side of the session to sort it.
	let rows: Document[] = await read(filter, { timestamp: direction }, take + 1)
	const edge: number | undefined = rows[take - 1]?.timestamp.getTime()
	if (edge !== undefined && rows[take]?.timestamp.getTime() === edge) {
		const tied = await read(
			{ $and: [filter, { timestamp: new Date(edge) }] },
			{ _id: direction },
			take,
		)
		rows = [...rows.filter((row) => row.timestamp.getTime() !== edge), ...tied]
	}
	return rows.sort((a, b) => direction * compareTurns(a, b)).slice(0, take)
}
