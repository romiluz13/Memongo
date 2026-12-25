import type { Document } from "mongodb"
import { describe, expect, it } from "vitest"
import { getV2Status } from "./mongodb-manager-admin.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

const PREFIX = "test_"
const AGENT = "agent-1"
const LANES = [
	"entities",
	"relations",
	"structured-promotion",
	"procedures",
] as const
const DAY = 86_400
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000)

async function status(rows: Record<string, Document[]>) {
	const fake = createStatefulMongoFake({ prefix: PREFIX })
	const healthy: Record<string, Document[]> = {
		relevance_runs: [{ agentId: AGENT, status: "ok", ts: new Date() }],
		ingest_runs: [{ agentId: AGENT, status: "ok", ts: new Date() }],
	}
	for (const [name, docs] of Object.entries({ ...healthy, ...rows })) {
		for (const doc of docs) {
			await fake.collection(name).insertOne({ ...doc })
		}
	}
	return getV2Status(fake.db, PREFIX, AGENT)
}

const message = (extra: Document = {}) => ({
	eventId: "e1",
	agentId: AGENT,
	timestamp: ago(2 * DAY),
	dreamerProcessedAt: new Date(),
	projectedAt: new Date(),
	...extra,
})

const job = (extra: Document = {}) => ({
	jobId: "extraction-e1",
	jobType: "extraction",
	agentId: AGENT,
	status: "pending",
	createdAt: new Date(),
	metadata: { eventId: "e1" },
	...extra,
})

const dead = (extra: Document = {}) =>
	job({ status: "failed", deadLetterAt: new Date(), ...extra })

function expectLanes(
	result: Awaited<ReturnType<typeof status>>,
	health: string,
	overall: string,
) {
	for (const lane of LANES) {
		expect([lane, result.health.derivedProducts[lane]]).toEqual([lane, health])
	}
	expect(result.health.overall).toBe(overall)
}

describe("status reads the extraction jobs", () => {
	it.each(["pending", "running", "failed"])(
		"is behind while a job has been %s for two days",
		async (state) => {
			const result = await status({
				events: [message()],
				memory_jobs: [job({ status: state, createdAt: ago(2 * DAY) })],
			})

			expectLanes(result, "projection-behind", "degraded")
			expect(result.projectionLag.entities).toBeGreaterThanOrEqual(2 * DAY)
		},
	)

	it("is not ok once a job is dead, however young", async () => {
		const result = await status({
			events: [message()],
			memory_jobs: [dead()],
		})

		expectLanes(result, "derived-product-unavailable", "degraded")
	})

	it.each([
		["deleted", []],
		["expired", [message({ expiresAt: ago(60) })]],
		["invalidated", [message({ invalidAt: ago(60) })]],
	])("owes nothing for a dead job whose message is %s", async (_, events) => {
		const result = await status({
			events,
			memory_jobs: [dead({ createdAt: ago(2 * DAY) })],
		})

		expectLanes(result, "ok", "ok")
		expect(result.projectionLag.entities).toBeNull()
	})

	it("finds a dead job behind an older one whose message is gone", async () => {
		const result = await status({
			events: [message({ eventId: "e2" })],
			memory_jobs: [
				dead({ createdAt: ago(2 * DAY) }),
				dead({ jobId: "extraction-e2", metadata: { eventId: "e2" } }),
			],
		})

		expectLanes(result, "derived-product-unavailable", "degraded")
	})

	it("is healthy when every job is done", async () => {
		const result = await status({
			events: [message()],
			memory_jobs: [job({ status: "completed", createdAt: ago(2 * DAY) })],
		})

		expectLanes(result, "ok", "ok")
		expect(result.projectionLag.entities).toBeNull()
	})

	it("counts from the job, not from the date of an imported message", async () => {
		const result = await status({
			events: [message({ timestamp: new Date("2023-01-01T00:00:00Z") })],
			memory_jobs: [job()],
		})

		expectLanes(result, "ok", "ok")
		expect(result.projectionLag.entities).toBeLessThan(60)
	})

	it("keeps counting a 3.0.2 message that has a marker and no job", async () => {
		const result = await status({
			events: [
				message({
					timestamp: new Date("2023-01-01T00:00:00Z"),
					extractionJobPendingAt: ago(3600),
				}),
			],
		})

		expectLanes(result, "projection-behind", "degraded")
		expect(result.projectionLag.entities).toBeLessThan(3660)
	})

	it("forgets a job 3.0.2 staged once its message is gone", async () => {
		expectLanes(
			await status({
				memory_jobs: [job({ stagedAt: ago(2 * DAY), createdAt: ago(2 * DAY) })],
			}),
			"ok",
			"ok",
		)
	})

	it("ignores the jobs of another agent", async () => {
		const result = await status({
			events: [message({ agentId: "agent-2" })],
			memory_jobs: [
				job({ agentId: "agent-2", createdAt: ago(2 * DAY) }),
				dead({ jobId: "extraction-e9", agentId: "agent-2" }),
			],
		})

		expectLanes(result, "ok", "ok")
	})

	it("is not held degraded by a failed run that 3.0.2 left", async () => {
		const result = await status({
			events: [message()],
			projection_runs: LANES.map((projectionType) => ({
				agentId: AGENT,
				projectionType,
				status: "failed",
				ts: ago(DAY),
			})),
		})

		expectLanes(result, "ok", "ok")
	})
})
