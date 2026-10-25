import { describe, expect, it } from "vitest"
import type { EnrichmentProvider } from "../packages/memory-engine/src/mongodb-llm-enrichment.js"
import { runE2eQa } from "./mongodb-e2e-qa.js"
import { type Call, heronCase } from "./mongodb-e2e-qa-reader-budget.fixture.js"

// custom-v5: custom-v4's reader contract, requests and judge calls, with
// the harness rendering a chosen abstention (an empty answer with no
// failure) as the fixed sentence "I don't know". Fictional strings only.

function scriptedProvider(answers: string[]) {
	const calls: Call[] = []
	let index = 0
	const provider: EnrichmentProvider = {
		name: "scripted",
		chatCompletion: async (call: Call) => {
			calls.push(structuredClone(call))
			const user = call.messages.find((m) => m.role === "user")?.content ?? ""
			if (user.includes("GOLD ANSWER:")) {
				return {
					content: JSON.stringify({ correct: true, rationale: "fixture" }),
					responseMeta: { shape: "ok", finishReason: "stop" },
				}
			}
			const content = answers[index++] ?? '{"answer":"Quillmarsh"}'
			return {
				content,
				responseMeta: { shape: "ok", finishReason: "stop" },
			}
		},
	}
	return { provider, calls }
}

const isJudgeCall = (call: Call) =>
	call.messages.find((m) => m.role === "user")?.content.includes("GOLD ANSWER:")

async function runCase(testCase: ReturnType<typeof heronCase>, answer: string) {
	const { provider, calls } = scriptedProvider([answer])
	const envelope = await runE2eQa({
		provider,
		model: "fixture-answer-model",
		answerModel: "fixture-answer-model",
		judgeModel: "fixture-judge-model",
		cases: [testCase],
		protocol: "custom-v5",
	})
	return {
		result: envelope.caseResults[0],
		judges: calls.filter(isJudgeCall),
	}
}

describe("custom-v5 abstention render", () => {
	it("renders a chosen abstention as the fixed sentence and grades it correct", async () => {
		const { result } = await runCase(
			heronCase({
				caseId: "abstain",
				question: "What is the fictional secret?",
				goldAnswer: "",
				abstention: true,
			}),
			'{"answer":""}',
		)
		expect(result?.candidateAnswer).toBe("I don't know")
		expect(result?.correct).toBe(true)
		expect(result?.answerAttempt?.status).toBe("empty-answer")
	})

	it("renders an answerable empty answer and still sends it to the judge", async () => {
		const { result, judges } = await runCase(heronCase(), '{"answer":""}')
		expect(result?.candidateAnswer).toBe("I don't know")
		expect(result?.answerAttempt?.status).toBe("empty-answer")
		expect(judges).toHaveLength(1)
		expect(
			judges[0]?.messages.find((m) => m.role === "user")?.content,
		).toContain("CANDIDATE ANSWER: I don't know")
	})

	it("keeps a failed answer empty; a failure is never rendered", async () => {
		const { result, judges } = await runCase(heronCase(), "not json")
		expect(result?.candidateAnswer).toBe("")
		expect(result?.error).toBeTruthy()
		expect(result?.answerAttempt?.status).not.toBe("empty-answer")
		expect(judges).toHaveLength(0)
	})

	it("passes a model-written sentence through unchanged", async () => {
		const { result } = await runCase(heronCase(), '{"answer":"I don\'t know"}')
		expect(result?.candidateAnswer).toBe("I don't know")
		expect(result?.answerAttempt?.status).toBe("answer")
	})
})

describe("custom-v5 request parity", () => {
	const decoy = heronCase({
		caseId: "wren",
		question: "Which reeds are tall?",
		goldAnswer: "Brindlewick",
	})

	it("sends the same answer and judge requests as custom-v4 and reports judgeVersion v5", async () => {
		const judged = async (protocol: "custom-v4" | "custom-v5") => {
			const { provider, calls } = scriptedProvider([])
			const envelope = await runE2eQa({
				provider,
				model: "fixture-answer-model",
				answerModel: "fixture-answer-model",
				judgeModel: "fixture-judge-model",
				cases: [heronCase(), decoy],
				protocol,
			})
			return {
				envelope,
				answers: calls.filter((call) => !isJudgeCall(call)),
				judges: calls.filter(isJudgeCall),
			}
		}
		const v4 = await judged("custom-v4")
		const v5 = await judged("custom-v5")
		expect(v5.answers).toEqual(v4.answers)
		expect(v5.judges).toEqual(v4.judges)
		expect(v4.envelope.judgeVersion).toBe("v4")
		expect(v5.envelope.judgeVersion).toBe("v5")
	})
})
