import { describe, expect, it } from "vitest"
import { hashOperationRunConfiguration } from "../../packages/memory-engine/src/mongodb-operation-accounting.js"
import { runE2eQa } from "../mongodb-e2e-qa.js"
import {
	type Call,
	heronCase,
	recordingProvider,
} from "../mongodb-e2e-qa-reader-budget.fixture.js"
import { benchmarkAnswerTemperatureError } from "../run-benchmark.js"
import { resolveBenchmarkAnswerTemperature } from "./benchmark-answer-provider.js"
import { resolveJudgedAnswerSetup } from "./benchmark-answer-quality.js"
import { benchmarkArmConfiguration } from "./benchmark-arms.js"
import { producedRunConfiguration } from "./benchmark-run-configuration.fixture.js"

// MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: unset keeps the custom harness's
// history (no temperature, provider default); a set value goes on every
// answer call, never on judge calls, and is part of the run identity.

const isJudgeCall = (call: Call) =>
	call.messages.find((m) => m.role === "user")?.content.includes("GOLD ANSWER:")

async function requests(answerTemperature?: number) {
	const { provider, calls } = recordingProvider([])
	await runE2eQa({
		provider,
		model: "fixture-answer-model",
		answerModel: "fixture-answer-model",
		judgeModel: "fixture-judge-model",
		...(answerTemperature === undefined ? {} : { answerTemperature }),
		cases: [heronCase()],
		protocol: "custom-v4",
	})
	return {
		answers: calls.filter((call) => !isJudgeCall(call)),
		judges: calls.filter(isJudgeCall),
	}
}

describe("benchmark answer temperature", () => {
	it.each([
		[undefined, undefined],
		["", undefined],
		["1", 1],
		["1.0", 1],
		[" 0 ", 0],
		["0.7", 0.7],
		["2", 2],
	])("reads %j as %j", (raw, expected) => {
		expect(
			resolveBenchmarkAnswerTemperature({
				MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: raw,
			}),
		).toBe(expected)
	})

	it.each([
		"2.5",
		"-1",
		"abc",
		"1e0",
		"NaN",
		"Infinity",
		".5",
		"1.",
	])("refuses %j", (raw) => {
		expect(() =>
			resolveBenchmarkAnswerTemperature({
				MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: raw,
			}),
		).toThrow("must be a decimal from 0 to 2")
	})

	it("sends no temperature when unset, as before", async () => {
		const { answers, judges } = await requests()
		expect(answers).toHaveLength(1)
		expect("temperature" in (answers[0] as object)).toBe(false)
		expect(judges.every((call) => !("temperature" in call))).toBe(true)
	})

	it("sends the set temperature on the answer call only", async () => {
		const unset = await requests()
		const set = await requests(1)
		expect(set.answers[0]?.temperature).toBe(1)
		const { temperature: _, ...rest } = set.answers[0] as Call
		expect(rest).toEqual(unset.answers[0])
		expect(set.judges).toEqual(unset.judges)
	})

	it("carries the env value into the judged-answer setup", () => {
		const env = {
			MEMONGO_BENCHMARK_ANSWER_API_KEY: "fixture-key",
			MEMONGO_BENCHMARK_ANSWER_BASE_URL: "https://answer.invalid/v1",
			MEMONGO_BENCHMARK_ANSWER_MODEL: "fixture-answer-model",
			MEMONGO_BENCHMARK_JUDGE_MODEL: "fixture-judge-model",
		}
		const unset = resolveJudgedAnswerSetup(env)
		const set = resolveJudgedAnswerSetup({
			...env,
			MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: "1.0",
		})
		expect("answerTemperature" in unset).toBe(false)
		expect("answerTemperature" in set && set.answerTemperature).toBe(1)
	})

	it("refuses bad values and the durable protocols before the run starts", () => {
		expect(benchmarkAnswerTemperatureError({})).toBeNull()
		expect(
			benchmarkAnswerTemperatureError({
				MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: "1.0",
			}),
		).toBeNull()
		expect(
			benchmarkAnswerTemperatureError({
				MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: "3",
			}),
		).toContain("must be a decimal from 0 to 2")
		for (const protocol of ["official", "custom-judge"]) {
			expect(
				benchmarkAnswerTemperatureError({
					MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: "1.0",
					MEMONGO_BENCHMARK_QA_PROTOCOL: protocol,
				}),
			).toContain("applies to the custom harness protocols only")
		}
	})

	it("records the raw value and gives each value its own identity", () => {
		const unset = producedRunConfiguration()
		const set = producedRunConfiguration({
			MEMONGO_BENCHMARK_ANSWER_TEMPERATURE: "1.0",
		})
		const settings = set.configuration.settings as Record<string, unknown>
		expect(settings["env.MEMONGO_BENCHMARK_ANSWER_TEMPERATURE"]).toBe("1.0")
		expect(
			(unset.configuration.settings as Record<string, unknown>)[
				"env.MEMONGO_BENCHMARK_ANSWER_TEMPERATURE"
			],
		).toBeNull()
		expect(set.configurationHash).toBe(
			hashOperationRunConfiguration(set.configuration),
		)
		expect(set.configurationHash).not.toBe(unset.configurationHash)
		const arm = {
			name: "v4r",
			protocol: "custom-v4" as const,
			sessionTurnRecall: true,
		}
		expect(
			benchmarkArmConfiguration(set.configuration, arm).configurationHash,
		).not.toBe(
			benchmarkArmConfiguration(unset.configuration, arm).configurationHash,
		)
	})
})
