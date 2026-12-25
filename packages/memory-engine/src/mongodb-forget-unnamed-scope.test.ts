import { afterEach, describe, expect, it, vi } from "vitest"
import type { MongoDBManagerHost } from "./mongodb-manager-host.js"
import { MongoDBManagerLifecycleOps } from "./mongodb-manager-lifecycle.js"
import { resolveScopeRef } from "./mongodb-scope.js"
import {
	AGENT,
	forgetFake,
	message,
	PREFIX,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"

const workspaceDir = "/no/such/workspace"

function lifecycle(fake: ReturnType<typeof forgetFake>) {
	return new MongoDBManagerLifecycleOps({
		db: fake.db,
		prefix: PREFIX,
		agentId: AGENT,
		workspaceDir,
	} as unknown as MongoDBManagerHost)
}

afterEach(() => vi.unstubAllEnvs())

describe("forget and retract that name no scope", () => {
	it("reach what a write that names none stored in a workspace", async () => {
		vi.stubEnv("MEMONGO_DEFAULT_SCOPE", "workspace")
		const fake = forgetFake()
		const scope = "workspace" as const
		const scopeRef = resolveScopeRef({ scope, agentId: AGENT, workspaceDir })
		await seedMessages(
			fake,
			message("w1", "the build runs at noon", { scope, scopeRef }),
		)
		const ids = ["events/w1"]

		await expect(lifecycle(fake).forget({ ids })).resolves.toMatchObject({
			items: [{ id: "events/w1" }],
			missing: [],
		})
		await expect(lifecycle(fake).retract({ ids })).resolves.toMatchObject({
			retracted: ids,
			missing: [],
		})
	})

	it.each(["user", "session", "tenant"] as const)(
		"ask for scopeRef when the %s scope has none",
		async (scope) => {
			const ids = ["events/1"]
			const refusal = {
				name: "ScopeRefMissingError",
				message: expect.stringContaining("scopeRef is required"),
			}
			for (const [env, named] of [
				[scope, {}],
				["", { scope }],
			] as const) {
				vi.stubEnv("MEMONGO_DEFAULT_SCOPE", env)
				const ops = lifecycle(forgetFake())

				await expect(ops.forget({ ...named, ids })).rejects.toMatchObject(
					refusal,
				)
				await expect(ops.retract({ ...named, ids })).rejects.toMatchObject(
					refusal,
				)
			}
		},
	)
})
