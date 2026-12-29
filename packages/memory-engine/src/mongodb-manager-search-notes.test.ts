// After-reply notes: what a search records about itself is written one note at
// a time, because two fenced writes at once conflict on the agent's gate
// document. Only searchV2 is replaced; the writers run against the stateful
// fake, whose transactions are counted here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AccessTracker } from "./mongodb-access-tracker.js"
import { MongoDBMemoryManager } from "./mongodb-manager.js"
import { MongoDBRelevanceRuntime } from "./mongodb-relevance.js"
import { resetSearchAdmissionForTests } from "./mongodb-search-admission.js"
import {
	buildMockManager,
	captureManagerPrototype,
	kitMongoConfig,
} from "./test-helpers/manager-test-kit.js"
import { HEALTHY_TEST_CAPABILITIES } from "./test-helpers/search-capabilities.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

captureManagerPrototype(MongoDBMemoryManager)

const v2 = vi.hoisted(() => ({
	before: undefined as Promise<void> | undefined,
}))

vi.mock("./mongodb-search-v2.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mongodb-search-v2.js")>()),
	searchV2: vi.fn(async () => {
		await v2.before
		return {
			results: [
				{
					path: "events/e1",
					startLine: 0,
					endLine: 0,
					snippet: "deployed the payment service",
					score: 0.9,
					source: "conversation",
					canonicalId: "event:e1",
				},
			],
			metadata: {
				plan: { paths: ["hybrid"], confidence: "high", reasoning: "fixed" },
				pathsExecuted: ["hybrid"],
				resultsByPath: { hybrid: 1 },
				laneOutcomes: [],
				outcomeStatus: "complete",
				budget: { embeds: 4 },
			},
		}
	}),
}))

const AGENT = "agent-1"
const warnings: string[] = []

function setup() {
	const fake = createStatefulMongoFake({ prefix: "test_" })
	const writes = { inFlight: 0, peak: 0 }
	let stalled: Promise<void> | undefined
	let failure: Error | undefined
	const client = {
		startSession: () => ({
			inTransaction: () => false,
			endSession: async () => {},
			withTransaction: async (fn: () => Promise<unknown>) => {
				const wait = stalled
				const error = failure
				stalled = undefined
				failure = undefined
				writes.inFlight++
				writes.peak = Math.max(writes.peak, writes.inFlight)
				try {
					await (wait ?? new Promise((resolve) => setImmediate(resolve)))
					if (error) throw error
					return await fn()
				} finally {
					writes.inFlight--
				}
			},
		}),
	}
	Object.assign(fake.db, { client })

	const config = kitMongoConfig({
		relevance: {
			enabled: true,
			telemetry: {
				enabled: true,
				baseSampleRate: 1,
				adaptive: { enabled: false, maxSampleRate: 1, minWindowSize: 5 },
				persistRawExplain: false,
				queryPrivacyMode: "none",
			},
		},
	})
	const manager = buildMockManager({
		db: fake.db,
		ownsClient: false,
		config,
		relevance: new MongoDBRelevanceRuntime(
			fake.db,
			"test_",
			AGENT,
			config.mongodb as never,
			HEALTHY_TEST_CAPABILITIES,
		),
	})
	const tracker = new AccessTracker(
		fake.db,
		"test_",
		AGENT,
		{ flushThreshold: 3, flushIntervalMs: 60_000 },
		(flush) =>
			(
				manager as unknown as {
					queueAccessFlush(job: () => Promise<unknown>): void
				}
			).queueAccessFlush(flush),
	)
	Object.assign(manager, { accessTracker: tracker })

	return {
		manager,
		tracker,
		writes,
		all: fake.all,
		/** The next fenced write waits until the returned function is called. */
		stallNextWrite() {
			let release = () => {}
			stalled = new Promise((resolve) => {
				release = resolve
			})
			return release
		},
		failNextWrite() {
			failure = new Error("write failed")
		},
		embedUnits: () =>
			fake
				.all("memory_cost_ledger")
				.reduce((sum, row) => sum + Number(row.embedUnits), 0),
	}
}

type Setup = ReturnType<typeof setup>

const settled = async (s: Setup) => {
	for (let quiet = 0; quiet < 5; quiet = s.writes.inFlight ? 0 : quiet + 1) {
		await new Promise((resolve) => setImmediate(resolve))
	}
}

const detailed = (query: string) => ({
	query,
	searchMode: "direct" as const,
	maxPasses: 1,
})

beforeEach(() => {
	resetSearchAdmissionForTests(Date.now())
	warnings.length = 0
	v2.before = undefined
	vi.spyOn(console, "warn").mockImplementation((...args) => {
		warnings.push(args.join(" "))
	})
})
afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	resetSearchAdmissionForTests(Date.now())
})

