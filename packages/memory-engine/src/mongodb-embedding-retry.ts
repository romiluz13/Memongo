/**
 * Embedding coverage type for analytics.
 *
 * @module mongodb-embedding-retry
 */

/**
 * Embedding coverage metrics for getMemoryStats / doctor reporting.
 */
export type EmbeddingStatusCoverage = {
	total: number
	success: number
	failed: number
	pending: number
	unknown: number
	basis: "stored-vector" | "search-index"
}
