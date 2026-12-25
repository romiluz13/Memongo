import { createHash } from "node:crypto"

/**
 * C-002: failure diagnostics for query-carrying paths. Raw query text is
 * user content, not an error detail, so it never enters logs. A length plus a
 * SHA-256 digest let an operator correlate failures across log lines without
 * exposing the query itself. Error text is left out too: downstream errors can
 * echo the query that caused them.
 */
export type SettledFailureMeta = {
	code?: number
	queryLength?: number
	queryDigest?: string
}

export function settledFailureMeta(
	err: unknown,
	query?: string,
): SettledFailureMeta {
	const code =
		err && typeof err === "object"
			? Object.getOwnPropertyDescriptor(err, "code")?.value
			: undefined
	return {
		...(typeof code === "number" && Number.isFinite(code) ? { code } : {}),
		...(query !== undefined
			? {
					queryLength: query.length,
					queryDigest: createHash("sha256")
						.update(query)
						.digest("hex")
						.slice(0, 12),
				}
			: {}),
	}
}
