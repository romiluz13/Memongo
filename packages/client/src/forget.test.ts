import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	MemongoClient,
	MemongoClientError,
	UserIdentityError,
} from "./index.js"

let sent: Array<{ path: string; body: Record<string, unknown> }>
let status: number

beforeEach(() => {
	sent = []
	status = 200
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		sent.push({
			path: new URL(url).pathname,
			body: JSON.parse(String(init?.body)),
		})
		return Response.json(
			status === 200
				? { kind: "preview", token: "digest" }
				: {
						error: {
							code: "FORGET_PREVIEW_STALE",
							message: "events/1",
							ids: ["events/1"],
						},
					},
			{ status },
		)
	})
})
afterEach(() => vi.unstubAllGlobals())

const ids = ["events/1"]
const dana = { scope: "user", scopeRef: "user:dana" }

describe("forget and retract", () => {
	it("previews without a token and deletes with one", async () => {
		const client = new MemongoClient()
		await client.forget({ ids, scope: "user", scopeRef: "user:dana" })
		await client.forget({ ids, token: "digest" })

		expect(sent).toEqual([
			{ path: "/v1/forget", body: { ids, ...dana } },
			{ path: "/v1/forget", body: { ids, token: "digest" } },
		])
	})

	it("surfaces a stale token as a 409 and does not send it again", async () => {
		status = 409

		const stale = await new MemongoClient()
			.forget({ ids, token: "old" })
			.catch((error: unknown) => error)

		expect(stale).toBeInstanceOf(MemongoClientError)
		expect(stale).toMatchObject({
			status: 409,
			code: "FORGET_PREVIEW_STALE",
			ids,
		})
		expect(sent).toHaveLength(1)
	})

	it("addresses a pinned user's own memory", async () => {
		const pinned = new MemongoClient({ userId: "dana" })
		await pinned.forget({ ids })
		await pinned.retract({ ids })

		expect(sent).toEqual([
			{ path: "/v1/forget", body: { ids, ...dana } },
			{ path: "/v1/retract", body: { ids, ...dana } },
		])
	})

	it.each([
		["another user", { userId: "bob" }],
		["another ref", { scopeRef: "user:bob" }],
		["an agent", { agentId: "bob" }],
	])("refuses a pinned client that names %s", async (_name, address) => {
		const pinned = new MemongoClient({ userId: "dana" })

		for (const call of [
			() => pinned.forget({ ids, ...address }),
			() => pinned.retract({ ids, ...address }),
		]) {
			await expect(call()).rejects.toThrow(UserIdentityError)
		}
		expect(sent).toEqual([])
	})
})
