import type {
	BenchmarkContextProvenance,
	MemoryBenchmarkConversation,
	MemorySearchResult,
} from "../../packages/memory-engine/src/types.js"
import {
	buildPass0ContextDiagnostics,
	type ContextEvidenceMaps,
	captureContextDiagnostics,
	classifyProvenance,
	type Pass0ContextDiagnostics,
	type ResultLineage,
} from "./benchmark-context-diagnostics.js"
import type { ReaderUnit } from "./reader-budget.js"
import { roleLabeledText } from "./dated-answer-context.js"

/**
 * custom-v3 reader units from search results: one unit per turn or passage.
 * Each unit carries the best stage-1 rank of the results that formed it,
 * its benchmark session and that session's dates, and its first turn
 * index. A unit that resolves to no session is its own undated session,
 * keyed by its id. `lineage` is index-aligned with `units` and only feeds
 * the after-the-fact context diagnostics.
 */

const TURN_INDEX = /::turn_(\d+)$/

function unitKey(result: MemorySearchResult): string {
	return `single:${result.canonicalId ?? result.path}`
}

function combine(
	statuses: BenchmarkContextProvenance[],
): BenchmarkContextProvenance {
	if (statuses.every((status) => status === "complete")) return "complete"
	if (statuses.every((status) => status === "none")) return "none"
	return "partial"
}

export function buildReaderUnits(params: {
	results: readonly MemorySearchResult[]
	evidence: ContextEvidenceMaps
	collectSourceEventIds: (result: MemorySearchResult) => string[]
	resolveSessionIds: (result: MemorySearchResult) => string[]
	resolveTurnIds: (result: MemorySearchResult) => string[]
	sessionDates: (sessionId: string) => string[]
}): { units: ReaderUnit[]; lineage: ResultLineage[] } {
	const keys = params.results.map(unitKey)
	const units: ReaderUnit[] = []
	const lineage: ResultLineage[] = []
	for (const key of new Set(keys)) {
		const forming = params.results.filter((_, index) => keys[index] === key)
		const best = forming[0] as MemorySearchResult
		const passage = roleLabeledText(best.text ?? best.snippet, best.role)
		if (passage.trim().length === 0) continue
		const sessionIds = new Set<string>()
		const turnIds = new Set<string>()
		const statuses: BenchmarkContextProvenance[] = []
		for (const result of forming) {
			for (const id of params.resolveSessionIds(result)) sessionIds.add(id)
			for (const id of params.resolveTurnIds(result)) turnIds.add(id)
			statuses.push(
				classifyProvenance(
					result,
					params.collectSourceEventIds(result),
					params.evidence,
				),
			)
		}
		const rank = keys.indexOf(key) + 1
		const turnIndices = [...turnIds].flatMap((id) => {
			const match = TURN_INDEX.exec(id)
			return match ? [Number(match[1])] : []
		})
		const sessions = [...sessionIds]
		units.push({
			id: key,
			passage,
			rank,
			sessionId: sessions[0] ?? key,
			sessionDates: [
				...new Set(sessions.flatMap((id) => params.sessionDates(id))),
			].sort(),
			turnOrder: turnIndices.length > 0 ? Math.min(...turnIndices) : null,
		})
		lineage.push({
			retrievedRank: rank,
			memoryId: key,
			score: best.score,
			sessionIds: sessions,
			turnIds: [...turnIds],
			provenance: combine(statuses),
		})
	}
	return { units, lineage }
}

type ReaderUnitInputs = Parameters<typeof buildReaderUnits>[0]

/**
 * Pass-0 material for a custom-v3 case: its reader units, and context
 * diagnostics whose `sentCandidates` describe every unit (index-aligned).
 */
export function captureReaderUnits(
	params: ReaderUnitInputs & {
		caseId: string
		evaluation: Parameters<typeof buildPass0ContextDiagnostics>[0]["evaluation"]
		conversations: MemoryBenchmarkConversation[]
	},
): { readerUnits: ReaderUnit[] } & (
	| { diagnostics: Pass0ContextDiagnostics }
	| { diagnosticsError: string }
) {
	const { units, lineage } = buildReaderUnits(params)
	return {
		readerUnits: units,
		...captureContextDiagnostics(params.caseId, () => ({
			...buildPass0ContextDiagnostics({
				results: [...params.results],
				keptRanks: [],
				evidence: params.evidence,
				collectSourceEventIds: params.collectSourceEventIds,
				resolveSessionIds: params.resolveSessionIds,
				resolveTurnIds: params.resolveTurnIds,
				evaluation: params.evaluation,
				conversations: params.conversations,
			}),
			sentCandidates: lineage,
		})),
	}
}
