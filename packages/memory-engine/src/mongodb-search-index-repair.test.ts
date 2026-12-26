import { describe, expect, it } from "vitest"
import type { RequiredSearchIndex } from "./mongodb-required-index-manifest.js"
import { repairSearchIndexes } from "./mongodb-search-index-repair.js"
import {
	type RepairRow,
	type RepairTry,
	type RepairSpec,
	SearchIndexRepairClaimLostError,
	type SearchIndexRepairStore,
} from "./mongodb-search-index-repair-types.js"
import { ErasureGateConflictError } from "./mongodb-write-fence.js"

const HOUR = 3_600_000
const TEXT = "p_events_text"
const VECTOR = "p_events_vector"

function entry(name: string): RequiredSearchIndex {
	return {
		collectionName: "p_events",
		name,
		type: name === TEXT ? "search" : "vectorSearch",
		definition: {},
		label: name,
	}
}

/** Stored rows and, per index, the ids it holds; time moves only by sleeping. */
class FakeDeployment implements SearchIndexRepairStore {
	time = 100 * HOUR
	rows = new Map<string, RepairRow>()
	indexed: Record<string, Set<string>> = {
		[TEXT]: new Set(),
		[VECTOR]: new Set(),
	}
	unhealthy = new Set<string>()
	rewritten: string[][] = []
	/** What each rewrite stored about its rows, in the same transaction. */
	savedTries: RepairTry[][] = []
	/** What a rewrite of these ids does to the indexes; the default repairs. */
	onRewrite: (ids: string[]) => void = (ids) => {
		for (const id of ids) this.index(id)
	}
	onSleep: () => void = () => {}
	beforeReread: (ids: string[]) => void = () => {}
	lookups = 0

	add(id: string, row: Partial<RepairRow> = {}, indexed = true) {
		this.rows.set(id, {
			id,
			group: "s",
			changedAt: this.time - HOUR,
			hasText: true,
			bytes: 10,
			...row,
		})
		if (indexed) this.index(id)
	}
	addMany(count: number, name: string, indexed = true) {
		for (let i = 0; i < count; i++) this.add(`${name}${i}`, {}, indexed)
	}
	index(id: string) {
		for (const set of Object.values(this.indexed)) set.add(id)
	}

	async *pages(spec: RepairSpec) {
		if (spec.collection !== "events") return
		const all = [...this.rows.values()]
		for (let i = 0; i < all.length; i += 1000) yield all.slice(i, i + 1000)
	}
	async indexedIds(_: RepairSpec, index: RequiredSearchIndex) {
		this.lookups++
		return new Set(this.indexed[index.name])
	}
	async reread(_: RepairSpec, ids: unknown[]) {
		this.beforeReread(ids.map(String))
		return ids.flatMap((id) => this.rows.get(String(id)) ?? [])
	}
	async rewrite(_: RepairSpec, ids: unknown[], tries: RepairTry[]) {
		this.savedTries.push(tries)
		this.rewritten.push(ids.map(String))
		this.onRewrite(ids.map(String))
	}
	async keepClaim() {}

	run(options: Partial<Parameters<typeof repairSearchIndexes>[0]> = {}) {
		return repairSearchIndexes({
			store: this,
			manifest: [entry(TEXT), entry(VECTOR)],
			prefix: "p_",
			health: async (entries) =>
				entries.map((e) =>
					this.unhealthy.has(e.name)
						? {
								healthy: false,
								index: e.name,
								collection: e.collectionName,
								reason: "index-unavailable",
								cause: "absent",
							}
						: { healthy: true, index: e.name },
				),
			clock: {
				now: () => this.time,
				sleep: async (ms) => {
					this.time += ms
					this.onSleep()
				},
			},
			...options,
		})
	}
	get touched() {
		return this.rewritten.flat().sort()
	}
}

const of = (
	run: Awaited<ReturnType<typeof repairSearchIndexes>>,
	name: string,
) => run.indexes.find((index) => index.index === name)

