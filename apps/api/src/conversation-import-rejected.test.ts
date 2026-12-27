import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// #99: a dataset with no valid conversation is the caller's mistake. The engine
// throws ConversationImportRejectedError with value-free diagnostics; the route
// answers 422 with them, never a 500.

const bridge = vi.hoisted(() => ({
	memongoBridgeImportConversations: vi.fn(),
}))
vi.mock(
	"@memongo/memory-bridge",
	() =>
		new Proxy(bridge, {
			get(target, key) {
				if (key === "then") return undefined
				if (key in target) return target[key as keyof typeof target]
				return vi.fn(() => {
					throw new Error("unexpected bridge call")
				})
			},
		}),
)

import { createApp } from "./app.js"
import { openApiSpec } from "./openapi-spec.js"

const REJECTIONS = [
	{ line: 1, conversationIndex: 0, turnIndex: 0, reason: "invalid-role" },
	{ line: 1, conversationIndex: 0, turnIndex: null, reason: "no-valid-turns" },
]

// The shape the engine throws (mongodb-conversation-dataset.ts).
function rejectedImport(): Error {
	return Object.assign(
		new Error(
			"conversation dataset contains no valid conversations (invalid-role=1, no-valid-turns=1)",
		),
		{
			name: "ConversationImportRejectedError",
			failedLines: 2,
			rejectedTurns: 1,
			rejectedConversations: 1,
			rejections: REJECTIONS,
		},
	)
}

beforeEach(() => {
	vi.resetAllMocks()
	vi.stubEnv("MEMONGO_API_KEY", "fixture-admin")
	vi.stubEnv("MEMONGO_API_SCOPED_KEYS", "")
	vi.stubEnv("MEMONGO_API_RATE_LIMIT", "0")
	vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

function importDataset() {
	return createApp().request("/v1/import/conversations", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer fixture-admin",
		},
		body: JSON.stringify({ agentId: "owner", datasetPath: "/tmp/bad.json" }),
	})
}

describe("an import with no valid conversation", () => {
	// MCP and SDK users see the message, not the fields beside `error`.
	it("answers 422 with the reasons in the message and the diagnostics", async () => {
		bridge.memongoBridgeImportConversations.mockRejectedValue(rejectedImport())

		const res = await importDataset()

		expect(res.status).toBe(422)
		await expect(res.json()).resolves.toEqual({
			error: {
				code: "CONVERSATION_IMPORT_REJECTED",
				message:
					"conversation dataset contains no valid conversations (invalid-role=1, no-valid-turns=1); nothing was imported",
			},
			failedLines: 2,
			rejectedTurns: 1,
			rejectedConversations: 1,
			rejections: REJECTIONS,
		})
	})

	it("documents the diagnostics in the OpenAPI spec", () => {
		const response = (
			openApiSpec.paths["/v1/import/conversations"].post.responses as Record<
				string,
				unknown
			>
		)["422"]
		expect(JSON.stringify(response)).toContain('"rejections"')
		expect(JSON.stringify(response)).toContain("#/components/schemas/ApiError")
	})

	it("keeps any other failure a 500", async () => {
		bridge.memongoBridgeImportConversations.mockRejectedValue(
			new Error("write failed"),
		)

		const res = await importDataset()

		expect(res.status).toBe(500)
	})
})
