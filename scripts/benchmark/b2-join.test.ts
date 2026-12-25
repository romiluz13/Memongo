import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	type RunQuestionMetrics,
	b2FlipRate,
	joinB2Runs,
	main,
	readB2RunArtifacts,
} from "./b2-join.js"

function run(
	entries: Array<{
		id: string
		r10?: number
		r50?: number
		turnR10?: number
		verdict?: string | null
		type?: string
	}>,
): Map<string, RunQuestionMetrics> {
	return new Map(
		entries.map((entry) => [
			entry.id,
			{
				questionId: entry.id,
				questionType: entry.type ?? "knowledge-update",
				recallAnyAt10: entry.r10,
				recallAnyAt50: entry.r50,
				turnRecallAnyAt10: entry.turnR10,
				verdict: entry.verdict,
			},
		]),
	)
}

describe("joinB2Runs (tightened noise rule)", () => {
	it("reports net Q flips at the 3-question threshold descriptively, never as a verdict", () => {
		const a = run([
			{ id: "q1", r10: 1, verdict: "no" },
			{ id: "q2", r10: 1, verdict: "no" },
			{ id: "q3", r10: 0, verdict: "no" },
			{ id: "q4", r10: 1, verdict: "yes" },
		])
		const b = run([
			{ id: "q1", r10: 1, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "yes" },
			{ id: "q3", r10: 0, verdict: "yes" },
			{ id: "q4", r10: 1, verdict: "yes" },
		])
		const report = joinB2Runs(a, b)
		expect(report.netQFlips).toBe(3)
		expect(report.netR).toBe(0)
		expect(report.noiseRule.real).toBe(false)
		expect(report.inference.eligible).toBe(false)
		expect(report.noiseRule.threshold).toBe(3)
		expect(report.aggregate.accuracy.delta).toBeCloseTo(0.75)
		expect(report.judgedInBoth).toBe(4)
	})

	it("keeps +1 recall question with +1 Q flip descriptive", () => {
		const a = run([
			{ id: "q1", r10: 0, verdict: "no" },
			{ id: "q2", r10: 1, verdict: "yes" },
		])
		const b = run([
			{ id: "q1", r10: 1, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "yes" },
		])
		const report = joinB2Runs(a, b)
		expect(report.netR).toBe(1)
		expect(report.netQFlips).toBe(1)
		expect(report.noiseRule.real).toBe(false)
		expect(report.noiseRule.reason).toContain("no inferential verdict")
	})

	it("reports R and Q co-movement descriptively without a verdict", () => {
		const a = run([
			{ id: "q1", r10: 0, verdict: "no" },
			{ id: "q2", r10: 0, verdict: "no" },
			{ id: "q3", r10: 1, verdict: "yes" },
		])
		const b = run([
			{ id: "q1", r10: 1, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "no" },
			{ id: "q3", r10: 1, verdict: "yes" },
		])
		const report = joinB2Runs(a, b)
		expect(report.netR).toBe(2)
		expect(report.netQFlips).toBe(1)
		expect(report.noiseRule.real).toBe(false)
		expect(report.noiseRule.reason).toContain("no inferential verdict")
	})

	it("reports a co-moving regression descriptively without a verdict", () => {
		const a = run([
			{ id: "q1", r10: 1, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "no" },
			{ id: "q3", r10: 0, verdict: "no" },
		])
		const b = run([
			{ id: "q1", r10: 0, verdict: "no" },
			{ id: "q2", r10: 0, verdict: "no" },
			{ id: "q3", r10: 0, verdict: "no" },
		])
		const report = joinB2Runs(a, b)
		expect(report.netR).toBe(-2)
		expect(report.netQFlips).toBe(-1)
		expect(report.noiseRule.real).toBe(false)
		expect(report.noiseRule.reason).toContain("no inferential verdict")
	})

	it("treats diverging R and Q as noise", () => {
		const a = run([
			{ id: "q1", r10: 0, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "no" },
		])
		const b = run([
			{ id: "q1", r10: 1, verdict: "no" },
			{ id: "q2", r10: 0, verdict: "yes" },
		])
		const report = joinB2Runs(a, b)
		expect(report.netR).toBe(0)
		expect(report.netQFlips).toBe(0)
		expect(report.noiseRule.real).toBe(false)
	})

	it("flags retrieval-real, answer-neutral movement without calling it real", () => {
		const a = run([
			{ id: "q1", r10: 0, verdict: "no" },
			{ id: "q2", r10: 0, verdict: "no" },
			{ id: "q3", r10: 0, verdict: "yes" },
			{ id: "q4", r10: 1, verdict: "yes" },
		])
		const b = run([
			{ id: "q1", r10: 1, verdict: "no" },
			{ id: "q2", r10: 1, verdict: "no" },
			{ id: "q3", r10: 1, verdict: "yes" },
			{ id: "q4", r10: 1, verdict: "yes" },
		])
		const report = joinB2Runs(a, b)
		expect(report.netR).toBe(3)
		expect(report.netQFlips).toBe(0)
		expect(report.noiseRule.real).toBe(false)
		expect(report.noiseRule.retrievalRealAnswerNeutral).toBe(true)
		expect(report.noiseRule.reason).toContain("no inferential verdict")
	})

	it("raises the threshold from measured baseline flips", () => {
		const a = run([
			{ id: "q1", r10: 1, verdict: "no" },
			{ id: "q2", r10: 1, verdict: "no" },
			{ id: "q3", r10: 1, verdict: "no" },
			{ id: "q4", r10: 1, verdict: "no" },
		])
		const b = run([
			{ id: "q1", r10: 1, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "yes" },
			{ id: "q3", r10: 1, verdict: "yes" },
			{ id: "q4", r10: 1, verdict: "no" },
		])
		// The threshold is descriptive: without a baseline it is the default 3.
		expect(joinB2Runs(a, b).noiseRule.threshold).toBe(3)
		// With 5 measured baseline flips, the threshold becomes 6.
		const raised = joinB2Runs(a, b, { baselineFlips: 5 })
		expect(raised.noiseRule.threshold).toBe(6)
		expect(raised.noiseRule.real).toBe(false)
	})

	it("uses session R@10 as the r-only endpoint without a heuristic verdict", () => {
		const quiet = run([
			{ id: "q1", r10: 0, verdict: "no" },
			{ id: "q2", r10: 0, verdict: "no" },
			{ id: "q3", r10: 0, verdict: "no" },
		])
		const improved = run([
			{ id: "q1", r10: 1, verdict: "no" },
			{ id: "q2", r10: 1, verdict: "no" },
			{ id: "q3", r10: 0, verdict: "no" },
		])
		const report = joinB2Runs(quiet, improved, { rOnly: true })
		expect(report.netR).toBe(2)
		expect(report.noiseRule.real).toBe(false)
		const stronger = joinB2Runs(
			quiet,
			run([
				{ id: "q1", r10: 1, verdict: "no" },
				{ id: "q2", r10: 1, verdict: "no" },
				{ id: "q3", r10: 1, verdict: "no" },
			]),
			{ rOnly: true },
		)
		expect(stronger.netR).toBe(3)
		expect(stronger.noiseRule.real).toBe(false)
		expect(stronger.inference.endpoint).toBe("session-recall-any-at-10")
	})
})

