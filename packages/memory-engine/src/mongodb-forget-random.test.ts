import { expect, it } from "vitest"
import { forgetMemories } from "./mongodb-forget.js"
import type { ForgetPreview, ForgetReceipt } from "./mongodb-forget.js"
import { makeEntityId } from "./mongodb-graph.js"
import { writeProcedure } from "./mongodb-procedures.js"
import { retractMemories } from "./mongodb-retract.js"
import { writeStructuredMemory } from "./mongodb-structured-memory.js"
import {
	admit,
	AGENT,
	forgetFake,
	message,
	PARTITION,
	PREFIX,
	seedMessages,
} from "./test-helpers/forget-fixtures.js"
import type { StatefulMongoFake } from "./test-helpers/stateful-mongo-fake.js"

const RUNS = Number(process.env.FORGET_RANDOM_RUNS ?? 80)
const DERIVED = [
	"structured_mem",
	"structured_mem_revisions",
	"procedures",
	"procedure_revisions",
	"memory_mutations",
]
const GRAPH = ["entities", "relations", "entity_links"]
const OTHER = { scope: "user" as const, scopeRef: "user:b" }

/** Seeded, so a failing run can be run again. */
function random(seed: number) {
	let state = seed
	const next = () => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	const pick = <T>(rows: T[]): T => rows[Math.floor(next() * rows.length)]
	return { next, pick }
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 1))

async function history(seed: number) {
	const { next, pick } = random(seed)
	const fake = forgetFake()
	const ids = ["m1", "m2", "m3", "m4"].slice(0, 2 + Math.floor(next() * 3))
	await seedMessages(
		fake,
		...ids.map((id, i) =>
			message(id, `body of ${id} only`, { sessionId: `s${i}` }),
		),
	)
	const base = { db: fake.db, prefix: PREFIX }
	/** Every text a message gave a row; the row's other text has no writer. */
	const written: Array<{ text: string; by: string }> = []
	let serial = 0
	const token = (by: string | undefined) => {
		const text = `token${++serial}x`
		if (by) written.push({ text, by })
		return text
	}

	const last = new Map<string, { value: string; day: number }>()
	const step = async (key: string, procedure: boolean) => {
		const id = procedure ? `procedure:${key}` : `structured:fact:${key}`
		const now = last.get(key)
		const op = now
			? pick(["new", "new", "same", "retract", "expire", "direct"])
			: pick(["new", "direct"])
		if (op === "retract") {
			await retractMemories({
				...base,
				agentId: AGENT,
				...PARTITION,
				ids: [id],
				admission: await admit(fake),
			})
			return
		}
		if (op === "expire") {
			const rows = procedure ? "procedures" : "structured_mem"
			const identity = procedure ? { procedureId: key } : { key }
			await fake.collection(rows).deleteMany({ ...identity, ...PARTITION })
			return
		}
		const by = op === "direct" ? undefined : pick(ids)
		const value = op === "same" && now ? now.value : token(by)
		if (op === "same" && by) written.push({ text: value, by })
		const note = next() < 0.4 ? token(by) : undefined
		const day = op === "same" && now ? now.day : serial + 1
		const common = {
			agentId: AGENT,
			...PARTITION,
			...(by ? { sourceEventIds: [by] } : {}),
		}
		if (procedure)
			await writeProcedure({
				...base,
				embeddingMode: "automated",
				entry: {
					procedureId: key,
					name: `name ${key}`,
					steps: [value],
					...(note ? { triggerQueries: [note] } : {}),
					...common,
				},
			})
		else
			await writeStructuredMemory({
				...base,
				embeddingMode: "automated",
				entry: {
					type: "fact",
					key,
					value,
					...(note ? { context: note } : {}),
					validFrom: new Date(Date.UTC(2026, 0, day)),
					...common,
				},
			})
		await pause()
		last.set(key, { value, day })
	}
	for (const [key, procedure] of [
		["pin", false],
		["door", false],
		["open", true],
	] as const)
		for (let i = 0; i < 2 + Math.floor(next() * 4); i++)
			await step(key, procedure)

	await writeStructuredMemory({
		...base,
		embeddingMode: "automated",
		entry: {
			type: "fact",
			key: "pin",
			value: "theirs",
			agentId: AGENT,
			...OTHER,
			sourceEventIds: ids,
		},
	})

	const owner = { agentId: AGENT, ...PARTITION }
	const names = ["Dana", "Omer", "Noa"]
	const entityId = (name: string) =>
		makeEntityId(name, "person", AGENT, PARTITION.scope, PARTITION.scopeRef)
	const sources = () => {
		const some = ids.filter(() => next() < 0.45)
		return some.length > 0 ? some : [pick(ids)]
	}
	for (const name of names) {
		const sourceEventIds = sources()
		await fake.collection("entities").insertOne({
			...owner,
			entityId: entityId(name),
			name,
			type: "person",
			aliases: [token(pick(sourceEventIds))],
			metadata: { note: token(pick(sourceEventIds)) },
			sourceEventIds,
		})
	}
	for (const collection of ["relations", "entity_links"])
		for (const [from, to] of [
			["Dana", "Omer"],
			["Omer", "Noa"],
		]) {
			const sourceEventIds = sources()
			await fake.collection(collection).insertOne({
				...owner,
				fromEntityId: entityId(from),
				toEntityId: entityId(to),
				type: "knows",
				provenance: { rationale: token(pick(sourceEventIds)) },
				sourceEventIds,
			})
		}
	return { fake, ids, written, next, pick }
}

