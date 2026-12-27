import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MemongoClient, type MemongoClientOptions } from "./client.js"

function response(status: number, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify({ results: [] }), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	})
}

/** Settles only when the request is aborted, like a hung server. */
function hang(init?: RequestInit) {
	return new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
	})
}

function client(options: MemongoClientOptions) {
	return new MemongoClient({ baseUrl: "http://127.0.0.1:3100", ...options })
}

/** The call's outcome and the fake-clock time it took. */
async function settle(call: Promise<unknown>) {
	const startedAt = Date.now()
	let outcome: { value: unknown; ms: number } | undefined
	call
		.catch((err: unknown) => err)
		.then((value) => {
			outcome = { value, ms: Date.now() - startedAt }
		})
	await vi.advanceTimersByTimeAsync(60_000)
	if (!outcome) throw new Error("the call never settled")
	return outcome
}

describe("totalTimeoutMs", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		// AbortSignal.timeout runs on a native clock that fake timers miss.
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			const controller = new AbortController()
			setTimeout(
				() => controller.abort(new DOMException("timed out", "TimeoutError")),
				ms,
			)
			return controller.signal
		})
	})
	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	it("returns the server's answer at once when the wait would not fit", async () => {
		const fetchMock = vi.fn(async () => response(429, { "Retry-After": "5" }))
		vi.stubGlobal("fetch", fetchMock)

		const { value, ms } = await settle(
			client({ totalTimeoutMs: 1_000 }).status(),
		)

		expect(value).toMatchObject({ name: "MemongoClientError", status: 429 })
		expect(ms).toBe(0)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it("still retries when the wait fits", async () => {
		const fetchMock = vi
			.fn(async () => response(200))
			.mockImplementationOnce(async () => response(503))
		vi.stubGlobal("fetch", fetchMock)

		const { value } = await settle(client({ totalTimeoutMs: 1_000 }).status())

		expect(value).toEqual({ results: [] })
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it("stops a slow attempt when the total runs out, retries included", async () => {
		const fetchMock = vi
			.fn((_url: string, init?: RequestInit) => hang(init))
			.mockImplementationOnce(async () => response(503))
		vi.stubGlobal("fetch", fetchMock)

		const { value, ms } = await settle(
			client({ totalTimeoutMs: 1_000 }).status(),
		)

		expect((value as Error).name).toBe("TimeoutError")
		expect(ms).toBe(1_000)
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it("stops a slow response body when the total runs out", async () => {
		vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => ({
			ok: true,
			json: () => hang(init),
		}))

		const { value, ms } = await settle(
			client({ totalTimeoutMs: 1_000 }).status(),
		)

		expect((value as Error).name).toBe("TimeoutError")
		expect(ms).toBe(1_000)
	})

	it("keeps timeoutMs as the limit of each attempt", async () => {
		vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => hang(init))

		const { ms } = await settle(
			client({ timeoutMs: 200, totalTimeoutMs: 1_000 }).status(),
		)

		expect(ms).toBe(200)
	})

	it("changes nothing when it is not set", async () => {
		const fetchMock = vi
			.fn(async () => response(200))
			.mockImplementationOnce(async () => response(429, { "Retry-After": "5" }))
		vi.stubGlobal("fetch", fetchMock)

		const { value, ms } = await settle(client({}).status())

		expect(value).toEqual({ results: [] })
		expect(ms).toBe(5_000)
	})

	it("does not retry a write without an idempotency key, and reuses the key of one that has it", async () => {
		const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
			response(503),
		)
		vi.stubGlobal("fetch", fetchMock)
		const limited = client({ totalTimeoutMs: 10_000 })

		await settle(limited.consolidate({ agentId: "a1" }))
		expect(fetchMock).toHaveBeenCalledTimes(1)

		fetchMock.mockClear()
		await settle(limited.add({ content: "hello", customId: "msg-1" }))
		const keys = fetchMock.mock.calls.map(
			([, init]) =>
				(init?.headers as Record<string, string>)["Idempotency-Key"],
		)
		expect(keys).toEqual(["msg-1", "msg-1", "msg-1"])
	})

	it("reports a timeout in silent mode instead of throwing", async () => {
		vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => hang(init))

		const { value, ms } = await settle(
			client({ totalTimeoutMs: 1_000, silent: true }).search({ query: "q" }),
		)

		expect(value).toMatchObject({ results: [] })
		expect(ms).toBe(1_000)
	})
})
