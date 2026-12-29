import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { question } from "./longmemeval-admission.fixture.js"
import {
	type AnswerRow,
	readAnswerRows,
	runAnswers,
} from "./longmemeval-answers.js"
import {
	buildAnswerReport,
	DEEPSEEK_DISCLAIMER,
} from "./longmemeval-answers-report.js"

type Sent = { url: string; auth: string | undefined; body: any }
type Reply = { status?: number; headers?: Record<string, string>; body: any }

let dir = ""
let server: Server
let sent: Sent[] = []
let reply: (request: Sent) => Reply

const completion = (content: string, finish = "stop"): Reply => ({
	body: {
		model: "served-model",
		choices: [{ finish_reason: finish, message: { content } }],
		usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 },
	},
})
const isJudge = (request: Sent) => request.body.max_tokens === 10
const promptOf = (request: Sent) =>
	request.body.messages.map((m: { content: string }) => m.content).join("\n")
const answers = () => sent.filter((request) => !isJudge(request))
const judges = () => sent.filter(isJudge)

const QUESTIONS = ["q1", "q2_abs"].map((id) =>
	question(id, {
		question_date: "2023/05/30 (Tue) 23:40",
		haystack_session_ids: [`answer_${id}`, `other_${id}`],
		haystack_dates: ["2023/05/09 (Tue) 10:00", "2023/05/01 (Mon) 10:00"],
		haystack_sessions: [
			[
				{ role: "user", content: `late fact ${id}`, has_answer: true },
				{ role: "assistant", content: "noted" },
			],
			[{ role: "user", content: `early fact ${id}` }],
		],
	}),
)

const contexts = QUESTIONS.flatMap((q: any) =>
	["bundle", "vector"].map((arm) => ({
		questionId: q.question_id,
		arm,
		questionType: q.question_type,
		question: q.question,
		questionDate: q.question_date,
		goldAnswer: q.answer,
		rendered: `${arm} text ${q.question_id}`,
	})),
)

const rowsOnDisk = async () => [
	...(await readAnswerRows(path.join(dir, "out.jsonl"))).values(),
]

const run = (extra: Partial<Parameters<typeof runAnswers>[0]> = {}) =>
	runAnswers({
		contextsPath: path.join(dir, "contexts.jsonl"),
		datasetPath: path.join(dir, "dataset.json"),
		outputPath: path.join(dir, "out.jsonl"),
		apiKey: "test-key",
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		concurrency: 3,
		requestsPerMinute: 60_000,
		retryDelayMs: 1,
		...extra,
	})

beforeEach(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "longmemeval-answers-"))
	sent = []
	reply = (request) =>
		completion(isJudge(request) ? "yes" : '{"answer":"the answer"}')
	await writeFile(path.join(dir, "dataset.json"), JSON.stringify(QUESTIONS))
	await writeFile(
		path.join(dir, "contexts.jsonl"),
		contexts.map((row) => JSON.stringify(row)).join("\n"),
	)
	server = createServer((req, res) => {
		let raw = ""
		req.on("data", (chunk) => {
			raw += chunk
		})
		req.on("end", () => {
			const request = {
				url: req.url!,
				auth: req.headers.authorization,
				body: JSON.parse(raw),
			}
			sent.push(request)
			const { status = 200, headers = {}, body } = reply(request)
			res.writeHead(status, { "content-type": "application/json", ...headers })
			res.end(JSON.stringify(body))
		})
	})
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
})

afterEach(async () => {
	await new Promise((done) => server.close(done))
	await rm(dir, { recursive: true, force: true })
})

