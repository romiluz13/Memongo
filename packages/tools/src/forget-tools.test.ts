import { MemongoClient, UserIdentityError } from "@memongo/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemongoTools } from "./index.js"

let sent: Array<{ path: string; body: Record<string, unknown> }>

beforeEach(() => {
	sent = []
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		sent.push({
			path: new URL(url).pathname,
			body: JSON.parse(String(init?.body)),
		})
		return Response.json({ kind: "preview", token: "digest" })
	})
})
afterEach(() => vi.unstubAllGlobals())

const options = { toolCallId: "call1", messages: [] }
const ids = ["events/1"]
const dana = { scope: "user", scopeRef: "user:dana" }

describe("forget and retract tools", () => {
	it("has retract always and forget only when allowed", () => {
		const client = new MemongoClient()
		for (const tools of [
			createMemongoTools(client),
			createMemongoTools(client, { userId: "dana" }),
			createMemongoTools(client, { allowForget: false }),
		]) {
			expect(tools.memongo_retract).toBeDefined()
			expect(tools.memongo_forget).toBeUndefined()
		}
		expect(
			createMemongoTools(client, { allowForget: true }).memongo_forget,
		).toBeDefined()
	})

	it("stays pinned when forget is allowed, and only then", async () => {
		const tools = createMemongoTools(new MemongoClient(), {
			userId: "dana",
			allowForget: true,
		})

		await tools.memongo_forget.execute?.({ ids }, options)
		await tools.memongo_retract.execute?.({ ids }, options)

		expect(sent).toEqual([
			{ path: "/v1/forget", body: { ids, ...dana } },
			{ path: "/v1/retract", body: { ids, ...dana } },
		])
		await expect(
			(async () =>
				tools.memongo_forget.execute?.(
					{ ids, scopeRef: "user:bob" },
					options,
				))(),
		).rejects.toThrow()
		expect(sent).toHaveLength(2)
	})

	it("sends the token of the preview", async () => {
		const tools = createMemongoTools(new MemongoClient(), {
			allowForget: true,
		})

		await tools.memongo_forget.execute?.({ ids, token: "digest" }, options)

		expect(sent[0]?.body).toEqual({ ids, token: "digest" })
	})

	it("still refuses options that name no user and no switch", () => {
		const client = new MemongoClient()
		for (const given of [
			{},
			{ userId: undefined },
			{ userId: undefined, allowForget: true },
		]) {
			expect(() => createMemongoTools(client, given as never)).toThrow(
				UserIdentityError,
			)
		}
	})
})

describe("an option createMemongoTools does not know", () => {
	it.each(["userid", "user_id", "allowforget"])("refuses %s", (key) => {
		for (const options of [
			{ [key]: "dana", allowForget: true },
			{ userId: "dana", [key]: true },
		]) {
			expect(() =>
				createMemongoTools(new MemongoClient(), options as never),
			).toThrow(key)
		}
	})

	it("refuses a userId that is present and undefined", () => {
		const options = { userId: undefined, allowForget: true } as never

		expect(() => createMemongoTools(new MemongoClient(), options)).toThrow()
		expect(() =>
			createMemongoTools(new MemongoClient({ userId: "dana" }), options),
		).toThrow()
	})
})

describe("options createMemongoTools cannot read in full", () => {
	it.each([
		["null", null],
		["false", false],
		["an empty string", ""],
		["an array", []],
		[
			"an inherited key",
			Object.assign(Object.create({ userid: "dana" }), { allowForget: true }),
		],
		[
			"a class instance",
			new (class {
				allowForget = true
			})(),
		],
		["a symbol key", { allowForget: true, [Symbol("userId")]: "dana" }],
		[
			"a hidden key",
			Object.defineProperty({ allowForget: true }, "userid", {
				value: "dana",
			}),
		],
	])("are refused: %s", (_name, options) => {
		expect(() =>
			createMemongoTools(new MemongoClient(), options as never),
		).toThrow("createMemongoTools")
	})

	it("are accepted as a plain object with no prototype, or left out", () => {
		const bare = Object.assign(Object.create(null), { allowForget: true })

		expect(
			createMemongoTools(new MemongoClient(), bare).memongo_forget,
		).toBeDefined()
		expect(
			createMemongoTools(new MemongoClient(), undefined).memongo_forget,
		).toBeUndefined()
	})
})