describe("joinB2Runs (paired populations)", () => {
	it("computes R deltas over questions with recall in both runs only", () => {
		const a = run([
			{ id: "q1", r10: 1, verdict: "yes" },
			{ id: "q2", r10: 1, verdict: "no" },
		])
		// q2 failed in run B (executionError): no recall on the B side.
		const b = run([{ id: "q1", r10: 1, verdict: "yes" }])
		const report = joinB2Runs(a, b)
		expect(report.rPaired).toBe(1)
		expect(report.rUnpaired.aOnly).toBe(1)
		expect(report.rUnpaired.bOnly).toBe(0)
		expect(report.aggregate.recallAnyAt10.delta).toBe(0)
		expect(report.questionCount).toBe(2)
		expect(report.judgedInBoth).toBe(1)
	})

	it("carries per-question rows for both runs, including sidecar-less questions", () => {
		const a = run([{ id: "q1", r10: 1, verdict: "yes" }])
		const b = run([
			{ id: "q1", r10: 0 },
			{ id: "q2", r10: 1, verdict: "no" },
		])
		const report = joinB2Runs(a, b)
		expect(report.questionCount).toBe(2)
		const q1 = report.perQuestion.find((row) => row.questionId === "q1")
		expect(q1?.recallAnyAt10A).toBe(1)
		expect(q1?.recallAnyAt10B).toBe(0)
		expect(q1?.verdictB).toBeUndefined()
		const q2 = report.perQuestion.find((row) => row.questionId === "q2")
		expect(q2?.verdictA).toBeUndefined()
		expect(report.partialQ.incomplete).toBe(true)
	})

	it("projects turn-level recall into paired aggregates", () => {
		const a = run([
			{ id: "q1", r10: 1, turnR10: 0, verdict: "yes" },
			{ id: "q2", r10: 0, turnR10: 0, verdict: "no" },
		])
		const b = run([
			{ id: "q1", r10: 1, turnR10: 1, verdict: "yes" },
			{ id: "q2", r10: 0, turnR10: 1, verdict: "no" },
		])
		const report = joinB2Runs(a, b)
		expect(report.aggregate.turnRecallAnyAt10.a).toBe(0)
		expect(report.aggregate.turnRecallAnyAt10.b).toBe(1)
		expect(report.aggregate.turnRecallAnyAt10.delta).toBe(1)
		expect(report.aggregate.recallAnyAt10.delta).toBe(0)
	})
})

