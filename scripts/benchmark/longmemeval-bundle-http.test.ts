import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { question } from "./longmemeval-admission.fixture.js"

const engine = vi.hoisted(() => ({
	requests: [] as Array<Record<string, unknown>>,
	turnIds: [] as unknown[],
}))

// The fake is the engine only: the bridge and the HTTP app above it are real.
// Its text spells out the request it got, so any difference between the two
// callers shows in the bytes.
vi.mock("@memongo/memory-engine", async (importOriginal) => {
	const cursor = (rows: unknown[]) => ({ toArray: async () => rows })
	const events = {
		aggregate: (pipeline: Array<Record<string, unknown>>) =>
			cursor(
				pipeline[0]!.$vectorSearch
					? []
					: [
							{
								_id: { agentId: "agent-q1", scenarioId: "q1" },
								turnIds: engine.turnIds,
							},
						],
			),
		find: () => cursor([]),
	}
	const manager = {
		db: { collection: () => events },
		prefix: "t_",
		config: { mongodb: { embeddingMode: "automated", numCandidates: 100 } },
		close: async () => {},
		buildContextBundle: async (request: Record<string, unknown>) => {
			const given = Object.fromEntries(
				Object.entries(request).filter(
					([, value]) => value !== undefined && value !== false,
				),
			)
			engine.requests.push(given)
			return {
				rendered: `${JSON.stringify(given)}\n"é 🚀\u2028\ud800\t<>&`,
				sections: [],
				metadata: {
					tokenBudget: request.tokenBudget ?? 4000,
					estimatedTokensUsed: 7,
				},
			}
		},
	}
	return {
		...(await importOriginal<object>()),
		getMemorySearchManager: async () => ({ manager }),
		closeAllMemorySearchManagers: async () => {},
	}
})

import { createApp } from "../../apps/api/src/app.js"
import { runBundleBenchmark } from "./longmemeval-bundle.js"
import { loadBenchmarkDataset } from "./mongodb-benchmark-dataset.js"

let dir = ""

beforeEach(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "longmemeval-bundle-http-"))
	engine.requests = []
	vi.stubEnv("MEMONGO_MONGODB_URI", "mongodb://127.0.0.1:1/fake")
	vi.stubEnv("MEMONGO_API_KEY", "fixture-admin")
	vi.stubEnv("MEMONGO_API_SCOPED_KEYS", "")
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
})

afterEach(async () => {
	vi.unstubAllEnvs()
	await rm(dir, { recursive: true, force: true })
})

describe("bundle mode and the HTTP API", () => {
	it.each([
		["the default call", undefined],
		["a token budget", 3000],
	])(
		"save and serve the same rendered bytes for %s",
		async (_, tokenBudget) => {
			const datasetPath = path.join(dir, "questions.json")
			const outputPath = path.join(dir, "rows.jsonl")
			await writeFile(datasetPath, JSON.stringify([question("q1")]))
			const dataset = await loadBenchmarkDataset(datasetPath, {
				allowedRoots: [dir],
			})
			engine.turnIds = dataset.scenarios![0]!.conversations[0]!.turns.map(
				(turn) => turn.metadata!.benchmarkTurnId,
			)

			await runBundleBenchmark({
				datasetPath,
				outputPath,
				...(tokenBudget === undefined ? {} : { tokenBudget }),
				env: {},
			})
			const response = await createApp().request("/v1/context-bundle", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer fixture-admin",
				},
				body: JSON.stringify({
					agentId: "agent-q1",
					query: "What about q1?",
					...(tokenBudget === undefined ? {} : { tokenBudget }),
				}),
			})

			expect(response.status).toBe(200)
			const served = (await response.json()) as { rendered: string }
			const saved = JSON.parse(
				(await readFile(outputPath, "utf8")).split("\n")[0]!,
			) as { arm: string; rendered: string }
			expect(saved.arm).toBe("bundle")
			expect(engine.requests).toHaveLength(2)
			expect(engine.requests[1]).toEqual(engine.requests[0])
			expect(saved.rendered).toBe(served.rendered)
			expect(saved.rendered).toContain("é 🚀")
		},
	)
})
