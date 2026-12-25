import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { question } from "./longmemeval-admission.fixture.js"

type FakeEvent = {
	eventId: string
	agentId: string
	sessionId: string
	role: string
	body: string
	timestamp: Date
	metadata: { benchmarkScenarioId: string; benchmarkTurnId: string }
}

const engine = vi.hoisted(() => ({
	events: [] as unknown[],
	operations: [] as string[],
	bundleCalls: [] as Array<Record<string, unknown>>,
	vectorStages: [] as unknown[],
}))

vi.mock("@memongo/memory-bridge", () => {
	const events = () => engine.events as FakeEvent[]
	const cursor = (rows: unknown[]) => ({ toArray: async () => rows })
	const collection = (name: string) => ({
		aggregate(pipeline: Array<Record<string, any>>) {
			engine.operations.push(`aggregate ${name}`)
			const search = pipeline[0]!.$vectorSearch
			if (search) {
				engine.vectorStages.push(search)
				// Ranked opposite to the order the turns were said.
				return cursor(
					events()
						.filter((e) => e.agentId === search.filter.agentId)
						.reverse()
						.map((e) => ({ eventId: e.eventId })),
				)
			}
			const groups = new Map<string, any>()
			for (const event of events()) {
				const group = groups.get(event.agentId) ?? {
					_id: {
						agentId: event.agentId,
						scenarioId: event.metadata.benchmarkScenarioId,
					},
					turnIds: [],
					latest: event.agentId,
				}
				group.turnIds.push(event.metadata.benchmarkTurnId)
				groups.set(event.agentId, group)
			}
			return cursor(
				[...groups.values()].sort((a, b) => b.latest.localeCompare(a.latest)),
			)
		},
		find(filter: { agentId: string }) {
			engine.operations.push(`find ${name}`)
			return cursor(events().filter((e) => e.agentId === filter.agentId))
		},
	})
	return {
		memongoBridgeGetManager: async () => ({
			db: { collection },
			prefix: "t_",
			config: {
				mongodb: { embeddingMode: "automated", numCandidates: 100 },
			},
			close: async () => {},
		}),
		memongoBridgeShutdown: async () => {},
		memongoBridgeBuildContextBundle: async (
			params: Record<string, unknown>,
		) => {
			engine.bundleCalls.push(params)
			const turns = events().filter(
				(e) => e.agentId === params.agentId && e.role === "user",
			)
			const rendered = `Conversation Evidence\n${turns
				.map((e) => `- ${e.body} "é 🚀\u2028" (events/${e.eventId})`)
				.join("\n")}`
			return {
				rendered,
				sections: [
					{ items: turns.map((e) => ({ path: `events/${e.eventId}` })) },
				],
				metadata: {
					tokenBudget: (params.tokenBudget as number) ?? 4000,
					estimatedTokensUsed: Math.ceil(rendered.length / 4),
				},
			}
		},
	}
})

import { main } from "../run-benchmark.js"
import { LONGMEMEVAL_RELEASE_V2 } from "./benchmark-quality-contracts.js"
import { loadBenchmarkDataset } from "./mongodb-benchmark-dataset.js"

const JUDGE_URL = "http://93.184.216.34/v1"
let dir = ""
let server: Server
let requests: Array<{ url: string; body: any }> = []
let refuse: (url: string) => boolean = () => false

// The rows ingest stores: the loader's turns with their replay metadata.
async function eventsFor(questions: unknown[]): Promise<FakeEvent[]> {
	const file = path.join(dir, "loaded.json")
	await writeFile(file, JSON.stringify(questions))
	const dataset = await loadBenchmarkDataset(file, { allowedRoots: [dir] })
	return dataset.scenarios!.flatMap((scenario) =>
		scenario.conversations.flatMap((conversation, c) =>
			conversation.turns.map((turn, t) => ({
				eventId: `${scenario.scenarioId}-e${c}-${t}`,
				agentId: `agent-${scenario.scenarioId}`,
				sessionId: conversation.sessionId!,
				role: turn.role,
				body: turn.body,
				timestamp: new Date("2023-05-01T10:00:00.000Z"),
				metadata: {
					benchmarkScenarioId: scenario.scenarioId,
					benchmarkTurnId: turn.metadata!.benchmarkTurnId as string,
				},
			})),
		),
	)
}

const QUESTIONS = ["q1", "q2"].map((id) =>
	question(id, {
		question_date: "2023/05/30 (Tue) 23:40",
		haystack_dates: ["2023/05/01 (Mon) 10:00"],
	}),
)

async function run(extra: string[] = []) {
	const questionsPath = path.join(dir, "questions.json")
	const out = await mkdtemp(path.join(dir, "run-"))
	await writeFile(questionsPath, JSON.stringify(QUESTIONS))
	await main(
		[
			"--bundle",
			"--search-only",
			"--questions",
			questionsPath,
			"--checkpoint",
			path.join(out, "run.json"),
			...extra,
		],
		{
			readDatasetDigest: async () => LONGMEMEVAL_RELEASE_V2.datasetSha256,
			assertQuestionsSubset: async () => {},
		},
	)
	const [file] = await readdir(out)
	const text = await readFile(path.join(out, file!), "utf8")
	return text
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
}

