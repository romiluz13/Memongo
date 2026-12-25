import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"
import {
	memongoBridgeBuildContextBundle,
	memongoBridgeGetManager,
} from "@memongo/memory-bridge"
import type { EnrichmentProvider } from "../../packages/memory-engine/src/mongodb-llm-enrichment.js"
import type { MongoDBManagerHost } from "../../packages/memory-engine/src/mongodb-manager-host.js"
import { eventsCollection } from "../../packages/memory-engine/src/mongodb-schema.js"
import { buildVectorSearchStage } from "../../packages/memory-engine/src/mongodb-search.js"
import type { MemoryContextBundle } from "../../packages/memory-engine/src/types.js"
import { E2E_QA_ABSTENTION_SENTENCE } from "../mongodb-e2e-qa.js"
import { generateAnswer, V4_READER_CONTRACT } from "../mongodb-e2e-qa-calls.js"
import {
	benchmarkAnswerModelName,
	resolveBenchmarkAnswerProvider,
	resolveBenchmarkAnswerTemperature,
} from "./benchmark-answer-provider.js"
import {
	renderDatedQuestionLine,
	roleLabeledText,
} from "./dated-answer-context.js"
import {
	buildOfficialAnscheckPrompt,
	OFFICIAL_LONGMEMEVAL_QA_JUDGE_MODEL,
} from "./longmemeval-official-qa.js"
import {
	parseOfficialJudgeVerdict,
	resolveBenchmarkOfficialJudgeProvider,
} from "./longmemeval-official-scoring.js"
import {
	type BenchmarkAdmittedDataset,
	loadBenchmarkDataset,
} from "./mongodb-benchmark-dataset.js"

const VECTOR_ARM_LIMIT = 50
const ARMS = ["bundle", "vector"] as const

type Env = Record<string, string | undefined>
type BundleModels = {
	reader: EnrichmentProvider | null
	temperature: number | undefined
	judge: { model: string; provider: EnrichmentProvider } | null
}
type Evaluation = NonNullable<
	BenchmarkAdmittedDataset["scenarios"]
>[number]["evaluations"][number]
type StoredTurn = {
	eventId: string
	sessionId: string
	role: "user" | "assistant" | "system" | "tool"
	body: string
	timestamp: Date
	metadata: { benchmarkTurnId: string }
}
type ArmContext = {
	rendered: string
	tokens: number
	turns: StoredTurn[]
}

export type BundleArmSummary = {
	arm: (typeof ARMS)[number]
	questions: number
	judged: number
	correct: number
	errors: number
	turnRecall: number | null
	sessionRecall: number | null
	meanTokens: number
}

// The engine's estimate, so both arms are held to the same budget.
const estimateTokens = (text: string) => Math.ceil(text.length / 4)

const mean = (values: number[]) =>
	values.length === 0
		? null
		: values.reduce((sum, value) => sum + value, 0) / values.length

function recall(expected: string[], delivered: string[]): number | null {
	if (expected.length === 0) return null
	const present = new Set(delivered)
	return expected.filter((id) => present.has(id)).length / expected.length
}

function bundleContext(
	bundle: MemoryContextBundle,
	turns: Map<string, StoredTurn>,
): ArmContext {
	const shown = new Map<string, StoredTurn>()
	for (const item of bundle.sections.flatMap((section) => section.items)) {
		const eventId = item.path?.startsWith("events/")
			? item.path.slice("events/".length)
			: item.canonicalId?.startsWith("event:")
				? item.canonicalId.slice("event:".length)
				: undefined
		const turn = eventId ? turns.get(eventId) : undefined
		if (turn) shown.set(turn.eventId, turn)
	}
	return {
		rendered: bundle.rendered,
		tokens: bundle.metadata.estimatedTokensUsed,
		turns: [...shown.values()],
	}
}

async function vectorContext(
	host: MongoDBManagerHost,
	agentId: string,
	query: string,
	turns: Map<string, StoredTurn>,
	tokenBudget: number,
): Promise<ArmContext> {
	const mongoCfg = host.config.mongodb!
	const stage = buildVectorSearchStage({
		queryVector: null,
		queryText: query,
		embeddingMode: mongoCfg.embeddingMode,
		model: mongoCfg.queryEmbeddingModel,
		indexName: `${host.prefix}events_vector`,
		textFieldPath: "body",
		numCandidates: mongoCfg.numCandidates,
		limit: VECTOR_ARM_LIMIT,
		filter: { agentId },
		// Exact search, so the same data always ranks the same way.
		exact: true,
	})
	if (!stage) {
		throw new Error("the vector arm needs MongoDB automated embedding")
	}
	const ranked = await eventsCollection(host.db, host.prefix)
		.aggregate<{ eventId: string }>([
			{ $vectorSearch: stage },
			{
				$project: {
					_id: 0,
					eventId: 1,
					score: { $meta: "vectorSearchScore" },
				},
			},
			{ $sort: { score: -1, eventId: 1 } },
		])
		.toArray()
	const lines: string[] = []
	const shown: StoredTurn[] = []
	for (const { eventId } of ranked) {
		const turn = turns.get(eventId)
		if (!turn) continue
		const line = `[${turn.timestamp.toISOString()}] ${roleLabeledText(turn.body, turn.role)}`
		if (estimateTokens([...lines, line].join("\n")) > tokenBudget) continue
		lines.push(line)
		shown.push(turn)
	}
	const rendered = lines.join("\n")
	return { rendered, tokens: estimateTokens(rendered), turns: shown }
}

