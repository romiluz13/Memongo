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
	// once for coverage b02-keyed-v10 (the answer temperature key, unset), and
	// again when the Atlas outage fix raised the unset job-drain stall window
	// (600000 to 1200000 ms). The custom-v3 requests themselves are pinned by
	// the request snapshots.
	it("leaves custom-v3 manifests and their hashes unchanged", () => {
		const v3 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v3",
		})
		expect(v3.configurationHash).toBe(
			"b5071e44efc9ffe8968f65cc52ea0a3befde86eccf1996dc977503ba792aed87",
		)
		const run = producedRunConfiguration().configuration
		const arm = (name: string, sessionTurnRecall: boolean) =>
			benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v3",
				sessionTurnRecall,
			}).configurationHash
		expect(arm("v3", false)).toBe(
			"ee1808e792e220b9ae94bbd0bb5ecf6242450543d6dd8b5a858f7365c072b95e",
		)
		expect(arm("v3r", true)).toBe(
			"e654227552117334dc47a9bc0bba098b8bc1437f9a96fd20d774994aaddbf8e6",
		)
		expect(BENCHMARK_CONFIGURATION_COVERAGE).toBe("b02-keyed-v10")
	})
})

// custom-v5 widens the protocol value lists and changes only how a chosen
// abstention is rendered at run time: no settings key moves, so the marker
// stays and resume already refuses a changed executable.
describe("abstention render identity", () => {
	it("records a custom-v5 run manifest as covered, distinct from custom-v4", () => {
		const v4 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v4",
		})
		const v5 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v5",
		})
		const settings = v5.configuration.settings
		expect(settings["env.MEMONGO_BENCHMARK_QA_PROTOCOL"]).toBe("custom-v5")
		expect(hasCompleteConfigurationCoverage(settings)).toBe(true)
		expect(v5.configurationHash).not.toBe(v4.configurationHash)
	})

	it("records custom-v5 arm manifests as covered", () => {
		const run = producedRunConfiguration().configuration
		for (const sessionTurnRecall of [false, true]) {
			const arm = benchmarkArmConfiguration(run, {
				name: sessionTurnRecall ? "v5r" : "v5",
				protocol: "custom-v5",
				sessionTurnRecall,
			})
			expect(arm.configuration.settings.benchmarkArmQaProtocol).toBe(
				"custom-v5",
			)
			expect(hasCompleteConfigurationCoverage(arm.configuration.settings)).toBe(
				true,
			)
		}
	})

	// Hashes computed after custom-v5 widened the protocol value lists, with
	// coverage still b02-keyed-v10 and the custom-v3 pins above unchanged.
	it("pins the custom-v5 run and arm hashes", () => {
		const v5 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v5",
		})
		expect(v5.configurationHash).toBe(
			"fad0d57a6d93ee49f61ea5a9ef0b56be82c264a32cbc4009f1ddfcc8e527dc56",
		)
		const run = producedRunConfiguration().configuration
		const arm = (name: string, sessionTurnRecall: boolean) =>
			benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v5",
				sessionTurnRecall,
			}).configurationHash
		expect(arm("v5", false)).toBe(
			"e5971dc87a9aeaa3d696ec3d1f69a61cd5c365af316ab0a089b1e6d9a5a5489b",
		)
		expect(arm("v5r", true)).toBe(
			"d267dfb19e5af96b298abf15245c48093be8985c44b10db7123ebd751ab19f4e",
		)
		expect(BENCHMARK_CONFIGURATION_COVERAGE).toBe("b02-keyed-v10")
	})
})