const identityOf = (row: Record<string, unknown>) =>
	row.procedureId
		? `procedure:${row.procedureId}`
		: `structured:fact:${row.key}`

function rowsOfScope(fake: StatefulMongoFake, names: string[]) {
	return names.flatMap((name) =>
		fake
			.all(name)
			.filter(
				(row) =>
					row.collectionName !== "forget" && row.scopeRef !== OTHER.scopeRef,
			),
	)
}

async function failures(seed: number): Promise<string[]> {
	const { fake, ids, written, next, pick } = await history(seed)
	const call = async (passed: string[], token?: string) =>
		forgetMemories({
			db: fake.db,
			prefix: PREFIX,
			agentId: AGENT,
			...PARTITION,
			ids: passed,
			token,
			admission: await admit(fake),
		})
	const theirs = () =>
		JSON.stringify(
			DERIVED.flatMap((name) =>
				fake.all(name).filter((row) => JSON.stringify(row).includes("theirs")),
			),
		)
	const before = theirs()
	const found: string[] = []
	const gone = new Set<string>()
	const order = [...ids].sort(() => next() - 0.5)
	for (const eventId of order.slice(0, 1 + Math.floor(next() * 3))) {
		const current = () =>
			new Set(
				rowsOfScope(fake, ["structured_mem", "procedures"]).map(identityOf),
			)
		const held = current()
		const graph = rowsOfScope(fake, GRAPH).map((row) => JSON.stringify(row))
		const shown = (await call([`events/${eventId}`])) as ForgetPreview
		const listed = shown.items.map((item) => item.id)
		const passed = pick([listed, [`events/${eventId}`]])
		const receipt = (await call(passed, shown.token)) as ForgetReceipt
		gone.add(eventId)

		for (const id of receipt.forgotten)
			if (!listed.includes(id)) found.push(`deleted, not previewed: ${id}`)
		for (const id of held)
			if (!current().has(id) && !listed.includes(id))
				found.push(`lost, not previewed: ${id}`)
		const kept = rowsOfScope(fake, GRAPH).map((row) => JSON.stringify(row))
		if (
			graph.some((row) => !kept.includes(row)) &&
			!shown.related.some((row) => row.kind === "derived")
		)
			found.push("graph rows changed, no line in the preview")

		const said = JSON.stringify([shown, receipt])
		const rows = JSON.stringify(rowsOfScope(fake, [...DERIVED, ...GRAPH]))
		for (const { text, by } of written)
			if (gone.has(by) && rows.includes(`${text}`) && !said.includes(text))
				found.push(`after ${eventId}: ${text} of ${by} stayed`)
		if (theirs() !== before) found.push("another scope changed")
		if (said.includes("theirs")) found.push("another scope disclosed")
	}
	return found
}

it("leaves no forgotten text unnamed, and deletes only what it showed", async () => {
	const bad: Array<[number, string[]]> = []
	for (let seed = 1; seed <= RUNS; seed++) {
		const found = await failures(seed)
		if (found.length > 0) bad.push([seed, found])
	}
	expect(bad).toEqual([])
}, 120_000)
