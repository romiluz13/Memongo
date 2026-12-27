import type { MemongoConfig } from "@memongo/lib"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MODEL = "memory.mongodb.graph.entityExtraction.model"
const TIMEOUT = "memory.mongodb.graph.entityExtraction.timeoutMs"

function config(entityExtraction: Record<string, unknown>): MemongoConfig {
	return {
		memory: {
			backend: "mongodb",
			mongodb: {
				uri: "mongodb://127.0.0.1:27017",
				graph: { entityExtraction },
			},
		},
	} as unknown as MemongoConfig
}

describe("settings that are accepted but do nothing", () => {
	let warn: ReturnType<typeof vi.spyOn>
	// The warning is once per process, so each case loads the module afresh.
	let resolve: typeof import("./backend-config.js").resolveMemoryBackendConfig

	beforeEach(async () => {
		vi.resetModules()
		warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		resolve = (await import("./backend-config.js")).resolveMemoryBackendConfig
	})

	afterEach(() => {
		warn.mockRestore()
	})

	const boot = (entityExtraction: Record<string, unknown>) =>
		resolve({ cfg: config(entityExtraction), agentId: "main" })
	const warnings = () => warn.mock.calls.map((call) => String(call[0]))

	it.each([
		["model", "any-model", MODEL],
		["timeoutMs", 5000, TIMEOUT],
	])("boots with entityExtraction.%s and warns", (key, value, setting) => {
		expect(boot({ [key]: value }).mongodb).toBeDefined()

		expect(warnings()).toHaveLength(1)
		expect(warnings()[0]).toContain(setting)
		expect(warnings()[0]).toContain("does nothing")
		expect(warnings()[0]).toContain("refused in the next major version")
	})

	it("names both in one warning, once, however often the config is read", () => {
		for (let call = 0; call < 3; call++) {
			boot({ model: "any-model", timeoutMs: 100 })
		}

		expect(warnings()).toHaveLength(1)
		expect(warnings()[0]).toContain(MODEL)
		expect(warnings()[0]).toContain(TIMEOUT)
	})

	it("keeps the value out of the warning", () => {
		boot({ model: "mongodb+srv://user:s3cret@host.example.net" })

		expect(warnings()[0]).not.toContain("s3cret")
		expect(warnings()[0]).not.toContain("host.example.net")
	})

	it("says nothing when neither is set", () => {
		boot({ method: "regex" })

		expect(warnings()).toEqual([])
	})
})
