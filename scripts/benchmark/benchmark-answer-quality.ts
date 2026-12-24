/**
 * C-039: LLM-judged answer accuracy for the LongMemEval benchmark contract.
 *
 * The official LongMemEval protocol scores answer quality (J score) on top of
 * retrieval; until now the contract measured retrieval only, so published
 * numbers were not comparable to the official protocol. This module:
 *
 *   1. Harvests pass-0 retrieval results (top snippets per evaluation case)
 *      into QA cases for the shared answer+judge harness (`runE2eQa`).
 *   2. Runs the harness with the enrichment provider and records its LLM
 *      calls into the run-scoped cost accounting.
 *   3. Merges the measured envelope into `officialMetrics.longMemEval`
 *      (`answerQuality`) so the published envelope carries the answer half.
 *
 * Unavailable accuracy is never silently zeroed: the envelope carries null
 * metrics plus an `unavailableReason`, and the release gate fails with that
 * reason. A number only exists when it was actually measured.
 */

import { createSubsystemLogger } from "@memongo/lib"
import {
	benchmarkAnswerModelName,
	resolveBenchmarkAnswerProvider,
	resolveBenchmarkAnswerTemperature,
} from "./benchmark-answer-provider.js"
import type { Pass0ContextDiagnostics } from "./benchmark-context-diagnostics.js"
import type { BenchmarkRunAccounting } from "./benchmark-parity-envelope.js"
import type { EnrichmentProvider } from "../../packages/memory-engine/src/mongodb-llm-enrichment.js"
import type { ReaderUnit } from "./reader-budget.js"
import type {
	E2eQaCase,
	E2eQaEnvelope,
	E2eQaProtocol,
} from "../mongodb-e2e-qa.js"
import { runE2eQa } from "../mongodb-e2e-qa.js"
import { hiddenOutputTokensMetadata } from "../mongodb-e2e-qa-calls.js"
import type {
	BenchmarkE2eQaEnvelope,
	MemoryBenchmarkDatasetKind,
	MemoryBenchmarkOfficialMetrics,
	MemoryResultRole,
} from "../../packages/memory-engine/src/types.js"

const log = createSubsystemLogger("benchmark:answer-quality")

/**
 * QA material captured per evaluation case during the pass-0 retrieval loop.
 * `contextPassages` are the snippets of the pass-0 search results; the gold
 * answer and abstention flag come from the dataset's evaluation metadata.
 *
 * `questionType` routes the official judge template. `questionDate` and
 * `passageDates` (index-aligned with `contextPassages`, `[]` when a passage
 * has no resolved session dates) feed the dated answer prompt of the
 * official and custom-v2 protocols, and `passageRoles` (index-aligned,
 * `undefined` when the source lane has no turn-level authorship) labels each
 * passage with its speaking role so the prompt can render User:/Assistant:.
 */
export type BenchmarkJudgedAnswerMaterial = {
	caseId: string
	question: string
	goldAnswer: string
	abstention: boolean
	contextPassages: string[]
	upstreamFailure?: string
	questionType?: string
	questionDate?: string
	passageDates?: string[][]
	passageRoles?: Array<MemoryResultRole | undefined>
	/** custom-v3 only: every candidate reader unit, before admission. */
	readerUnits?: ReaderUnit[]
	/** Legacy custom-v1 path only. */
	diagnostics?: Pass0ContextDiagnostics
	diagnosticsError?: string
}

/** All-null envelope with the reason accuracy was not measured. */
export function buildUnavailableE2eQaEnvelope(params: {
	reason: string
	eligibleCases: number
}): E2eQaEnvelope {
	return {
		answerModel: null,
		judge: null,
		judgeVersion: null,
		accuracy: null,
		latencyMs: null,
		judgeFalsePositiveRate: null,
		cases: {
			eligible: params.eligibleCases,
			attempted: 0,
			completed: 0,
			failed: 0,
		},
		attempts: { answerGeneration: 0, answerJudge: 0, decoyJudge: 0 },
		caseResults: [],
		unavailableReason: params.reason,
	}
}