function resolveBundleJudge(env: Env) {
	if (!env.MEMONGO_BENCHMARK_JUDGE_API_KEY?.trim()) return null
	const model = env.MEMONGO_BENCHMARK_JUDGE_MODEL?.trim() ?? ""
	if (model && model === benchmarkAnswerModelName(env)) {
		throw new Error(
			`the bundle mode needs a judge model distinct from the answer model (both are ${model})`,
		)
	}
	return {
		model,
		provider: resolveBenchmarkOfficialJudgeProvider(
			env,
			model === OFFICIAL_LONGMEMEVAL_QA_JUDGE_MODEL
				? "official"
				: "custom-judge",
		),
	}
}

export function resolveBundleModels(env: Env): BundleModels {
	const reader = resolveBenchmarkAnswerProvider(env)
	return {
		reader,
		temperature: resolveBenchmarkAnswerTemperature(env),
		judge: reader ? resolveBundleJudge(env) : null,
	}
}

async function answerAndJudge(
	{ reader, judge, temperature }: BundleModels,
	evaluation: Evaluation,
	questionDate: string | undefined,
	rendered: string,
	env: Env,
) {
	const result: {
		answer: string | null
		judgeReply: string | null
		correct: boolean | null
		error?: string
	} = { answer: null, judgeReply: null, correct: null }
	if (!reader) return result
	let failed: string | undefined
	const answer = await generateAnswer({
		provider: reader,
		model: benchmarkAnswerModelName(env),
		question: evaluation.query,
		content: {
			kind: "reader",
			userContent: [
				renderDatedQuestionLine(evaluation.query, questionDate),
				"<context>",
				rendered,
				"</context>",
				V4_READER_CONTRACT.returnLine,
			].join("\n"),
		},
		contract: V4_READER_CONTRACT,
		temperature,
		onFailure: (failure) => {
			failed = failure.message
		},
	})
	if (failed) return { ...result, error: `reader: ${failed}` }
	result.answer = answer
	if (!judge) return result
	try {
		const official = judge.model === OFFICIAL_LONGMEMEVAL_QA_JUDGE_MODEL
		const completion = await judge.provider.chatCompletion({
			model: judge.model,
			messages: [
				{
					role: "user",
					content: buildOfficialAnscheckPrompt({
						questionType: evaluation.questionType ?? "",
						question: evaluation.query,
						goldAnswer: evaluation.answer ?? "",
						hypothesis: answer || E2E_QA_ABSTENTION_SENTENCE,
						abstention: evaluation.abstention === true,
					}),
				},
			],
			// The official judge pins these; a thinking model needs room for its
			// thoughts before the verdict.
			maxTokens: official ? 10 : 1024,
			...(official ? { temperature: 0 } : {}),
		})
		result.judgeReply = completion.content
		const verdict = parseOfficialJudgeVerdict(completion.content)
		if (verdict === null) result.error = "judge: reply is not yes or no"
		else result.correct = verdict === "yes"
	} catch (failure) {
		result.error = `judge: ${(failure as Error).message}`
	}
	return result
}

/** The agent holding each question's newest complete load, or a refusal. */
async function findLoadedAgents(
	host: MongoDBManagerHost,
	scenarios: NonNullable<BenchmarkAdmittedDataset["scenarios"]>,
) {
	const loaded = await eventsCollection(host.db, host.prefix)
		.aggregate<{
			_id: { agentId: string; scenarioId: string }
			turnIds: string[]
		}>([
			{
				$match: {
					"metadata.benchmarkScenarioId": {
						$in: scenarios.map((scenario) => scenario.scenarioId),
					},
				},
			},
			{
				$group: {
					_id: {
						agentId: "$agentId",
						scenarioId: "$metadata.benchmarkScenarioId",
					},
					turnIds: { $addToSet: "$metadata.benchmarkTurnId" },
					latest: { $max: "$_id" },
				},
			},
			{ $sort: { latest: -1 } },
		])
		.toArray()
	const found = scenarios.map((scenario) => {
		const turnIds = scenario.conversations.flatMap((conversation) =>
			conversation.turns.map((turn) => turn.metadata?.benchmarkTurnId),
		)
		const copy = loaded.find((group) => {
			const present = new Set<unknown>(group.turnIds)
			return (
				group._id.scenarioId === scenario.scenarioId &&
				turnIds.every((turnId) => present.has(turnId))
			)
		})
		return { scenario, agentId: copy?._id.agentId }
	})
	const missing = found
		.filter((entry) => !entry.agentId)
		.map((entry) => entry.scenario.scenarioId)
	if (missing.length > 0) {
		throw new Error(
			`no complete loaded data for ${missing.length} of ${scenarios.length} questions: ${missing.join(", ")}. ` +
				"Load them with --bundle without --search-only.",
		)
	}
	return found as Array<{
		scenario: (typeof scenarios)[number]
		agentId: string
	}>
}