describe("b2FlipRate (double baseline)", () => {
	it("counts verdict flips between two repetitions of the same configuration", () => {
		const first = run([
			{ id: "q1", verdict: "yes" },
			{ id: "q2", verdict: "yes" },
			{ id: "q3", verdict: "no" },
			{ id: "q4", verdict: "yes" },
		])
		const second = run([
			{ id: "q1", verdict: "yes" },
			{ id: "q2", verdict: "no" },
			{ id: "q3", verdict: "yes" },
			{ id: "q4", verdict: "yes" },
		])
		const rate = b2FlipRate(first, second)
		expect(rate.judgedInBoth).toBe(4)
		expect(rate.flips).toBe(2)
		expect(rate.flipRate).toBe(0.5)
	})

	it("ignores questions not judged in both repetitions", () => {
		const first = run([{ id: "q1", verdict: "yes" }])
		const second = run([{ id: "q2", verdict: "no" }])
		const rate = b2FlipRate(first, second)
		expect(rate.judgedInBoth).toBe(0)
		expect(rate.flipRate).toBe(0)
	})
})

describe("readB2RunArtifacts (checkpoint + sidecar files)", () => {
	it("merges the last measurement pass with sidecar verdicts and turn recall", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-join-"))
		const checkpointPath = path.join(dir, "checkpoint.json")
		await writeFile(
			checkpointPath,
			JSON.stringify({
				completedScenarios: [
					{
						scenarioId: "s1",
						executionsByPass: [
							[
								{
									caseId: "q1",
									questionType: "temporal-reasoning",
									abstention: false,
									longMemEval: {
										session: { recallAnyAt10: 0.2, recallAnyAt50: 0.4 },
									},
								},
							],
							[
								{
									caseId: "q1",
									questionType: "temporal-reasoning",
									abstention: false,
									longMemEval: {
										session: { recallAnyAt10: 0.5, recallAnyAt50: 1.0 },
										turn: { recallAnyAt10: 1, recallAnyAt50: 1 },
									},
								},
							],
						],
					},
				],
			}),
		)
		await writeFile(
			`${checkpointPath}.predictions.json`,
			JSON.stringify({
				rows: {
					q1: { questionId: "q1", stage: "judged", verdict: "yes" },
				},
			}),
		)
		const artifacts = await readB2RunArtifacts(checkpointPath)
		expect(artifacts.get("q1")).toEqual({
			questionId: "q1",
			questionType: "temporal-reasoning",
			abstention: false,
			recallAnyAt10: 0.5,
			recallAnyAt50: 1.0,
			turnRecallAnyAt10: 1,
			turnRecallAnyAt50: 1,
			verdict: "yes",
		})
	})

	it("tolerates a missing sidecar when not required (R-only run)", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-join-"))
		const checkpointPath = path.join(dir, "checkpoint.json")
		await writeFile(
			checkpointPath,
			JSON.stringify({
				completedScenarios: [
					{
						scenarioId: "s1",
						executionsByPass: [
							[
								{
									caseId: "q1",
									longMemEval: {
										session: { recallAnyAt10: 1, recallAnyAt50: 1 },
									},
								},
							],
						],
					},
				],
			}),
		)
		const artifacts = await readB2RunArtifacts(checkpointPath)
		expect(artifacts.get("q1")?.verdict).toBeUndefined()
		expect(artifacts.get("q1")?.recallAnyAt10).toBe(1)
	})

	it("refuses a missing sidecar when required", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-join-"))
		const checkpointPath = path.join(dir, "checkpoint.json")
		await writeFile(
			checkpointPath,
			JSON.stringify({
				completedScenarios: [
					{
						scenarioId: "s1",
						executionsByPass: [
							[
								{
									caseId: "q1",
									longMemEval: {
										session: { recallAnyAt10: 1, recallAnyAt50: 1 },
									},
								},
							],
						],
					},
				],
			}),
		)
		await expect(
			readB2RunArtifacts(checkpointPath, { requireSidecar: true }),
		).rejects.toThrow(/missing prediction sidecar/)
	})
})