/** Rejection counts are optional only for callers that never load a dataset. */
export type BenchmarkIngestFailureCounts = {
	failedTurns: number
	failedLines: number
	rejectedTurns?: number
	rejectedConversations?: number
}

/** B08:C06: value-free ingest failure counts, empty when ingest was whole. */
export function describeIngestFailures(
	ingest: BenchmarkIngestFailureCounts | undefined,
): string[] {
	return [
		...((ingest?.failedLines ?? 0) > 0
			? [`${ingest?.failedLines} dataset lines failed to parse`]
			: []),
		...((ingest?.rejectedConversations ?? 0) > 0
			? [`${ingest?.rejectedConversations} dataset conversations were rejected`]
			: []),
		...((ingest?.rejectedTurns ?? 0) > 0
			? [`${ingest?.rejectedTurns} dataset turns were rejected`]
			: []),
		...((ingest?.failedTurns ?? 0) > 0
			? [`${ingest?.failedTurns} turns failed ingest`]
			: []),
	]
}

/**
 * Project the QA envelope into `officialMetrics.longMemEval.answerQuality`.
 * Pure: returns the input unchanged when there is nothing to merge (no
 * LongMemEval metrics or no envelope), so legacy and loCoMo runs pass
 * through untouched. Official-protocol envelopes additionally project their
 * `official` summary into `longMemEval.answerQuality.official`, and
 * custom-judge envelopes project their `customJudge` summary into
 * `longMemEval.answerQuality.customJudge` (Slice B + custom-judge
 * integration, additive — the nested canonical locations, no sibling field).
 */
export function mergeLongMemEvalAnswerQuality(params: {
	officialMetrics?: MemoryBenchmarkOfficialMetrics
	e2eQa?: BenchmarkE2eQaEnvelope
}): MemoryBenchmarkOfficialMetrics | undefined {
	const { officialMetrics, e2eQa } = params
	if (!officialMetrics?.longMemEval || !e2eQa) {
		return officialMetrics
	}
	return {
		...officialMetrics,
		longMemEval: {
			...officialMetrics.longMemEval,
			answerQuality: {
				answerModel: e2eQa.answerModel,
				judge: e2eQa.judge,
				judgeVersion: e2eQa.judgeVersion,
				accuracy: e2eQa.accuracy,
				judgeFalsePositiveRate: e2eQa.judgeFalsePositiveRate,
				eligibleCases: e2eQa.cases.eligible,
				completedCases: e2eQa.cases.completed,
				...(e2eQa.unavailableReason
					? { unavailableReason: e2eQa.unavailableReason }
					: {}),
				...(e2eQa.official ? { official: e2eQa.official } : {}),
				...(e2eQa.customJudge ? { customJudge: e2eQa.customJudge } : {}),
			},
		},
	}
}

/**
 * Turn captured material into QA cases. Non-abstention cases without a gold
 * answer have no measurable target (the judge needs a fact to grade against)
 * and are excluded rather than graded against an empty string.
 */
export function buildJudgedAnswerCases(
	materialByCaseId: Map<string, BenchmarkJudgedAnswerMaterial>,
): { cases: E2eQaCase[]; excludedNoGold: number } {
	const cases: E2eQaCase[] = []
	let excludedNoGold = 0
	for (const material of materialByCaseId.values()) {
		if (!material.abstention && material.goldAnswer.trim() === "") {
			excludedNoGold += 1
			continue
		}
		cases.push({
			caseId: material.caseId,
			question: material.question,
			goldAnswer: material.goldAnswer,
			contextPassages: material.contextPassages,
			...(material.questionDate !== undefined
				? { questionDate: material.questionDate }
				: {}),
			...(material.passageDates ? { passageDates: material.passageDates } : {}),
			...(material.passageRoles ? { passageRoles: material.passageRoles } : {}),
			...(material.readerUnits ? { readerUnits: material.readerUnits } : {}),
			...(material.abstention ? { abstention: true } : {}),
			...(material.upstreamFailure
				? { upstreamFailure: material.upstreamFailure }
				: {}),
			...(material.diagnostics ? { diagnostics: material.diagnostics } : {}),
			...(material.diagnosticsError !== undefined
				? { diagnosticsError: material.diagnosticsError }
				: {}),
		})
	}
	return { cases, excludedNoGold }
}

