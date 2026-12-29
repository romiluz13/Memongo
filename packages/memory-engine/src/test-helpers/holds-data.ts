import type { Db } from "mongodb"

/**
 * A collection that holds data for whoever asks, so searchV2 does not skip its
 * lane as empty. Spread it into a fake that also answers the search itself.
 */
export const holdsData = { findOne: async () => ({ _id: "row" }) }

/** A database whose every collection holds data; the lanes are mocked. */
export const dbHoldingData = {
	collection: () => holdsData,
} as unknown as Db
