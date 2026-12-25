/**
 * Embedding status types shared by sync, KB, structured memory and analytics.
 *
 * @module mongodb-embedding-retry
 */

/**
 * Status of embedding generation for a chunk.
 * - "success": Embedding was generated and stored.
 * - "failed": Embedding generation failed.
 * - "pending": Chunk stored without embedding (initial state or awaiting re-attempt).
 */
export type EmbeddingStatus = "success" | "failed" | "pending"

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