/** The answerer and its distinct judge, resolved from env. */
export type JudgedAnswerSetup = {
	provider: EnrichmentProvider
	model: string
	judgeModel: string
	answerTemperature?: number
}

/**
 * The answer provider, answer model and distinct judge model, or the reason
 * judged answers cannot be measured. The contract requires a judge model
 * DISTINCT from the answer model on the same provider: a model grading its
 * own answers is self-judging. Pure env read; no provider call.
 */
export function resolveJudgedAnswerSetup(
	env: Record<string, string | undefined>,
): JudgedAnswerSetup | { reason: string } {
	let provider: EnrichmentProvider | null = null
	try {
		provider = resolveBenchmarkAnswerProvider(env)
	} catch (error) {
		return {
			reason: `benchmark answer provider misconfigured: ${error instanceof Error ? error.message : String(error)}`,
		}
	}
	if (!provider) {
		return {
			reason:
				"no benchmark answer provider configured (set MEMONGO_BENCHMARK_ANSWER_API_KEY, MEMONGO_BENCHMARK_ANSWER_BASE_URL, MEMONGO_BENCHMARK_ANSWER_MODEL, or the MEMONGO_ENRICHMENT_* fallback): judged answer accuracy not measured",
		}
	}
	const model = benchmarkAnswerModelName(env)
	if (!model) {
		return {
			reason:
				"MEMONGO_BENCHMARK_ANSWER_MODEL (or the MEMONGO_ENRICHMENT_MODEL fallback) is not set, so the answer model is unknown",
		}
	}
	const judgeModel = env.MEMONGO_BENCHMARK_JUDGE_MODEL?.trim() ?? ""
	if (!judgeModel) {
		return {
			reason:
				"MEMONGO_BENCHMARK_JUDGE_MODEL is not set: a judge model distinct from the answer model is required for the answer-accuracy contract, so judged answer accuracy was not measured",
		}
	}
	if (judgeModel === model) {
		return {
			reason:
				"MEMONGO_BENCHMARK_JUDGE_MODEL must differ from the benchmark answer model (MEMONGO_BENCHMARK_ANSWER_MODEL or the MEMONGO_ENRICHMENT_MODEL fallback): a judge cannot grade its own answers, so judged answer accuracy was not measured",
		}
	}
	const answerTemperature = resolveBenchmarkAnswerTemperature(env)
	return {
		provider,
		model,
		judgeModel,
		...(answerTemperature === undefined ? {} : { answerTemperature }),
	}
}

/**
 * Per-role attribution: answer-generation bills the answer model;
 * answer-judge/decoy-judge bill the judge model. Usage reported by the
 * transport is forwarded unchanged, and a missing usage stays missing (never
 * zeroed). The fixed call outcome feeds the per-operation status counters.
 */
export function judgedAnswerCallObserver(
	setup: JudgedAnswerSetup,
	accounting: BenchmarkRunAccounting,
): NonNullable<Parameters<typeof runE2eQa>[0]["onProviderCall"]> {
	return (operation, outcome, usage, call) => {
		const metadata = {
			provider: setup.provider.name,
			model: operation === "answer-generation" ? setup.model : setup.judgeModel,
			...(usage ?? {}),
			...(call ?? {}),
			...(outcome === "attempted" ? {} : hiddenOutputTokensMetadata(usage)),
		}
		if (outcome === "attempted") {
			accounting.recordAttempt(operation, metadata)
		} else if (outcome === "succeeded") {
			accounting.recordSuccess(operation, metadata)
		} else {
			accounting.recordFailure(operation, metadata)
		}
	}
}

