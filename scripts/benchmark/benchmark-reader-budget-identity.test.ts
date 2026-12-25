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
		for (const name of ["v4", "v4r"]) {
			const arm = benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v4",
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
	// (600000 to 1200000 ms), and for b02-keyed-v11 (the benchmark-only modes
	// removed), and for b02-keyed-v12 (the temporal-coverage keys removed). The
	// custom-v3 requests themselves are pinned by the request snapshots.
	it("leaves custom-v3 manifests and their hashes unchanged", () => {
		const v3 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v3",
		})
		expect(v3.configurationHash).toBe(
			"8812dcc313f8ce1598298e6350043f7fcff5439727ee654049d7bc3e2044ec71",
		)
		const run = producedRunConfiguration().configuration
		const arm = (name: string) =>
			benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v3",
			}).configurationHash
		expect(arm("v3")).toBe(
			"b1b53791a1d912ed89658e5a77a9223b4706ab3992d588d90d4f7f6fe33cc0fd",
		)
		expect(arm("v3r")).toBe(
			"7c65be1e897f81f5f79eda0885ccd5fc6806b7de9b77ba9e1459e14941983ea8",
		)
		expect(BENCHMARK_CONFIGURATION_COVERAGE).toBe("b02-keyed-v12")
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
		for (const name of ["v5", "v5r"]) {
			const arm = benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v5",
			})
			expect(arm.configuration.settings.benchmarkArmQaProtocol).toBe(
				"custom-v5",
			)
			expect(hasCompleteConfigurationCoverage(arm.configuration.settings)).toBe(
				true,
			)
		}
	})

	// Hashes computed after custom-v5 widened the protocol value lists, then
	// recomputed with the custom-v3 pins above for b02-keyed-v11 and v12.
	it("pins the custom-v5 run and arm hashes", () => {
		const v5 = producedRunConfiguration({
			MEMONGO_BENCHMARK_QA_PROTOCOL: "custom-v5",
		})
		expect(v5.configurationHash).toBe(
			"fecd40b5804ea447d33d2a81eeed9b30d9bc7820c795212fa1c2e9094eef1374",
		)
		const run = producedRunConfiguration().configuration
		const arm = (name: string) =>
			benchmarkArmConfiguration(run, {
				name,
				protocol: "custom-v5",
			}).configurationHash
		expect(arm("v5")).toBe(
			"740f0a2aaab4d790c356e632982c73946846d039da77c95fb976b0ee6db178fa",
		)
		expect(arm("v5r")).toBe(
			"319636543083b646fa922b2fe144daa70347dbff7776b19d364591e930f5a507",
		)
		expect(BENCHMARK_CONFIGURATION_COVERAGE).toBe("b02-keyed-v12")
	})
})
