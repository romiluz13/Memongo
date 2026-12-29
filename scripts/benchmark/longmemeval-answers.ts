import { appendFile, readFile } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { stripFences } from "../mongodb-e2e-qa-answer-attempt.js"
import { E2E_QA_ABSTENTION_SENTENCE } from "../mongodb-e2e-qa.js"
import { V4_READER_CONTRACT } from "../mongodb-e2e-qa-calls.js"
import {
	renderDatedQuestionLine,
	roleLabeledText,
} from "./dated-answer-context.js"
import {
	buildOfficialAnscheckPrompt,
	isOfficialAbstentionQuestion,
} from "./longmemeval-official-qa.js"

export const OPENSCALE_BASE_URL = "https://api.openscale.so/v1"
export const DEEPSEEK_MODEL = "deepseek/deepseek-v4.1-flash"

export type Arm = "bundle" | "vector" | "history"

export const CONTENT_TRIES = 3
const TRANSPORT_TRIES = 8
// More refusals than this mean the request is wrong, not the questions.
const MAX_REFUSALS = 5
const REQUEST_TIMEOUT_MS = 600_000
const REFUSED = new Set([400, 413, 422])
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524])

type SavedContext = {
	questionId: string
	arm: Arm
	questionType: string
	question: string
	questionDate?: string
	goldAnswer: string
	rendered: string
}

type ChatResponse = {
	model: string
	choices?: Array<{
		finish_reason?: string
		message?: { content?: string | null }
	}>
	usage?: Record<string, unknown>
}

type Completion = {
	model: string
	content: string
	finishReason: string | undefined
	usage: Record<string, unknown> | undefined
	requestId: string | null
	ms: number
}

export type AnswerRow = {
	questionId: string
	arm: Arm
	questionType: string
	question: string
	goldAnswer: string
	/** Null when no try gave a readable answer, or the service refused. */
	answer: string | null
	reply: string
	tries: number
	model?: string
	finishReason?: string | undefined
	/** One entry per try. */
	usage: Array<Record<string, unknown> | undefined>
	requestId?: string | null
	ms?: number
	judgeReply?: string
	judgeModel?: string
	judgeUsage?: Record<string, unknown> | undefined
	/** Absent until graded. */
	correct?: boolean
}

type HistoryQuestion = {
	question_id: string
	haystack_dates: string[]
	haystack_sessions: Array<
		Array<{ role: "user" | "assistant"; content: string }>
	>
}

function historyText(question: HistoryQuestion): string {
	return question.haystack_sessions
		.map((turns, index) => ({ turns, date: question.haystack_dates[index]! }))
		.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
		.map(({ turns, date }) =>
			[
				`### Session of ${date}`,
				...turns.map((turn) => roleLabeledText(turn.content, turn.role)),
			].join("\n"),
		)
		.join("\n\n")
}

async function readRows<T>(file: string): Promise<T[]> {
	const text = await readFile(file, "utf8")
	return text
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line) as T)
}

const rowKey = (row: { questionId: string; arm: Arm }) =>
	`${row.questionId} ${row.arm}`

/** Counted as wrong because the service refused the question or the grade. */
const wasRefused = (row: AnswerRow) =>
	row.correct !== undefined &&
	(row.model === undefined ||
		(row.answer !== null && row.judgeModel === undefined))

/** The newest row of each question and arm; a graded row follows its answer. */
export async function readAnswerRows(
	file: string,
): Promise<Map<string, AnswerRow>> {
	const rows = await readRows<AnswerRow>(file).catch((error) => {
		if (error.code === "ENOENT") return []
		throw error
	})
	return new Map(rows.map((row) => [rowKey(row), row]))
}