describe("main baseline sidecar gate (R2-1)", () => {
	async function writeCheckpoint(dir: string, name: string): Promise<string> {
		const checkpointPath = path.join(dir, name)
		await writeFile(
			checkpointPath,
			JSON.stringify({
				completedScenarios: [
					{
						scenarioId: "s1",
						executionsByPass: [
							[
								{
									caseId: "q1",
									longMemEval: {
										session: { recallAnyAt10: 1, recallAnyAt50: 1 },
									},
								},
							],
						],
					},
				],
			}),
		)
		return checkpointPath
	}

	async function runMain(argv: string[]): Promise<{
		code: number | undefined
		stderr: string
		stdout: string
	}> {
		const previous = process.exitCode
		process.exitCode = 0
		const stderr: string[] = []
		const stdout: string[] = []
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation((message) => {
				stderr.push(String(message))
			})
		const logSpy = vi.spyOn(console, "log").mockImplementation((message) => {
			stdout.push(String(message))
		})
		try {
			await main(argv)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			console.error(message)
			process.exitCode = 1
		}
		const code = process.exitCode
		process.exitCode = previous
		errorSpy.mockRestore()
		logSpy.mockRestore()
		return { code, stderr: stderr.join("\n"), stdout: stdout.join("\n") }
	}

	it.each([
		["different Q datasets", "a", "b", false, true],
		["different R-only datasets", "a", "b", true, true],
		["same Q dataset", "a", "a", false, false],
		["same R-only dataset", "a", "a", true, false],
		["one missing legacy digest", "a", undefined, false, false],
		["both missing legacy digests", undefined, undefined, false, false],
	] as const)("checks %s", async (_name, digestA, digestB, rOnly, mismatch) => {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-join-dataset-"))
		try {
			const runA = await writeCheckpoint(dir, "a.json")
			const runB = await writeCheckpoint(dir, "b.json")
			for (const [file, digest] of [
				[runA, digestA],
				[runB, digestB],
			] as const) {
				const checkpoint = JSON.parse(await readFile(file, "utf8"))
				if (digest) checkpoint.datasetSha256 = digest.repeat(64)
				await writeFile(file, JSON.stringify(checkpoint))
				await writeFile(
					`${file}.predictions.json`,
					JSON.stringify({
						rows: { q1: { questionId: "q1", stage: "judged", verdict: "yes" } },
					}),
				)
			}
			const result = await runMain([
				"--a",
				runA,
				"--b",
				runB,
				...(rOnly ? ["--r-only"] : []),
			])
			// Legacy artifacts carry no bound identity: the descriptive join is
			// printed and the comparison exits non-zero without a verdict.
			expect(result.code).toBe(1)
			const report = JSON.parse(result.stdout)
			expect(report.questionCount).toBe(1)
			expect(report.inference.eligible).toBe(false)
			if (mismatch) expect(result.stderr).toContain("dataset digest mismatch")
			else expect(result.stderr).not.toContain("dataset digest mismatch")
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("exits non-zero when a baseline checkpoint has no sidecar", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-join-baseline-"))
		const runA = await writeCheckpoint(dir, "a.json")
		const runB = await writeCheckpoint(dir, "b.json")
		await writeFile(
			`${runA}.predictions.json`,
			JSON.stringify({
				rows: { q1: { questionId: "q1", stage: "judged", verdict: "yes" } },
			}),
		)
		await writeFile(
			`${runB}.predictions.json`,
			JSON.stringify({
				rows: { q1: { questionId: "q1", stage: "judged", verdict: "yes" } },
			}),
		)
		const baselineA = await writeCheckpoint(dir, "baseline-a.json")
		const baselineB = await writeCheckpoint(dir, "baseline-b.json")
		const result = await runMain([
			"--a",
			runA,
			"--b",
			runB,
			"--baseline-a",
			baselineA,
			"--baseline-b",
			baselineB,
		])
		expect(result.code).not.toBe(0)
		expect(result.stderr).toMatch(/missing prediction sidecar/)
		expect(result.stderr).toContain("baseline-a.json.predictions.json")
	})

	it("exits non-zero when baseline sidecars judge zero questions", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-join-baseline-empty-"))
		const runA = await writeCheckpoint(dir, "a.json")
		const runB = await writeCheckpoint(dir, "b.json")
		const baselineA = await writeCheckpoint(dir, "baseline-a.json")
		const baselineB = await writeCheckpoint(dir, "baseline-b.json")
		for (const checkpointPath of [runA, runB, baselineA, baselineB]) {
			await writeFile(
				`${checkpointPath}.predictions.json`,
				JSON.stringify({ rows: {} }),
			)
		}
		const result = await runMain([
			"--a",
			runA,
			"--b",
			runB,
			"--baseline-a",
			baselineA,
			"--baseline-b",
			baselineB,
		])
		expect(result.code).not.toBe(0)
		expect(result.stderr).toMatch(/baseline has no judged questions/)
	})

	function baselineFixture(ids = ["q1", "q2", "q3"], verdict = "no") {
		return {
			checkpoint: {
				totalScenarios: ids.length,
				scenarioIds: ids,
				completedScenarios: ids.map((id) => ({
					scenarioId: id,
					executionsByPass: [
						[
							{
								caseId: id,
								longMemEval: {
									session: { recallAnyAt10: 1, recallAnyAt50: 1 },
								},
							},
						],
					],
				})),
			},
			sidecar: {
				rows: Object.fromEntries(
					ids.map((id) => [
						id,
						{
							questionId: id,
							stage: "judged",
							verdict: verdict as string | null,
						},
					]),
				),
			},
		}
	}

	type BaselineFixture = ReturnType<typeof baselineFixture>

	async function runBaselineFixture(
		mutate: (a: BaselineFixture, b: BaselineFixture) => void,
		options: string[] = [],
		primary = false,
	) {
		const dir = await mkdtemp(path.join(tmpdir(), "b2-complete-baseline-"))
		try {
			const baselineA = baselineFixture()
			const baselineB = baselineFixture()
			const fixtures = [
				baselineFixture(undefined, "no"),
				baselineFixture(undefined, "yes"),
				baselineA,
				baselineB,
			]
			if (primary) mutate(fixtures[0], fixtures[1])
			else mutate(baselineA, baselineB)
			const paths = fixtures.map((_, index) => path.join(dir, `${index}.json`))
			for (const [index, fixture] of fixtures.entries()) {
				await writeFile(paths[index], JSON.stringify(fixture.checkpoint))
				await writeFile(
					`${paths[index]}.predictions.json`,
					JSON.stringify(fixture.sidecar),
				)
			}
			return await runMain([
				"--a",
				paths[0],
				"--b",
				paths[1],
				...(primary
					? []
					: ["--baseline-a", paths[2], "--baseline-b", paths[3]]),
				...options,
			])
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	}

	const invalidPrimary: Array<{
		name: string
		mutate: (a: BaselineFixture, b: BaselineFixture) => void
	}> = [
		{
			name: "duplicate last-pass cases",
			mutate: (_a, b) => {
				b.checkpoint.completedScenarios[0].executionsByPass[0].push(
					b.checkpoint.completedScenarios[0].executionsByPass[0][0],
				)
			},
		},
		{
			name: "duplicate completed scenarios",
			mutate: (_a, b) => {
				b.checkpoint.completedScenarios.push(b.checkpoint.completedScenarios[0])
			},
		},
		{
			name: "unknown execution case",
			mutate: (_a, b) => {
				b.checkpoint.completedScenarios[0].executionsByPass[0][0].caseId =
					"other"
			},
		},
		{
			name: "unknown completed scenario",
			mutate: (_a, b) => {
				b.checkpoint.completedScenarios[0].scenarioId = "other"
			},
		},
		{
			name: "unknown sidecar row",
			mutate: (_a, b) => {
				b.sidecar.rows.other = {
					questionId: "other",
					stage: "judged",
					verdict: "yes",
				}
			},
		},
		{
			name: "mismatched sidecar question",
			mutate: (_a, b) => {
				b.sidecar.rows.q1.questionId = "other"
			},
		},
		{
			name: "answered with a verdict",
			mutate: (_a, b) => {
				b.sidecar.rows.q1.stage = "answered"
			},
		},
		{
			name: "unreliable with a verdict",
			mutate: (_a, b) => {
				b.sidecar.rows.q1.stage = "unreliable"
			},
		},
		{
			name: "unknown stage",
			mutate: (_a, b) => {
				b.sidecar.rows.q1.stage = "other"
			},
		},
		{
			name: "invalid verdict label",
			mutate: (_a, b) => {
				b.sidecar.rows.q1.verdict = "maybe"
			},
		},
		{
			name: "judged with null verdict",
			mutate: (_a, b) => {
				b.sidecar.rows.q1.verdict = null
			},
		},
		{
			name: "duplicate declared IDs",
			mutate: (_a, b) => {
				b.checkpoint.scenarioIds.push("q1")
			},
		},
	]

	it.each(invalidPrimary)(
		"refuses malformed primary artifacts: $name",
		async ({ mutate }) => {
			const result = await runBaselineFixture(mutate, [], true)
			expect(result.code).toBe(1)
			expect(result.stdout).toBe("")
			expect(result.stderr).toMatch(/invalid run coverage/)
		},
	)

	it.each(["answered", "unreliable"])(
		"preserves partial primary %s/null rows",
		async (stage) => {
			const result = await runBaselineFixture(
				(_a, b) => {
					b.sidecar.rows.q1.stage = stage
					b.sidecar.rows.q1.verdict = null
				},
				[],
				true,
			)
			expect(result.code).toBe(1)
			expect(result.stderr).toContain("incomplete pairs")
			const report = JSON.parse(result.stdout)
			expect(report.judgedInBoth).toBe(2)
			expect(report.partialQ.incomplete).toBe(true)
		},
	)

	it("preserves repeated cases in earlier measurement passes", async () => {
		const result = await runBaselineFixture(
			(_a, b) => {
				const scenario = b.checkpoint.completedScenarios[0]
				const last = scenario.executionsByPass[0]
				scenario.executionsByPass.unshift([last[0], last[0]])
			},
			[],
			true,
		)
		expect(result.code).toBe(1)
		const report = JSON.parse(result.stdout)
		expect(report.questionCount).toBe(3)
		expect(report.netQFlips).toBe(3)
		expect(report.noiseRule.real).toBe(false)
	})

	it("preserves declared generic scenarios with multiple distinct cases", async () => {
		const result = await runBaselineFixture(
			(a, b) => {
				for (const fixture of [a, b]) {
					for (const scenario of fixture.checkpoint.completedScenarios) {
						const execution = scenario.executionsByPass[0][0]
						Reflect.deleteProperty(execution, "longMemEval")
						scenario.executionsByPass[0] = [
							{ ...execution, caseId: `${scenario.scenarioId}::qa_1` },
							{ ...execution, caseId: `${scenario.scenarioId}::qa_2` },
						]
					}
				}
			},
			["--r-only"],
			true,
		)
		expect(result.code).toBe(1)
		expect(result.stderr).toContain("clustered")
		expect(JSON.parse(result.stdout).questionCount).toBe(6)
	})

	it("rejects duplicate generic selected case IDs", async () => {
		const result = await runBaselineFixture(
			(_a, b) => {
				for (const scenario of b.checkpoint.completedScenarios) {
					Reflect.deleteProperty(scenario.executionsByPass[0][0], "longMemEval")
				}
				const last = b.checkpoint.completedScenarios[0].executionsByPass[0]
				last.push(last[0])
			},
			["--r-only"],
			true,
		)
		expect(result.code).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain(
			"invalid run coverage: duplicate selected case ID",
		)
	})

	it.each([
		["--min-judged"],
		["--min-judged", "--r-only"],
		["--min-judged", ""],
		["--min-judged", "   "],
		["--min-judged", "not-a-count"],
		["--min-judged", "-1"],
		["--min-judged", "3.5"],
		["--min-judged", "3questions"],
		["--min-judged", "NaN"],
		["--min-judged", "Infinity"],
		["--min-judged", "9007199254740992"],
		["--min-judged", "1e3"],
		["--min-judged", "0x3"],
		["--min-judged", "+"],
	])("rejects invalid explicit minimum with %j %j", async (...options) => {
		const result = await runBaselineFixture(() => {}, options)
		expect(result.code).toBe(1)
		expect(result.stderr).toContain(
			"--min-judged requires a non-negative decimal safe integer",
		)
		expect(result.stdout).toBe("")
	})

	it.each(["0", "3", "003", "+3", " 3 "])(
		"preserves complete baseline calibration with minimum %j",
		async (minimum) => {
			const result = await runBaselineFixture(() => {}, [
				"--min-judged",
				minimum,
			])
			expect(result.code).toBe(1)
			expect(result.stderr).not.toContain("below --min-judged")
			expect(result.stderr).not.toContain("--min-judged requires")
			const report = JSON.parse(result.stdout)
			expect(report.judgedInBoth).toBe(3)
			expect(report.netQFlips).toBe(3)
			expect(report.flipRate).toEqual({
				judgedInBoth: 3,
				flips: 0,
				flipRate: 0,
			})
			expect(report.noiseRule.threshold).toBe(3)
			expect(report.noiseRule.real).toBe(false)
		},
	)

	it("preserves omission of the optional minimum", async () => {
		const result = await runBaselineFixture(() => {})
		expect(result.code).toBe(1)
		expect(result.stderr).not.toContain("min-judged")
		expect(JSON.parse(result.stdout).judgedInBoth).toBe(3)
	})

	it("preserves the below-count error for a valid minimum", async () => {
		const result = await runBaselineFixture(() => {}, ["--min-judged", "4"])
		expect(result.code).toBe(1)
		expect(result.stderr).toContain("judged-in-both 3 is below --min-judged 4")
		expect(JSON.parse(result.stdout).inference.eligible).toBe(false)
	})

	it.each([[], ["not-a-count"], ["9007199254740992"]])(
		"validates an invalid minimum before reading artifacts with %j",
		async (...values) => {
			const dir = await mkdtemp(path.join(tmpdir(), "b2-invalid-minimum-"))
			try {
				const result = await runMain([
					"--a",
					path.join(dir, "missing-a.json"),
					"--b",
					path.join(dir, "missing-b.json"),
					"--min-judged",
					...values,
				])
				expect(result.code).toBe(1)
				expect(result.stderr).toContain(
					"--min-judged requires a non-negative decimal safe integer",
				)
				expect(result.stderr).not.toContain("ENOENT")
				expect(result.stdout).toBe("")
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		},
	)

	it.each(["0", "not-a-count"])(
		"applies explicit minimum validation in r-only mode with %j",
		async (minimum) => {
			const result = await runBaselineFixture(() => {}, [
				"--r-only",
				"--min-judged",
				minimum,
			])
			expect(result.code).toBe(1)
			if (minimum === "0") {
				expect(JSON.parse(result.stdout).noiseRule.rOnly).toBe(true)
			} else {
				expect(result.stderr).toContain(
					"--min-judged requires a non-negative decimal safe integer",
				)
				expect(result.stdout).toBe("")
			}
		},
	)

	it.each([
		["3", "not-a-count", true],
		["not-a-count", "3", false],
	])(
		"preserves the first repeated minimum value %j",
		async (first, second, valid) => {
			const result = await runBaselineFixture(() => {}, [
				"--min-judged",
				String(first),
				"--min-judged",
				String(second),
			])
			expect(result.code).toBe(1)
			if (valid) {
				expect(JSON.parse(result.stdout).judgedInBoth).toBe(3)
			} else {
				expect(result.stderr).toContain(
					"--min-judged requires a non-negative decimal safe integer",
				)
				expect(result.stdout).toBe("")
			}
		},
	)

	const incompleteBaselines: Array<{
		name: string
		mutate: (a: BaselineFixture, b: BaselineFixture) => void
	}> = [
		{
			name: "one partial baseline",
			mutate: (_, b) => {
				b.checkpoint.completedScenarios.splice(1)
			},
		},
		{
			name: "both partial baselines with the same overlap",
			mutate: (a, b) => {
				a.checkpoint.completedScenarios.splice(1)
				b.checkpoint.completedScenarios.splice(1)
			},
		},
		{
			name: "a missing judgment",
			mutate: (_, b) => {
				delete b.sidecar.rows.q2
			},
		},
		{
			name: "an unreliable judgment",
			mutate: (_, b) => {
				b.sidecar.rows.q2.stage = "unreliable"
				b.sidecar.rows.q2.verdict = null
			},
		},
		{
			name: "a non-judged stage with a verdict",
			mutate: (_, b) => {
				b.sidecar.rows.q2.stage = "answered"
			},
		},
		{
			name: "an invalid verdict label",
			mutate: (_, b) => {
				b.sidecar.rows.q2.verdict = "maybe"
			},
		},
		{
			name: "a mismatched sidecar question ID",
			mutate: (_, b) => {
				b.sidecar.rows.q2.questionId = "other"
			},
		},
		{
			name: "a missing declared population",
			mutate: (a) => {
				Reflect.deleteProperty(a.checkpoint, "scenarioIds")
			},
		},
		{
			name: "an empty declared population",
			mutate: (a) => {
				a.checkpoint.scenarioIds = []
				a.checkpoint.totalScenarios = 0
			},
		},
		{
			name: "duplicate declared IDs",
			mutate: (a) => {
				a.checkpoint.scenarioIds = ["q1", "q1", "q3"]
			},
		},
		{
			name: "an inconsistent declared total",
			mutate: (a) => {
				a.checkpoint.totalScenarios = 2
			},
		},
		{
			name: "different complete declared populations",
			mutate: (_, b) => {
				Object.assign(b, baselineFixture(["q1", "q2", "q4"]))
			},
		},
		{
			name: "a duplicate completed ID",
			mutate: (a) => {
				a.checkpoint.completedScenarios.push(a.checkpoint.completedScenarios[0])
			},
		},
		{
			name: "an unexpected completed ID",
			mutate: (a) => {
				a.checkpoint.completedScenarios.push(
					baselineFixture(["q4"]).checkpoint.completedScenarios[0],
				)
			},
		},
		{
			name: "a completed scenario/execution ID mismatch",
			mutate: (a) => {
				a.checkpoint.completedScenarios[0].scenarioId = "q2"
			},
		},
		{
			name: "a duplicate last-pass execution",
			mutate: (a) => {
				a.checkpoint.completedScenarios[0].executionsByPass[0].push(
					a.checkpoint.completedScenarios[0].executionsByPass[0][0],
				)
			},
		},
	]

	it.each(incompleteBaselines)(
		"refuses calibration for $name",
		async ({ mutate }) => {
			const result = await runBaselineFixture(mutate)
			expect(result.code).toBe(1)
			expect(result.stderr).toMatch(
				/incomplete baseline coverage|invalid run coverage/,
			)
			expect(result.stdout).toBe("")
		},
	)

	it("requires complete supplied baselines even in r-only mode", async () => {
		const result = await runBaselineFixture(
			(_, b) => {
				b.checkpoint.completedScenarios.splice(1)
			},
			["--r-only"],
		)
		expect(result.code).toBe(1)
		expect(result.stdout).toBe("")
	})

	it("accepts complete populations in different orders and preserves the measured flip threshold", async () => {
		const result = await runBaselineFixture((_, b) => {
			Object.assign(b, baselineFixture(["q3", "q2", "q1"], "yes"))
		})
		expect(result.code).toBe(1)
		const report = JSON.parse(result.stdout)
		expect(report.flipRate).toEqual({ judgedInBoth: 3, flips: 3, flipRate: 1 })
		expect(report.netQFlips).toBe(3)
		expect(report.noiseRule.threshold).toBe(4)
		expect(report.noiseRule.real).toBe(false)
	})
})