beforeEach(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "longmemeval-bundle-"))
	engine.events = await eventsFor(QUESTIONS)
	engine.operations = []
	engine.bundleCalls = []
	engine.vectorStages = []
	requests = []
	refuse = () => false
	server = createServer((request, response) => {
		let raw = ""
		request.on("data", (chunk) => {
			raw += chunk
		})
		request.on("end", () => {
			const body = JSON.parse(raw)
			requests.push({ url: request.url!, body })
			if (refuse(request.url!)) {
				response.statusCode = 400
				response.end("{}")
				return
			}
			const content = body.response_format
				? '{"notes":[],"reasoning":"r","answer":"blue"}'
				: "yes"
			response.setHeader("content-type", "application/json")
			response.end(
				JSON.stringify({
					choices: [{ message: { content }, finish_reason: "stop" }],
				}),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const stub = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	// The judge settings refuse private hosts, so the stub serves it behind a
	// public address.
	const realFetch = globalThis.fetch
	vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
		realFetch(String(url).replace("http://93.184.216.34", stub), init),
	)
	vi.stubEnv("MEMONGO_MONGODB_URI", "mongodb://127.0.0.1:1/fake")
	vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_API_KEY", "stub-key")
	vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_BASE_URL", `${stub}/v1beta/openai/`)
	vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_MODEL", "gemini-stub")
	vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_ALLOW_PRIVATE_NETWORK", "true")
	vi.stubEnv("MEMONGO_BENCHMARK_JUDGE_API_KEY", "stub-key")
	vi.stubEnv("MEMONGO_BENCHMARK_JUDGE_BASE_URL", JUDGE_URL)
	vi.stubEnv("MEMONGO_BENCHMARK_JUDGE_MODEL", "judge-stub")
	vi.stubEnv("MEMONGO_BENCHMARK_QA_PROTOCOL", "")
	vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_TEMPERATURE", "")
	vi.spyOn(console, "log").mockImplementation(() => {})
	vi.spyOn(console, "error").mockImplementation(() => {})
	vi.spyOn(process, "exit").mockImplementation((code) => {
		throw new Error(`exit ${code}`)
	})
})

afterEach(async () => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	server.closeAllConnections()
	await new Promise((resolve) => server.close(resolve))
	await rm(dir, { recursive: true, force: true })
})

const errors = () => vi.mocked(console.error).mock.calls.flat().join("\n")
const readerRequests = () => requests.filter((r) => r.body.response_format)

describe("LongMemEval bundle mode", () => {
	it("gives the reader exactly the rendered text of the default bundle call", async () => {
		const rows = await run()

		expect(engine.bundleCalls[0]).toEqual({
			agentId: "agent-q1",
			query: "What about q1?",
			kbAgentRefAllowed: true,
		})
		const user = readerRequests()[0]!.body.messages[1].content as string
		const context = user.slice(
			user.indexOf("<context>\n") + "<context>\n".length,
			user.indexOf("\n</context>"),
		)
		expect(context).toBe(
			'Conversation Evidence\n- fact for q1 "é 🚀\u2028" (events/q1-e0-0)',
		)
		expect(user).toContain(
			"QUESTION (asked on 2023/05/30 (Tue) 23:40): What about q1?",
		)
		expect(readerRequests()[0]!.url).toBe("/v1beta/openai/chat/completions")
		expect(rows[0]).toMatchObject({ arm: "bundle", rendered: context })
	})

	it("passes the token budget option to the bundle call", async () => {
		await run(["--token-budget", "3000"])

		expect(engine.bundleCalls[0]).toEqual({
			agentId: "agent-q1",
			query: "What about q1?",
			kbAgentRefAllowed: true,
			tokenBudget: 3000,
		})
	})

	it("saves each question's text, token count, answer and judge reply", async () => {
		const [row] = await run()

		const rendered =
			'Conversation Evidence\n- fact for q1 "é 🚀\u2028" (events/q1-e0-0)'
		expect(row).toMatchObject({
			questionId: "q1",
			questionType: "single-session-user",
			question: "What about q1?",
			questionDate: "2023/05/30 (Tue) 23:40",
			goldAnswer: "answer q1",
			tokenBudget: 4000,
			tokens: Math.ceil(rendered.length / 4),
			rendered,
			answer: "blue",
			judgeReply: "yes",
			correct: true,
		})
		const judge = requests.find((r) => !r.body.response_format)!
		expect(judge.url).toBe("/v1/chat/completions")
		expect(judge.body.model).toBe("judge-stub")
		expect(judge.body.messages[0].content).toContain(
			"Correct Answer: answer q1",
		)
		expect(judge.body.messages[0].content).toContain("Model Response: blue")
	})

	it("keeps the text when no model is configured", async () => {
		vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_API_KEY", "")
		vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_BASE_URL", "")
		vi.stubEnv("MEMONGO_BENCHMARK_ANSWER_MODEL", "")
		vi.stubEnv("MEMONGO_ENRICHMENT_API_KEY", "")
		vi.stubEnv("MEMONGO_BENCHMARK_JUDGE_API_KEY", "")

		const [row] = await run()

		expect(row.rendered).toContain("fact for q1")
		expect(row).toMatchObject({ answer: null, judgeReply: null, correct: null })
		expect(requests).toEqual([])
	})

	it("keeps the answer when the judge call fails", async () => {
		vi.stubEnv("MEMONGO_BENCHMARK_JUDGE_BASE_URL", "http://93.184.216.34/down")
		vi.stubEnv("MEMONGO_LLM_ENRICHMENT_MAX_RETRIES", "0")
		refuse = (url) => url.startsWith("/down")

		const [row] = await run()

		expect(row).toMatchObject({
			answer: "blue",
			judgeReply: null,
			correct: null,
		})
		expect(row.error).toMatch(/judge/i)
	})

	it("refuses a judge that is the answer model", async () => {
		vi.stubEnv("MEMONGO_BENCHMARK_JUDGE_MODEL", "gemini-stub")

		await expect(run()).rejects.toThrow("exit 1")
		expect(errors()).toContain("judge model distinct")
		expect(requests).toEqual([])
	})

	it("only reads the loaded data", async () => {
		await run()

		expect(engine.operations.length).toBeGreaterThan(0)
		for (const operation of engine.operations) {
			expect(operation).toMatch(/^(aggregate|find) t_events$/)
		}
	})

	it.each([
		["not loaded", (e: FakeEvent) => e.agentId !== "agent-q2"],
		["partly loaded", (e: FakeEvent) => e.eventId !== "q2-e0-1"],
	])("fails before any model call when a question is %s", async (_, keep) => {
		engine.events = (engine.events as FakeEvent[]).filter(keep)

		await expect(run()).rejects.toThrow("exit 1")

		expect(errors()).toContain("q2")
		expect(errors()).not.toContain("q1,")
		expect(engine.bundleCalls).toEqual([])
		expect(requests).toEqual([])
	})

	it("reads the newest complete load of a question", async () => {
		const events = engine.events as FakeEvent[]
		const reload = events
			.filter((e) => e.agentId === "agent-q1")
			.map((e) => ({ ...e, agentId: "agent-q1-newer" }))
		engine.events = [...events, ...reload, { ...reload[0]!, agentId: "z-part" }]

		await run()

		expect(engine.bundleCalls[0]!.agentId).toBe("agent-q1-newer")
	})

	it("repeats to identical saved rows", async () => {
		expect(await run()).toEqual(await run())
	})

	it("runs a plain vector search over the same turns and scores both arms alike", async () => {
		const rows = await run()

		expect(rows.map((r) => `${r.questionId}:${r.arm}`)).toEqual([
			"q1:bundle",
			"q1:vector",
			"q2:bundle",
			"q2:vector",
		])
		expect(engine.vectorStages[0]).toMatchObject({
			index: "t_events_vector",
			path: "body",
			query: { text: "What about q1?" },
			filter: { agentId: "agent-q1" },
			exact: true,
			limit: 50,
		})
		const text =
			"[2023-05-01T10:00:00.000Z] Assistant: noted\n[2023-05-01T10:00:00.000Z] User: fact for q1"
		expect(readerRequests()[1]!.body.messages[1].content).toContain(
			`<context>\n${text}\n</context>`,
		)
		const [bundle, vector] = rows
		expect(bundle.turnIds).toHaveLength(1)
		expect(vector.turnIds).toEqual([
			expect.stringMatching(/turn_2$/),
			bundle.turnIds[0],
		])
		for (const row of [bundle, vector]) {
			expect(row).toMatchObject({
				expectedTurnIds: bundle.turnIds,
				turnRecall: 1,
				sessionRecall: 1,
				tokenBudget: 4000,
				answer: "blue",
				judgeReply: "yes",
				correct: true,
			})
		}
		expect(vector).toMatchObject({
			rendered: text,
			tokens: Math.ceil(text.length / 4),
		})
	})

	it("holds the vector text to the bundle's token budget", async () => {
		const [, vector] = await run(["--token-budget", "12"])

		expect(vector).toMatchObject({
			rendered: "[2023-05-01T10:00:00.000Z] Assistant: noted",
			tokenBudget: 12,
			tokens: 11,
			turnRecall: 0,
		})
	})

	it("prints accuracy and evidence recall for each arm", async () => {
		await run()

		const printed = vi.mocked(console.log).mock.calls.flat().join("\n")
		expect(printed).toMatch(/bundle +: correct 2\/2 {2}turn recall 1\.0000/)
		expect(printed).toMatch(/vector +: correct 2\/2 {2}turn recall 1\.0000/)
	})
})