describe("answering saved LongMemEval texts", () => {
	it("answers and grades every question for the three arms", async () => {
		await run()

		const rows = await rowsOnDisk()
		expect(rows.map((row) => `${row.questionId} ${row.arm}`).sort()).toEqual([
			"q1 bundle",
			"q1 history",
			"q1 vector",
			"q2_abs bundle",
			"q2_abs history",
			"q2_abs vector",
		])
		expect(rows.every((row) => row.correct === true)).toBe(true)
		expect(rows[0]).toMatchObject({
			answer: "the answer",
			model: "served-model",
			usage: [{ prompt_tokens: 100 }],
		})
		expect(answers()).toHaveLength(6)
		expect(judges()).toHaveLength(6)
	})

	it("sends every arm the same request apart from its context", async () => {
		await run()

		const shapes = new Set(
			answers()
				.filter((request) => promptOf(request).includes("What about q1?"))
				.map((request) =>
					JSON.stringify(request.body).replace(
						/<context>.*<\/context>/,
						"<context/>",
					),
				),
		)
		expect(shapes.size).toBe(1)
		expect(answers()[0]).toMatchObject({
			url: "/v1/chat/completions",
			auth: "Bearer test-key",
			body: {
				model: "deepseek/deepseek-v4.1-flash",
				reasoning_effort: "high",
				max_tokens: 32_768,
				response_format: { type: "json_object" },
			},
		})
		expect(judges()[0]!.body).toMatchObject({
			model: "deepseek/deepseek-v4.1-flash",
			reasoning_effort: "none",
			temperature: 0,
			max_tokens: 10,
		})
	})

	it("gives the history arm every session in date order, with no ids or evidence marks", async () => {
		await run()

		const history = answers().find((request) =>
			promptOf(request).includes("early fact q1"),
		)!
		const text = promptOf(history)
		expect(text.indexOf("early fact q1")).toBeLessThan(
			text.indexOf("late fact q1"),
		)
		expect(text).toContain("2023/05/01 (Mon) 10:00")
		expect(text).toContain("Assistant: noted")
		for (const request of answers()) {
			expect(promptOf(request)).not.toMatch(/answer_q|other_q|has_answer/)
		}
	})

	it("grades an empty answer as I don't know, by the abstention prompt when the question has no answer", async () => {
		reply = (request) => completion(isJudge(request) ? "yes" : '{"answer":""}')
		await run()

		expect(
			judges().every((request) => promptOf(request).includes("I don't know")),
		).toBe(true)
		expect(
			judges().filter((request) => promptOf(request).includes("unanswerable")),
		).toHaveLength(3)
	})

	it("resumes: finished rows are not paid for again, and a saved answer is only graded", async () => {
		reply = (request) =>
			isJudge(request)
				? { status: 401, body: { error: { message: "no" } } }
				: completion('{"answer":"first"}')
		await expect(run({ concurrency: 1 })).rejects.toThrow("401")
		const answered = answers().length

		sent = []
		reply = (request) =>
			completion(isJudge(request) ? "no" : '{"answer":"second"}')
		await run()
		expect(answers()).toHaveLength(6 - answered)
		expect(judges()).toHaveLength(6)

		sent = []
		await run()
		expect(sent).toHaveLength(0)
	})

	it("retries a refused call after the time the service names, and stops on a refused key", async () => {
		let refused = 0
		reply = (request) => {
			if (refused < 2) {
				refused++
				return {
					status: refused === 1 ? 429 : 503,
					headers: { "retry-after": "1" },
					body: { error: { message: "busy" } },
				}
			}
			return completion(isJudge(request) ? "yes" : '{"answer":"a"}')
		}
		const started = performance.now()
		await run({ concurrency: 1 })
		expect(performance.now() - started).toBeGreaterThan(2000)
		expect(await rowsOnDisk()).toHaveLength(6)

		await rm(path.join(dir, "out.jsonl"))
		sent = []
		reply = () => ({ status: 402, body: { error: { message: "empty" } } })
		await expect(run({ concurrency: 1 })).rejects.toThrow("402")
		expect(sent).toHaveLength(1)
	})

	it("counts a reply that stays unreadable after three tries as wrong, and asks a readable one once", async () => {
		reply = (request) => {
			if (isJudge(request)) return completion("yes")
			return promptOf(request).includes("bundle text q1")
				? completion('{"notes":[', "length")
				: completion('{"answer":"a"}')
		}
		await run()

		const cut = (await rowsOnDisk()).find(
			(row) => row.questionId === "q1" && row.arm === "bundle",
		)
		expect(cut).toMatchObject({ answer: null, correct: false, tries: 3 })
		expect(answers()).toHaveLength(3 + 5)
	})

	it("reads a grade by the official rule, and never takes an empty grader reply as a grade", async () => {
		reply = (request) =>
			completion(isJudge(request) ? "The answer is Yes." : '{"answer":"a"}')
		await run()
		expect((await rowsOnDisk()).every((row) => row.correct === true)).toBe(true)

		await rm(path.join(dir, "out.jsonl"))
		reply = (request) => completion(isJudge(request) ? "" : '{"answer":"a"}')
		const { done, failed } = await run()
		expect(done).toBe(0)
		expect(failed).toHaveLength(6)
		expect((await rowsOnDisk()).every((row) => row.correct === undefined)).toBe(
			true,
		)
	})

	it("retries a reply that holds no completion instead of counting it", async () => {
		let broken = 0
		reply = (request) =>
			broken++ < 4
				? { body: { error: { message: "upstream" } } }
				: completion(isJudge(request) ? "yes" : '{"answer":"a"}')
		await run({ concurrency: 1 })
		const rows = await rowsOnDisk()
		expect(rows.every((row) => row.correct && row.tries === 1)).toBe(true)
	})

	it("counts a refused question as wrong and goes on, but stops when refusals pile up", async () => {
		const refusal = {
			status: 400,
			body: { error: { message: "content filter" } },
		}
		reply = (request) => {
			if (isJudge(request)) return completion("yes")
			return promptOf(request).includes("bundle text q1")
				? refusal
				: completion('{"answer":"a"}')
		}
		await run()
		const rows = await rowsOnDisk()
		expect(rows.filter((row) => row.correct === false)).toMatchObject([
			{ questionId: "q1", arm: "bundle", answer: null },
		])
		expect(rows).toHaveLength(6)

		await rm(path.join(dir, "out.jsonl"))
		reply = () => refusal
		await expect(run()).rejects.toThrow("400")

		sent = []
		reply = (request) => completion(isJudge(request) ? "yes" : '{"answer":"a"}')
		await run()
		expect(answers()).toHaveLength(6)
		expect((await rowsOnDisk()).every((row) => row.correct)).toBe(true)
	})

	it("counts a refused grade as wrong and grades it again on the next run", async () => {
		const refusal = { status: 400, body: { error: { message: "say yes" } } }
		reply = (request) => {
			if (!isJudge(request))
				return completion(
					promptOf(request).includes("bundle text q1")
						? '{"answer":"odd"}'
						: '{"answer":"a"}',
				)
			return promptOf(request).includes("Response: odd")
				? refusal
				: completion("yes")
		}
		expect((await run()).done).toBe(6)
		expect((await rowsOnDisk()).filter((row) => !row.correct)).toMatchObject([
			{ questionId: "q1", arm: "bundle", answer: "odd", correct: false },
		])

		sent = []
		reply = () => completion("yes")
		await run()
		expect(answers()).toHaveLength(0)
		expect(judges()).toHaveLength(1)
		expect((await rowsOnDisk()).every((row) => row.correct)).toBe(true)
	})

	it("saves what every call used, unreadable tries and grades too", async () => {
		reply = (request) =>
			completion(isJudge(request) ? "yes" : "not json", "stop")
		await run({ questionIds: ["q1"] })
		expect((await rowsOnDisk())[0]).toMatchObject({
			usage: [
				{ prompt_tokens: 100 },
				{ prompt_tokens: 100 },
				{ prompt_tokens: 100 },
			],
			finishReason: "stop",
		})
		await rm(path.join(dir, "out.jsonl"))
		reply = (request) => completion(isJudge(request) ? "yes" : '{"answer":"a"}')
		await run({ questionIds: ["q1"] })
		expect((await rowsOnDisk())[0]).toMatchObject({
			judgeUsage: { prompt_tokens: 100 },
		})
	})

	it("stops paying when an answer cannot be saved", async () => {
		await expect(
			run({ concurrency: 1, outputPath: path.join(dir, "missing", "o.jsonl") }),
		).rejects.toThrow("ENOENT")
		expect(sent).toHaveLength(1)
	})

	it("keeps the key out of error text", async () => {
		reply = () => ({ status: 401, body: { error: "bad key test-key" } })
		await expect(run({ concurrency: 1 })).rejects.toThrow("bad key [key]")
	})

	it("answers only the questions asked for", async () => {
		await run({ questionIds: ["q1"] })
		expect(await rowsOnDisk()).toHaveLength(3)
	})
})

