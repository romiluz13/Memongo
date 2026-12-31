// A collection added to the whole erase must be considered by the user erase.
// The two lists stay apart: their filters and their order differ.

import { expect, it } from "vitest"
import { agentKeyedCollections } from "./mongodb-erasure.js"
import { eraseUser } from "./mongodb-user-erasure.js"
import { createStatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

/** What an agent's erase deletes that no user erase does, and why. */
const HOLDS_NO_USER: Record<string, string> = {
	files: "the index of the files the operator syncs",
	// Their relevance_artifacts go with them.
	relevance_runs: "search diagnostics with no scope ref, which expire",
	relevance_regressions: "score baselines of the agent",
	ingest_runs: "counts and statuses of imports",
	projection_runs: "counts and statuses of projections",
	lane_coverage: "which search lanes of the agent hold data",
	memory_cost_ledger: "token and operation counts per day",
	memory_telemetry: "durations and counts per operation, which expire",
}

it("a user erase sweeps every collection of an agent that can hold a user", async () => {
	const fake = createStatefulMongoFake({ prefix: "test_" })

	const receipt = await eraseUser({
		db: fake.db,
		prefix: "test_",
		agentId: "agent-a",
		userId: "dana",
	})

	const swept = receipt.receipts.map((entry) => entry.collection)
	expect([...swept, ...Object.keys(HOLDS_NO_USER)].sort()).toEqual(
		agentKeyedCollections("agent-a")
			.map((target) => target.collection)
			.sort(),
	)
})