describe("repairSearchIndexes", () => {
	it("rewrites exactly the rows an index lacks and reports them repaired", async () => {
		const d = new FakeDeployment()
		d.addMany(5, "kept")
		d.add("lost-vector")
		d.indexed[VECTOR].delete("lost-vector")
		d.add("lost-text")
		d.indexed[TEXT].delete("lost-text")

		const run = await d.run()

		expect(d.touched).toEqual(["lost-text", "lost-vector"])
		expect(of(run, VECTOR)).toMatchObject({
			checked: 7,
			missing: 1,
			repaired: 1,
			unresolved: 0,
		})
		expect(of(run, TEXT)).toMatchObject({ missing: 1, repaired: 1 })
		expect(run.complete).toBe(true)
	})

	it("repairs a gap longer than two pages (the 26 December gap)", async () => {
		const d = new FakeDeployment()
		d.addMany(3000, "before")
		d.addMany(2500, "gap", false)
		d.addMany(3000, "after")
		const run = await d.run()
		expect(of(run, VECTOR)).toMatchObject({ missing: 2500, repaired: 2500 })
		expect(Math.max(...d.rewritten.map((batch) => batch.length))).toBe(200)
	})

	it("touches nothing when nothing is missing, and does not wait", async () => {
		const d = new FakeDeployment()
		d.addMany(3, "kept")
		const started = d.time
		expect((await d.run()).complete).toBe(true)
		expect(d.rewritten).toEqual([])
		expect(d.time).toBe(started)
	})

	it("does not expect a fresh row or a row without text", async () => {
		const d = new FakeDeployment()
		d.add("fresh", { changedAt: d.time - 9 * 60_000 }, false)
		d.add("empty", { hasText: false }, false)
		const run = await d.run()
		expect(d.rewritten).toEqual([])
		expect(of(run, VECTOR)).toMatchObject({ checked: 0, missing: 0 })
	})

	it("leaves an index that is catching up alone", async () => {
		const d = new FakeDeployment()
		d.addMany(100, "queued", false)
		let next = 0
		d.onSleep = () => d.index(`queued${next++}`)
		const run = await d.run()
		expect(d.rewritten).toEqual([])
		expect(run.complete).toBe(false)
		expect(of(run, VECTOR)).toMatchObject({
			reason: "catching-up",
			repaired: 0,
		})
	})

	it("counts rows that arrive by themselves as neither missing nor repaired", async () => {
		const d = new FakeDeployment()
		d.addMany(3, "late", false)
		d.onSleep = () => {
			for (const id of d.rows.keys()) d.index(id)
		}
		const run = await d.run()
		expect(d.rewritten).toEqual([])
		expect(run.complete).toBe(true)
		expect(of(run, VECTOR)).toMatchObject({ missing: 0, repaired: 0 })
	})

	it("stops after one batch when nothing comes back", async () => {
		const d = new FakeDeployment()
		d.addMany(900, "stuck", false)
		d.onRewrite = () => {}
		const run = await d.run()
		expect(d.rewritten).toHaveLength(1)
		expect(run.stuck).toEqual([TEXT, VECTOR])
		expect(run.complete).toBe(false)
		expect(of(run, VECTOR)).toMatchObject({
			missing: 900,
			unresolved: 900,
			reason: "not-catching",
		})
	})

	it("does not check an unhealthy index, and still repairs the healthy one", async () => {
		const d = new FakeDeployment()
		d.add("lost", {}, false)
		d.unhealthy.add(TEXT)
		d.onRewrite = (ids) =>
			ids.forEach((id) => {
				d.indexed[VECTOR].add(id)
			})
		const run = await d.run()
		expect(of(run, TEXT)).toMatchObject({ checked: 0, reason: "absent" })
		expect(of(run, VECTOR)).toMatchObject({ missing: 1, repaired: 1 })
		expect(run.complete).toBe(false)
	})

	it("repairs nothing when the index disappears after it was read", async () => {
		const d = new FakeDeployment()
		d.addMany(3, "row")
		for (const set of Object.values(d.indexed)) set.clear()
		d.onSleep = () => {
			d.unhealthy.add(TEXT)
			d.unhealthy.add(VECTOR)
		}
		const run = await d.run()
		expect(d.rewritten).toEqual([])
		expect(of(run, VECTOR)).toMatchObject({ reason: "absent" })
	})

	it("tries a row that never comes back less and less often, even alone", async () => {
		const d = new FakeDeployment()
		d.add("poison", {}, false)
		d.onRewrite = () => {}
		let tries: Awaited<ReturnType<typeof d.run>>["tries"] = []
		const start = d.time
		while (d.time - start < 72 * HOUR) {
			const run = await d.run({ tries })
			tries = run.tries
			expect(of(run, VECTOR)).toMatchObject({ missing: 1, unresolved: 1 })
			d.time += HOUR / 2
		}
		// at 0 h, then after 30 min, 6 h, and every 24 h
		expect(d.rewritten.length).toBeGreaterThanOrEqual(5)
		expect(d.rewritten.length).toBeLessThanOrEqual(6)

		d.add("poison", { changedAt: d.time - HOUR }, false)
		d.onRewrite = (ids) =>
			ids.forEach((id) => {
				d.index(id)
			})
		const run = await d.run({ tries })
		expect(of(run, VECTOR)).toMatchObject({ repaired: 1, unresolved: 0 })
		expect(run.tries).toEqual([])
	})

	it("goes on for the index that works when the other takes in nothing", async () => {
		const d = new FakeDeployment()
		d.addMany(450, "lost", false)
		d.onRewrite = (ids) => {
			for (const id of ids) d.indexed[VECTOR].add(id)
		}
		const run = await d.run()
		expect(of(run, VECTOR)).toMatchObject({ repaired: 450, unresolved: 0 })
		expect(of(run, VECTOR)?.reason).toBeUndefined()
		expect(of(run, TEXT)).toMatchObject({
			repaired: 0,
			unresolved: 450,
			reason: "not-catching",
		})
		expect(run.stuck).toEqual([TEXT])
	})

	it.each([
		["the claim is lost", new SearchIndexRepairClaimLostError()],
		[
			"the agent is being erased",
			new ErasureGateConflictError("agent-1", "test"),
		],
	])("ends the whole run when %s", async (_, error) => {
		const d = new FakeDeployment()
		d.add("lost", {}, false)
		d.rewrite = async () => {
			throw error
		}
		await expect(d.run()).rejects.toBe(error)
	})

	it("does not call a shared index stuck because of one bad row", async () => {
		const d = new FakeDeployment()
		d.add("poison", {}, false)
		d.onRewrite = () => {}
		const run = await d.run()
		expect(of(run, VECTOR)).toMatchObject({ unresolved: 1 })
		expect(of(run, VECTOR)?.reason).toBeUndefined()
		expect(run.stuck).toEqual([])
	})

	it("gets past one large bad row", async () => {
		const d = new FakeDeployment()
		d.add("poison", { bytes: 3_000_000 }, false)
		for (let i = 0; i < 6; i++) d.add(`big${i}`, { bytes: 3_000_000 }, false)
		d.onRewrite = (ids) => {
			for (const id of ids) if (id !== "poison") d.index(id)
		}
		expect(of(await d.run(), VECTOR)).toMatchObject({
			repaired: 6,
			unresolved: 1,
		})
	})

	it("gives up on an index after three batches of large rows came to nothing", async () => {
		const d = new FakeDeployment()
		for (let i = 0; i < 6; i++) d.add(`big${i}`, { bytes: 3_000_000 }, false)
		d.onRewrite = () => {}
		const run = await d.run()
		expect(d.rewritten).toHaveLength(3)
		expect(of(run, VECTOR)).toMatchObject({ reason: "not-catching" })
		expect(run.stuck).toEqual([])
	})

	it("does not add up failures between which rows came back", async () => {
		const d = new FakeDeployment()
		for (let i = 0; i < 12; i++) d.add(`big${i}`, { bytes: 3_000_000 }, false)
		d.onRewrite = (ids) => {
			if (d.rewritten.length % 2 === 0) for (const id of ids) d.index(id)
		}
		const run = await d.run()
		expect(d.rewritten).toHaveLength(12)
		expect(of(run, VECTOR)).toMatchObject({ repaired: 6, unresolved: 6 })
		expect(of(run, VECTOR)?.reason).toBeUndefined()
	})

	it("notices a stuck index although rows of the other one come back", async () => {
		const d = new FakeDeployment()
		d.addMany(1000, "no-text", false)
		d.addMany(1000, "no-vector", false)
		for (let i = 0; i < 1000; i++) {
			d.indexed[VECTOR].add(`no-text${i}`)
			d.indexed[TEXT].add(`no-vector${i}`)
		}
		d.onRewrite = (ids) => {
			for (const id of ids) d.indexed[TEXT].add(id)
		}
		const run = await d.run()
		expect(of(run, TEXT)).toMatchObject({ repaired: 1000, unresolved: 0 })
		expect(of(run, VECTOR)).toMatchObject({
			unresolved: 1000,
			reason: "not-catching",
		})
		expect(run.stuck).toEqual([VECTOR])
		// One mixed batch, then only the rows the text index lacks.
		expect(d.touched.length).toBeLessThan(1_300)
	})

	it("stores a rewrite as tried before it knows the outcome", async () => {
		const d = new FakeDeployment()
		d.addMany(150, "lost", false)
		const controller = new AbortController()
		d.onRewrite = () => controller.abort()
		await expect(d.run({ signal: controller.signal })).rejects.toThrow()
		const saved = d.savedTries[0]
		expect(saved).toHaveLength(150)

		const next = await d.run({ tries: saved })
		expect(d.rewritten).toHaveLength(1)
		expect(of(next, VECTOR)).toMatchObject({ missing: 150, unresolved: 150 })
	})

	it("ignores a retry time that a wrong clock put far ahead", async () => {
		const d = new FakeDeployment()
		d.add("lost", {}, false)
		const tries = [
			{
				collection: "events",
				id: "lost",
				tries: 1,
				changedAt: d.time - HOUR,
				nextAt: d.time + 8760 * HOUR,
			},
		]
		expect(of(await d.run({ tries }), VECTOR)).toMatchObject({ repaired: 1 })
	})

	it("does not call a row repaired that was edited during the wait", async () => {
		const d = new FakeDeployment()
		d.add("edited", {}, false)
		d.add("emptied", {}, false)
		d.onRewrite = () => {
			d.add("edited", { changedAt: d.time }, false)
			d.add("emptied", { hasText: false }, false)
		}
		expect(of(await d.run(), VECTOR)).toMatchObject({
			repaired: 0,
			unresolved: 0,
		})
	})

	it("reports no gap for an index that was dropped while it was read", async () => {
		const d = new FakeDeployment()
		d.addMany(3, "row")
		d.indexed[TEXT].clear()
		d.onSleep = () => {
			d.unhealthy.add(TEXT)
		}
		expect(of(await d.run(), TEXT)).toMatchObject({
			missing: 0,
			reason: "absent",
		})
	})

	it("does not limit an index that lacks nothing", async () => {
		const d = new FakeDeployment()
		d.addMany(6000, "lost", false)
		for (const id of d.rows.keys()) d.indexed[TEXT].add(id)
		const run = await d.run()
		expect(of(run, VECTOR)).toMatchObject({ reason: "row-limit" })
		expect(of(run, TEXT)?.reason).toBeUndefined()
	})

	it("remembers a failed row while one of the indexes is unhealthy", async () => {
		const d = new FakeDeployment()
		d.add("poison", {}, false)
		d.onRewrite = () => {}
		const { tries } = await d.run()
		d.unhealthy.add(VECTOR)
		d.indexed[TEXT].add("poison")
		expect((await d.run({ tries })).tries).toEqual(tries)
	})

	it("does not call a row repaired in an index lost during the wait", async () => {
		const d = new FakeDeployment()
		d.add("lost", {}, false)
		let sleeps = 0
		d.onSleep = () => {
			// The first four sleeps are before the rewrite.
			if (++sleeps === 5) d.unhealthy.add(TEXT)
		}
		const run = await d.run()
		expect(of(run, TEXT)).toMatchObject({
			missing: 1,
			repaired: 0,
			unresolved: 1,
			reason: "absent",
		})
		expect(of(run, VECTOR)).toMatchObject({ repaired: 1 })
	})

	it("says it is not finished when more rows were missing than one run takes", async () => {
		const d = new FakeDeployment()
		d.addMany(6000, "lost", false)
		const run = await d.run()
		expect(of(run, VECTOR)).toMatchObject({
			repaired: 5000,
			reason: "row-limit",
		})
		expect(run.complete).toBe(false)
	})

	it("is not complete when the sampled rows arrive but others were left out", async () => {
		const d = new FakeDeployment()
		d.addMany(6000, "lost", false)
		d.beforeReread = (ids) =>
			ids.forEach((id) => {
				d.index(id)
			})
		const run = await d.run()
		expect(d.rewritten).toEqual([])
		expect(run.complete).toBe(false)
		expect(of(run, VECTOR)).toMatchObject({ reason: "row-limit" })
	})

	it("does not check an index the caller knows to be stuck", async () => {
		const d = new FakeDeployment()
		d.add("lost", {}, false)
		const run = await d.run({ stuck: (index) => index === VECTOR })
		expect(of(run, VECTOR)).toMatchObject({
			checked: 0,
			reason: "not-catching",
		})
		expect(of(run, TEXT)).toMatchObject({ repaired: 1 })
	})

	it("looks a large group up once, not once per page", async () => {
		const d = new FakeDeployment()
		d.addMany(5000, "fact")
		await d.run()
		expect(d.lookups).toBe(2)
	})

	it("does not count a row deleted during the run", async () => {
		const d = new FakeDeployment()
		d.addMany(2, "lost", false)
		d.onRewrite = () => {
			d.rows.delete("lost0")
			d.index("lost1")
		}
		const run = await d.run()
		expect(of(run, VECTOR)).toMatchObject({ repaired: 1, unresolved: 0 })
		expect(run.tries).toEqual([])
	})

	it("limits a batch by the size of its text", async () => {
		const d = new FakeDeployment()
		for (let i = 0; i < 6; i++) d.add(`big${i}`, { bytes: 3_000_000 }, false)
		await d.run()
		expect(d.rewritten.map((batch) => batch.length)).toEqual([1, 1, 1, 1, 1, 1])
	})

	it("stops at once when aborted", async () => {
		const d = new FakeDeployment()
		d.addMany(900, "lost", false)
		const controller = new AbortController()
		d.onRewrite = (ids) => {
			ids.forEach((id) => {
				d.index(id)
			})
			controller.abort()
		}
		await expect(d.run({ signal: controller.signal })).rejects.toThrow()
		expect(d.rewritten).toHaveLength(1)
	})
})