function createClient(params: {
	apiKey: string
	baseUrl: string
	requestsPerMinute: number
	retryDelayMs: number
}) {
	let nextStart = 0
	const turn = async () => {
		const start = Math.max(Date.now(), nextStart)
		nextStart = start + 60_000 / params.requestsPerMinute
		await sleep(start - Date.now())
	}
	return async (body: Record<string, unknown>): Promise<Completion> => {
		for (let attempt = 1; ; attempt++) {
			await turn()
			const started = performance.now()
			let failure: string
			let waitMs = params.retryDelayMs * 2 ** (attempt - 1)
			try {
				const response = await fetch(`${params.baseUrl}/chat/completions`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${params.apiKey}`,
					},
					body: JSON.stringify({ model: DEEPSEEK_MODEL, ...body }),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				})
				if (response.ok) {
					const json = (await response.json()) as ChatResponse
					const choice = json.choices?.[0]
					if (!choice?.message) throw new Error("the reply has no completion")
					return {
						model: json.model,
						content: choice.message.content ?? "",
						finishReason: choice.finish_reason,
						usage: json.usage,
						requestId: response.headers.get("x-request-id"),
						ms: Math.round(performance.now() - started),
					}
				}
				failure = `HTTP ${response.status}: ${(await response.text()).slice(0, 300).replaceAll(params.apiKey, "[key]")}`
				if (REFUSED.has(response.status)) throw new Refusal(failure)
				if (!RETRYABLE.has(response.status)) throw new StopRun(failure)
				const named = Number(response.headers.get("retry-after"))
				if (named > 0) waitMs = Math.max(waitMs, named * 1000)
			} catch (error) {
				if (error instanceof StopRun || error instanceof Refusal) throw error
				failure = (error as Error).message
			}
			if (attempt === TRANSPORT_TRIES) throw new Error(failure)
			await sleep(waitMs * (1 + Math.random() / 4))
		}
	}
}

/** A failure that every later call would meet too. */
class StopRun extends Error {}

/** A refusal of this one request, for example by a content filter. */
class Refusal extends Error {}

type Ask = ReturnType<typeof createClient>

function readableAnswer(content: string): string | null {
	try {
		const { answer } = JSON.parse(stripFences(content))
		return typeof answer === "string" || typeof answer === "number"
			? String(answer).trim()
			: null
	} catch {
		return null
	}
}

async function answerContext(
	ask: Ask,
	context: SavedContext,
): Promise<AnswerRow> {
	const asked = {
		questionId: context.questionId,
		arm: context.arm,
		questionType: context.questionType,
		question: context.question,
		goldAnswer: context.goldAnswer,
	}
	const usage: AnswerRow["usage"] = []
	for (let tries = 1; ; tries++) {
		const completion = await ask({
			messages: [
				{ role: "system", content: V4_READER_CONTRACT.systemPrompt },
				{
					role: "user",
					content: [
						renderDatedQuestionLine(context.question, context.questionDate),
						"<context>",
						context.rendered,
						"</context>",
						V4_READER_CONTRACT.returnLine,
					].join("\n"),
				},
			],
			response_format: { type: "json_object" },
			reasoning_effort: "high",
			max_tokens: 32_768,
		}).catch((error) => {
			if (error instanceof Refusal) return error
			throw error
		})
		if (completion instanceof Refusal) {
			return {
				...asked,
				answer: null,
				reply: completion.message,
				tries,
				usage,
				correct: false,
			}
		}
		usage.push(completion.usage)
		const answer = readableAnswer(completion.content)
		if (answer === null && tries < CONTENT_TRIES) continue
		return {
			...asked,
			answer,
			reply: completion.content,
			tries,
			model: completion.model,
			finishReason: completion.finishReason,
			usage,
			requestId: completion.requestId,
			ms: completion.ms,
			...(answer === null ? { correct: false } : {}),
		}
	}
}

async function gradeRow(ask: Ask, row: AnswerRow): Promise<AnswerRow> {
	for (let tries = 1; ; tries++) {
		const completion = await ask({
			messages: [
				{
					role: "user",
					content: buildOfficialAnscheckPrompt({
						questionType: row.questionType,
						question: row.question,
						goldAnswer: row.goldAnswer,
						hypothesis: row.answer || E2E_QA_ABSTENTION_SENTENCE,
						abstention: isOfficialAbstentionQuestion(row.questionId),
					}),
				},
			],
			reasoning_effort: "none",
			temperature: 0,
			max_tokens: 10,
		}).catch((error) => {
			if (error instanceof Refusal) return error
			throw error
		})
		if (completion instanceof Refusal) {
			return { ...row, judgeReply: completion.message, correct: false }
		}
		if (!completion.content.trim()) {
			if (tries < CONTENT_TRIES) continue
			throw new Error("the grader's reply stayed empty")
		}
		return {
			...row,
			judgeReply: completion.content,
			judgeModel: completion.model,
			judgeUsage: completion.usage,
			// The official evaluator's rule.
			correct: completion.content.toLowerCase().includes("yes"),
		}
	}
}

/**
 * Answer and grade the texts a bundle run saved, plus the whole history as a
 * third arm. Each answer is saved before it is graded, so a run that stops
 * goes on where it was and no readable answer is asked for twice.
 */
export async function runAnswers(params: {
	contextsPath: string
	datasetPath: string
	outputPath: string
	apiKey: string
	baseUrl?: string
	questionIds?: string[]
	concurrency: number
	requestsPerMinute: number
	retryDelayMs?: number
}): Promise<{ done: number; failed: string[] }> {
	const wanted = params.questionIds && new Set(params.questionIds)
	const saved = (await readRows<SavedContext>(params.contextsPath)).filter(
		(context) => !wanted || wanted.has(context.questionId),
	)
	const histories = new Map(
		(
			JSON.parse(
				await readFile(params.datasetPath, "utf8"),
			) as HistoryQuestion[]
		).map((question) => [question.question_id, question]),
	)
	const contexts = saved.flatMap((context) =>
		context.arm === "vector"
			? [context, { ...context, arm: "history" as const }]
			: [context],
	)
	const rows = await readAnswerRows(params.outputPath)
	const queue = contexts.filter((context) => {
		const row = rows.get(rowKey(context))
		return row?.correct === undefined || wasRefused(row)
	})
	const ask = createClient({
		apiKey: params.apiKey,
		baseUrl: params.baseUrl ?? OPENSCALE_BASE_URL,
		requestsPerMinute: params.requestsPerMinute,
		retryDelayMs: params.retryDelayMs ?? 1000,
	})
	const save = async (row: AnswerRow) => {
		await appendFile(params.outputPath, `${JSON.stringify(row)}\n`).catch(
			(error) => {
				throw new StopRun(error.message)
			},
		)
		return row
	}
	const failed: string[] = []
	let refusals = 0
	let stop: Error | undefined
	const work = async () => {
		for (let next = queue.shift(); next && !stop; next = queue.shift()) {
			const key = rowKey(next)
			try {
				const context =
					next.arm === "history"
						? {
								...next,
								rendered: historyText(histories.get(next.questionId)!),
							}
						: next
				const answered = rows.get(key)
				const row = answered?.model
					? answered
					: await save(await answerContext(ask, context))
				const graded =
					row.answer === null ? row : await save(await gradeRow(ask, row))
				if (wasRefused(graded) && ++refusals > MAX_REFUSALS)
					stop = new Error(
						`the service keeps refusing: ${graded.judgeReply ?? graded.reply}`,
					)
			} catch (error) {
				if (error instanceof StopRun) stop = error
				else failed.push(`${key}: ${(error as Error).message}`)
			}
		}
	}
	await Promise.all(Array.from({ length: params.concurrency }, work))
	if (stop) throw stop
	const graded = await readAnswerRows(params.outputPath)
	return {
		done: contexts.filter(
			(context) => graded.get(rowKey(context))?.correct !== undefined,
		).length,
		failed,
	}
}