describe("after-reply notes of the manager's searches", () => {
	it("writes the notes of ten searches at once one at a time, and loses none", async () => {
		const s = setup()

		await Promise.all([
			...Array.from({ length: 5 }, (_, i) => s.manager.search(`notes ${i}`)),
			...Array.from({ length: 4 }, (_, i) =>
				s.manager.searchDetailed(detailed(`notes ${i}`)),
			),
			s.manager.searchDetailed(detailed("long ".repeat(1000))),
		])
		await settled(s)
		await s.tracker.flush()

		expect(s.writes.peak).toBe(1)
		expect(
			s
				.all("memory_telemetry")
				.map((row) => row.meta.operation)
				.toSorted(),
		).toEqual([...Array(10).fill("search"), "search-query-clamped"])
		expect(s.all("recall_traces")).toHaveLength(10)
		expect(s.all("relevance_runs")).toHaveLength(10)
		expect(s.embedUnits()).toBe(20)
		expect(
			s.all("access_events").reduce((sum, row) => sum + Number(row.count), 0),
		).toBe(10)
	})

	it("writes the next note when one fails", async () => {
		const s = setup()
		s.failNextWrite()

		await s.manager.search("payment notes")
		await settled(s)

		expect(s.all("memory_telemetry")).toHaveLength(0)
		expect(s.all("recall_traces")).toHaveLength(1)
		expect(s.all("relevance_runs")).toHaveLength(1)
	})

	it("drops new notes past 1,000 waiting, but never the embedding spend", async () => {
		const s = setup()
		Object.assign(s.manager, { relevance: null, accessTracker: null })
		const release = s.stallNextWrite()

		for (let i = 0; i < 600; i++) await s.manager.search(`notes ${i}`)
		expect(warnings.filter((line) => line.includes("dropping"))).toHaveLength(1)
		release()
		await settled(s)

		// Each search adds telemetry, spend and a trace. The first telemetry is
		// being written, so the 334th search fills the queue before its trace.
		expect(s.all("memory_telemetry")).toHaveLength(334)
		expect(s.all("recall_traces")).toHaveLength(333)
		expect(s.embedUnits()).toBe(2400)
		expect(warnings.at(-1)).toContain("533")
	})

	it("stops taking denial telemetry at 500 waiting, so a trace still fits", async () => {
		vi.stubEnv("MEMONGO_SEARCH_ADMISSION_RPM", "1")
		vi.stubEnv("MEMONGO_SEARCH_ADMISSION_BURST", "1")
		const s = setup()
		Object.assign(s.manager, { relevance: null, accessTracker: null })
		const release = s.stallNextWrite()

		for (let i = 0; i < 601; i++) {
			await s.manager.searchDetailed(detailed(`notes ${i}`))
		}
		await s.manager.search("payment notes")
		release()
		await settled(s)

		// The admitted search wrote telemetry (in flight) and a trace (waiting).
		expect(
			s.all("memory_telemetry").filter((row) => row.throttled),
		).toHaveLength(499)
		expect(s.all("recall_traces")).toHaveLength(2)
	})

	it("keeps the time of the search on a note that waits", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		const searchedAt = new Date("2026-12-29T23:59:00.000Z")
		vi.setSystemTime(searchedAt)
		const s = setup()
		const release = s.stallNextWrite()

		await s.manager.search("payment notes")
		await s.manager.search("invoice notes")
		vi.setSystemTime(new Date("2026-12-30T00:05:00.000Z"))
		release()
		await settled(s)

		const twice = [searchedAt, searchedAt]
		expect(s.all("memory_telemetry").map((row) => row.ts)).toEqual(twice)
		expect(s.all("recall_traces").map((row) => row.timestamp)).toEqual(twice)
		expect(s.all("relevance_runs").map((row) => row.ts)).toEqual(twice)
		expect(s.all("memory_cost_ledger").map((row) => row.day)).toEqual([
			"2026-12-29",
		])
	})

	it("flushes access counts on request without waiting for the queue", async () => {
		const s = setup()
		const release = s.stallNextWrite()
		await s.manager.search("payment notes")

		await s.tracker.flush()

		expect(s.all("access_events")).toHaveLength(1)
		expect(s.all("recall_traces")).toHaveLength(0)
		release()
		await settled(s)
		expect(s.all("recall_traces")).toHaveLength(1)
	})
})

describe("close() and the notes that still wait", () => {
	it("writes them before it closes", async () => {
		const s = setup()
		const release = s.stallNextWrite()
		await s.manager.search("payment notes")

		let closed = false
		const closing = s.manager.close().then(() => {
			closed = true
		})
		for (let i = 0; i < 20; i++) {
			await new Promise((resolve) => setImmediate(resolve))
		}
		expect(closed).toBe(false)
		release()
		await closing

		expect(s.all("memory_telemetry")).toHaveLength(1)
		expect(s.all("recall_traces")).toHaveLength(1)
		expect(s.all("relevance_runs")).toHaveLength(1)
	})

	it("gives up after five seconds when a write hangs, and counts the rest", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const s = setup()
		s.stallNextWrite()
		await s.manager.search("payment notes")

		let closed = false
		const closing = s.manager.close().then(() => {
			closed = true
		})
		await vi.advanceTimersByTimeAsync(4_999)
		expect(closed).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await closing

		// Spend, trace and relevance run waited behind the telemetry.
		expect(warnings.some((line) => /dropped 3 /.test(line))).toBe(true)
		expect(s.all("access_events")).toHaveLength(1)
	})

	it("drops and counts a note that arrives after it", async () => {
		const s = setup()
		Object.assign(s.manager, { relevance: null })
		let answer = () => {}
		v2.before = new Promise((resolve) => {
			answer = resolve
		})
		const late = s.manager.search("payment notes")
		await settled(s)
		await s.manager.close()

		answer()
		await late
		await settled(s)

		expect(s.all("memory_telemetry")).toHaveLength(0)
		expect(s.all("recall_traces")).toHaveLength(0)
		expect(warnings.some((line) => /dropped 3 /.test(line))).toBe(true)
	})
})