const row = (
	questionId: string,
	arm: AnswerRow["arm"],
	correct: boolean,
): AnswerRow =>
	({
		questionId,
		arm,
		questionType: "multi-session",
		answer: "a",
		correct,
	}) as AnswerRow

function verdicts(count: number, bundle: number, vector: number) {
	return Array.from({ length: count }, (_, i) => [
		row(`q${i}`, "bundle", i < bundle),
		row(`q${i}`, "vector", i < vector),
		row(`q${i}`, "history", i < vector),
	]).flat()
}

describe("the report", () => {
	it("gives the paired result on all questions and on the unused ones, and ends with the disclaimer", () => {
		const text = buildAnswerReport({
			rows: verdicts(20, 18, 10),
			questions: 20,
			usedIds: ["q0", "q1"],
		})
		expect(text).toContain("All questions (20)")
		expect(text).toContain("Not used while building (18)")
		// 8 wins, 0 losses: two-sided exact p = 2 / 2^8.
		expect(text).toContain("8 wins, 0 losses, p = 0.0078")
		expect(text).toContain("Memongo beats plain vector search")
		expect(text.trimEnd().endsWith(DEEPSEEK_DISCLAIMER)).toBe(true)
		expect(DEEPSEEK_DISCLAIMER).toMatch(/DeepSeek.*not from OpenAI/s)
	})

	it("says beats only below p 0.05 and when the unused questions agree", () => {
		const report = (rows: AnswerRow[], usedIds: string[]) =>
			buildAnswerReport({ rows, questions: 20, usedIds })
		expect(report(verdicts(20, 13, 10), [])).toContain(
			"Memongo ties with plain vector search",
		)
		expect(report(verdicts(20, 10, 18), [])).toContain(
			"Memongo loses to plain vector search",
		)
		const winners = Array.from({ length: 8 }, (_, i) => `q${10 + i}`)
		expect(report(verdicts(20, 18, 10), winners)).toContain(
			"Memongo ties with plain vector search",
		)
	})

	it("says beside every score that one model answered and graded, and that grades are provisional", () => {
		const text = buildAnswerReport({
			rows: [
				...verdicts(40, 40, 0).slice(3),
				...verdicts(1, 1, 0).map((r) => ({ ...r, judgeReply: "Well, yes" })),
			],
			questions: 40,
			usedIds: ["q0"],
		})
		expect(text.match(/same model answered and graded/g)).toHaveLength(3)
		expect(text).toContain("before the blind regrade")
		expect(text).toContain("p < 0.0001")
		expect(text).toContain(
			"Grades that were not a plain yes or no: Memongo 1, plain vector search 1, the whole history 1",
		)
	})

	it("refuses a report with no unused questions", () => {
		expect(() =>
			buildAnswerReport({
				rows: verdicts(2, 1, 1),
				questions: 2,
				usedIds: ["q0", "q1"],
			}),
		).toThrow("unused")
	})

	it("refuses to score an incomplete run", () => {
		expect(() =>
			buildAnswerReport({
				rows: verdicts(19, 10, 10),
				questions: 20,
				usedIds: [],
			}),
		).toThrow("57 of 60")
	})
})
