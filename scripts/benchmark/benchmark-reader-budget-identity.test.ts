import { describe, expect, it } from "vitest"
import {
	BENCHMARK_CONFIGURATION_COVERAGE,
	hasCompleteConfigurationCoverage,
} from "./benchmark-run-configuration-schema.js"
import { benchmarkArmConfiguration } from "./benchmark-arms.js"
import { producedRunConfiguration } from "./benchmark-run-configuration.fixture.js"

// D: custom-v3 changes what reaches the answerer, so the protocol value,
// the frozen reader budget and its tokenizer are part of the run identity.

describe("reader budget identity", () => {
	it("records custom-v3 as covered, distinct from custom-v2", () => {
		const v2 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v2",
		})
		const v3 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v3",
		})
		const settings = v3.configuration.settings
		expect(settings["env.MEMONGO_BENCHMARK_QA_PROTOCOL"]).toBe("custom-v3")
		expect(hasCompleteConfigurationCoverage(settings)).toBe(true)
		expect(v3.configurationHash).not.toBe(v2.configurationHash)
	})

	it("records the frozen budget and the tokenizer that estimates it", () => {
		const settings = producedRunConfiguration().configuration.settings
		expect(settings.readerBudgetEstimatedTokens).toBe(16_000)
		expect(settings.readerBudgetTokenizer).toBe("js-tiktoken@1.0.21/o200k_base")
		expect(hasCompleteConfigurationCoverage(settings)).toBe(true)
		const { readerBudgetTokenizer: _, ...withoutTokenizer } = settings
		expect(hasCompleteConfigurationCoverage(withoutTokenizer)).toBe(false)
	})

	it("moves coverage past b02-keyed-v6 so an older manifest does not resume", () => {
		expect(BENCHMARK_CONFIGURATION_COVERAGE).not.toBe("b02-keyed-v6")
	})
})

// custom-v4 widens the protocol value lists and adds no key, so the
// coverage marker stays; resume already refuses a changed executable.
describe("reader contract identity", () => {
	it("records a custom-v4 run manifest as covered, distinct from custom-v3", () => {
		const v3 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v3",
		})
		const v4 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v4",
		})
		const settings = v4.configuration.settings
		expect(settings["env.MEMONGO_BENCHMARK_QA_PROTOCOL"]).toBe("custom-v4")
		expect(hasCompleteConfigurationCoverage(settings)).toBe(true)
		expect(v4.configurationHash).not.toBe(v3.configurationHash)
	})

	it("records custom-v4 arm manifests as covered", () => {
		const run = producedRunConfiguration().configuration
		for (const sessionTurnRecall of [false, true]) {
			const arm = benchmarkArmConfiguration(run, {
				name: sessionTurnRecall ? "v4r" : "v4",
				protocol: "custom-v4",
				sessionTurnRecall,
			})
			expect(arm.configuration.settings.benchmarkArmQaProtocol).toBe(
				"custom-v4",
			)
			expect(hasCompleteConfigurationCoverage(arm.configuration.settings)).toBe(
				true,
			)
		}
	})

	// Hashes computed at 2ab6bdc4af, before custom-v4 existed, then recomputed
	// once for coverage b02-keyed-v10 (the answer temperature key, unset). The
	// custom-v3 requests themselves are pinned by the request snapshots.
	it("leaves custom-v3 manifests and their hashes unchanged", () => {
		const v3 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v3",
		})
		expect(v3.configurationHash).toBe(
			"72812ed7661efd0a8be0ef5e0bcdc677ee445507b2766e00714c9fc3de71870d",
		)
		const run = producedRunConfiguration().configuration
		const arm = (name: string, sessionTurnRecall: boolean) =>
			benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v3",
				sessionTurnRecall,
			}).configurationHash
		expect(arm("v3", false)).toBe(
			"c86efdeb0a51cb7de1806ebb570b463dadbc0b447eae7670abaef4a9fcd35958",
		)
		expect(arm("v3r", true)).toBe(
			"28977b7aa7491b8ba88fd16e6cc7af865e5a65d18c89b5906d036c5712993aca",
		)
		expect(BENCHMARK_CONFIGURATION_COVERAGE).toBe("b02-keyed-v10")
	})
})
