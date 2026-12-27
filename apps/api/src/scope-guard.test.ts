// 4.5.2 found five routes that never checked their scope: an unknown one was
// dropped, and the request then covered more memory than it named. The routes
// come from the shared contract, so a new one that lists its scope or scopeRef
// there is tested too; it may need a sample of its required fields.
import { MEMONGO_API_ROUTES } from "@memongo/lib"
import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createV1Router } from "./routes/v1.js"

const engine = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock(
	"@memongo/memory-bridge",
	() =>
		new Proxy(
			{},
			{
				get: (_target, key) =>
					key === "then"
						? undefined
						: String(key).startsWith("memongoBridge")
							? engine
							: () => false,
				has: (_target, key) => key !== "then",
			},
		),
)
beforeEach(() => vi.clearAllMocks())

const REQUIRED: Record<string, unknown> = {
	query: "diet",
	datasetPath: "imports/history.json",
	ids: ["event:1"],
	kind: "topic-brief",
	eventId: "event-1",
	content: "no nuts",
	role: "user",
	body: "no nuts",
	events: [{ role: "user", body: "no nuts" }],
	factId: "fact-1",
	collection: "structured_mem",
}
const SAMPLE: Record<string, Record<string, unknown>> = {
	"/v1/discovery-projection": { query: "diet" },
	"/v1/write-structured": {
		entry: { type: "fact", key: "diet", value: "no nuts" },
	},
	"/v1/write-procedure": {
		entry: { procedureId: "p", name: "Deploy", steps: ["ship"] },
	},
}

const routes = MEMONGO_API_ROUTES.filter((route) =>
	[...route.requiredFields, ...route.optionalFields].some(
		(field) => field === "scope" || field === "scopeRef",
	),
)

async function send(
	route: (typeof routes)[number],
	target: { scope: string; scopeRef?: string },
) {
	const input: Record<string, unknown> = {
		...Object.fromEntries(
			route.requiredFields.map((field) => [field, REQUIRED[field]]),
		),
		...SAMPLE[route.path],
		scopeRef: undefined,
		...target,
	}
	for (const [field, value] of Object.entries(input)) {
		if (value === undefined) delete input[field]
	}
	const app = new Hono().route("/v1", createV1Router())
	return route.method === "get"
		? app.request(
				`${route.path}?${new URLSearchParams(input as Record<string, string>)}`,
			)
		: app.request(route.path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(input),
			})
}

describe.each(routes)("$method $path", (route) => {
	it("runs with a known scope", async () => {
		await send(route, { scope: "user", scopeRef: "user:dana" })

		expect(engine).toHaveBeenCalled()
	})

	it.each([
		{ scope: "users", scopeRef: "user:dana" },
		{ scope: "users" },
		{ scope: "user" },
	])("refuses %j before anything runs", async (target) => {
		const response = await send(route, target)

		expect(response.status).toBe(400)
		expect(engine).not.toHaveBeenCalled()
	})
})

it("imports with a session scope and no id: each conversation has its own", async () => {
	const app = new Hono().route("/v1", createV1Router())
	const response = await app.request("/v1/import/conversations", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ datasetPath: "a.json", scope: "session" }),
	})

	expect(response.status).toBe(200)
})