/**
 * Run judged answers for a benchmark scenario pass. Returns undefined for
 * datasets without an answer-accuracy contract (scope: LongMemEval), and an
 * all-null envelope — never a fabricated zero — when accuracy cannot be
 * measured (no provider, no material, resumed from checkpoint, or a judge
 * model that is missing or equal to the answer model: the contract requires
 * a distinct judge on the same provider).
 */
export async function runBenchmarkJudgedAnswers(params: {
	datasetKind?: MemoryBenchmarkDatasetKind | "legacy-query"
	materialByCaseId: Map<string, BenchmarkJudgedAnswerMaterial>
	resumedFromCheckpoint: boolean
	/** Absent runs custom-v1. */
	protocol?: E2eQaProtocol
	/** B08:C06: run-level ingest failures, checkpoint-restored scenarios included. */
	ingest?: BenchmarkIngestFailureCounts
	accounting?: BenchmarkRunAccounting
}): Promise<BenchmarkE2eQaEnvelope | undefined> {
	if (params.datasetKind !== "longmemeval") {
		return undefined
	}
	if (params.resumedFromCheckpoint) {
		return buildUnavailableE2eQaEnvelope({
			reason:
				"run resumed from checkpoint: pass-0 retrieval passages are not replayable, so judged answer accuracy was not measured; re-run the full benchmark to publish answer accuracy",
			eligibleCases: params.materialByCaseId.size,
		})
	}
	const { cases, excludedNoGold } = buildJudgedAnswerCases(
		params.materialByCaseId,
	)
	if (excludedNoGold > 0) {
		log.warn("benchmark judged answers: excluded cases without a gold answer", {
			excluded: excludedNoGold,
		})
	}
	if (cases.length === 0) {
		return buildUnavailableE2eQaEnvelope({
			reason:
				"no answer-bearing evaluation cases captured in pass 0, so judged answer accuracy was not measured",
			eligibleCases: 0,
		})
	}
	const setup = resolveJudgedAnswerSetup(process.env)
	if ("reason" in setup) {
		return buildUnavailableE2eQaEnvelope({
			reason: setup.reason,
			eligibleCases: cases.length,
		})
	}
	log.info("benchmark judged answers: generating and judging", {
		cases: cases.length,
		model: setup.model,
		judgeModel: setup.judgeModel,
	})
	const envelope = await runE2eQa({
		provider: setup.provider,
		model: setup.model,
		answerModel: setup.model,
		judgeModel: setup.judgeModel,
		...(setup.answerTemperature === undefined
			? {}
			: { answerTemperature: setup.answerTemperature }),
		cases,
		...(params.protocol ? { protocol: params.protocol } : {}),
		...(params.accounting
			? { onProviderCall: judgedAnswerCallObserver(setup, params.accounting) }
			: {}),
	})
	log.info("benchmark judged answers complete", {
		accuracy: envelope.accuracy,
		completed: envelope.cases.completed,
		failed: envelope.cases.failed,
	})
	// B08:C06: a judged question may lack its ingested evidence, so the
	// headline accuracy is withheld; per-case results and counts stay.
	const ingestFailures = describeIngestFailures(params.ingest)
	if (ingestFailures.length > 0) {
		return {
			...envelope,
			accuracy: null,
			unavailableReason: [
				envelope.unavailableReason,
				`QA evidence is incomplete: ${ingestFailures.join("; ")}; accuracy is withheld because judged questions may lack ingested evidence`,
			]
				.filter(Boolean)
				.join("; "),
		}
	}
	return envelope
}