/**
 * LongMemEval over data already loaded. The reader gets the text the product
 * returns for a context-bundle request; a plain vector search over the same
 * turns is the second arm. Every question's texts, answers and verdicts are
 * saved, so they can be read again without a reload.
 */
export async function runBundleBenchmark(params: {
	datasetPath: string
	outputPath: string
	tokenBudget?: number
	env: Env
}): Promise<BundleArmSummary[]> {
	const dataset = await loadBenchmarkDataset(params.datasetPath, {
		allowedRoots: [path.dirname(params.datasetPath)],
	})
	const models = resolveBundleModels(params.env)
	const rows: Array<{
		arm: (typeof ARMS)[number]
		tokens: number
		turnRecall: number | null
		sessionRecall: number | null
		correct: boolean | null
		error?: string
	}> = []
	await mkdir(path.dirname(params.outputPath), { recursive: true })
	const manager = await memongoBridgeGetManager(undefined, {
		ownership: "owned",
	})
	try {
		const host = manager as unknown as MongoDBManagerHost
		const loaded = await findLoadedAgents(host, dataset.scenarios ?? [])
		for (const { scenario, agentId } of loaded) {
			const stored = await eventsCollection(host.db, host.prefix)
				.find(
					{ agentId },
					{
						projection: {
							_id: 0,
							eventId: 1,
							sessionId: 1,
							role: 1,
							body: 1,
							timestamp: 1,
							"metadata.benchmarkTurnId": 1,
						},
					},
				)
				.toArray()
			const turns = new Map(
				(stored as unknown as StoredTurn[]).map((turn) => [turn.eventId, turn]),
			)
			for (const evaluation of scenario.evaluations) {
				const questionDate =
					typeof evaluation.metadata?.questionDate === "string"
						? evaluation.metadata.questionDate
						: undefined
				const bundle = await memongoBridgeBuildContextBundle({
					agentId,
					query: evaluation.query,
					// What the HTTP API passes for the admin key.
					kbAgentRefAllowed: true,
					...(params.tokenBudget === undefined
						? {}
						: { tokenBudget: params.tokenBudget }),
				})
				const tokenBudget = bundle.metadata.tokenBudget
				const contexts: Record<(typeof ARMS)[number], ArmContext> = {
					bundle: bundleContext(bundle, turns),
					vector: await vectorContext(
						host,
						agentId,
						evaluation.query,
						turns,
						tokenBudget,
					),
				}
				for (const arm of ARMS) {
					const context = contexts[arm]
					const turnIds = context.turns.map(
						(turn) => turn.metadata.benchmarkTurnId,
					)
					const row = {
						questionId: evaluation.caseId,
						arm,
						questionType: evaluation.questionType,
						question: evaluation.query,
						questionDate,
						goldAnswer: evaluation.answer,
						tokenBudget,
						tokens: context.tokens,
						turnIds,
						expectedTurnIds: evaluation.expectedTurnIds ?? [],
						turnRecall: recall(evaluation.expectedTurnIds ?? [], turnIds),
						sessionRecall: recall(
							evaluation.expectedSessionIds,
							context.turns.map((turn) => turn.sessionId),
						),
						rendered: context.rendered,
						...(await answerAndJudge(
							models,
							evaluation,
							questionDate,
							context.rendered,
							params.env,
						)),
					}
					rows.push(row)
					await appendFile(params.outputPath, `${JSON.stringify(row)}\n`)
				}
			}
		}
	} finally {
		await manager.close()
	}
	return ARMS.map((arm) => {
		const armRows = rows.filter((row) => row.arm === arm)
		const recalls = (key: "turnRecall" | "sessionRecall") =>
			mean(armRows.flatMap((row) => row[key] ?? []))
		return {
			arm,
			questions: armRows.length,
			judged: armRows.filter((row) => row.correct !== null).length,
			correct: armRows.filter((row) => row.correct === true).length,
			errors: armRows.filter((row) => row.error).length,
			turnRecall: recalls("turnRecall"),
			sessionRecall: recalls("sessionRecall"),
			meanTokens: mean(armRows.map((row) => row.tokens)) ?? 0,
		}
	})
}
