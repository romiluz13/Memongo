// A document too large for one MongoDB transaction (#71).
import type { ClientSession, Document } from "mongodb"
import { describe, expect, it, vi } from "vitest"
import type { KBDocument } from "./mongodb-kb.js"
import {
	promoteQuarantined,
	rejectQuarantined,
} from "./mongodb-quarantine-review.js"
import {
	ATTACK,
	type ImportPath,
	lines,
	PATH,
	setup,
	text,
	WRITES_PER_TRANSACTION,
} from "./test-helpers/large-import-world.js"

const CHANGED =
	"the document changed since this import started; import it again"
const OLD = text("old", 1_150)
const NEW = text("new", 620)
const OTHER = text("other", 580)

/** Ends the process, as far as the import can tell, before transaction `at`. */
const stopBefore = (at: number) => async (number: number) => {
	if (number === at) throw new Error("stopped")
}

describe.each<ImportPath>(["plain", "fenced"])(
	"a document too large for one transaction, %s path",
	(path) => {
		it.each([
			["replaces the stored version", OLD, NEW, false],
			["replaces it with a longer one", NEW, OLD, false],
			["replaces the same text when forced", NEW, NEW, true],
			["replaces a large version with a small one", OLD, text("new", 3), false],
		])("%s", async (_name, before, after, force) => {
			const { ingest, seed, expectStored, units } = setup()
			await seed(before)
			await vi.waitFor(() => expect(units()).toBe(before.split("\n").length))
			const result = await ingest(path, after, { force })
			const stored = after.split("\n").length
			expect(result).toMatchObject({
				errors: [],
				documentsProcessed: 1,
				chunksCreated: stored,
			})
			expectStored(after)
			await vi.waitFor(() =>
				expect(units()).toBe(before.split("\n").length + stored),
			)
		})

		it("gives up on the single transaction after three attempts", async () => {
			const { control, ingest, seed } = setup()
			await seed(OLD)
			let attempts = 0
			control.before = async (number) => {
				if (number === 2) attempts = control.attempts
			}
			await ingest(path, NEW)
			expect(attempts).toBe(3)
		})

		it("stays one transaction when MongoDB refuses it twice and then takes it", async () => {
			const { control, ingest, seed, expectStored } = setup()
			await seed(text("old", 20))
			control.pressure = 2
			expect((await ingest(path, text("new", 510))).errors).toEqual([])
			expectStored(text("new", 510))
			// The fenced path clears the search cache in a second one.
			expect(control.transactions).toBe(path === "fenced" ? 2 : 1)
		})

		it("never imports a small document in steps", async () => {
			const { control, ingest, seed, expectStored } = setup()
			await seed(text("old", 20))
			control.pressure = Number.POSITIVE_INFINITY
			const result = await ingest(path, text("new", 30))
			expect(result.errors).toEqual([
				expect.stringContaining("oldest pinned transaction ID"),
			])
			expect(control.transactions).toBe(1)
			expectStored(text("old", 20))
		})

		// 1 is the single try, 2 the claim, 3-4 the new chunks, 5-6 the old
		// ones, 7 the end.
		describe.each([2, 3, 4, 5, 6, 7])("stopped before step %i", (at) => {
			it.each([
				["the same text", NEW],
				["another text", OTHER],
				["the old text", OLD],
			])("is whole again after an import of %s", async (_name, next) => {
				const { control, ingest, seed, document, expectStored } = setup()
				await seed(OLD)
				control.before = stopBefore(at)
				const stopped = await ingest(path, NEW)
				expect(stopped).toMatchObject({
					errors: ["book.md: stopped"],
					documentsProcessed: 0,
					chunksCreated: 0,
				})
				expect(document().chunksComplete).toBe(at === 2)
				control.reset()
				expect((await ingest(path, next)).errors).toEqual([])
				expectStored(next)
			})
		})

		describe.each([2, 3, 4, 5, 6, 7])(
			"another import runs before step %i",
			(at) => {
				it.each([
					["the same text", NEW],
					["another text", OTHER],
				])("with %s, and only that one counts", async (_name, theirs) => {
					const { control, ingest, seed, expectStored } = setup()
					await seed(OLD)
					control.before = async (number) => {
						if (number !== at) return
						control.before = async () => {}
						expect((await ingest(path, theirs)).errors).toEqual([])
					}
					const result = await ingest(path, NEW)
					expect(result.errors).toEqual([`book.md: ${CHANGED}`])
					expect(result.documentsProcessed).toBe(0)
					expectStored(theirs)
				})
			},
		)

		it("finishes a large document that was claimed for a small text", async () => {
			const { control, ingest, seed, document, expectStored } = setup()
			await seed(OLD)
			control.before = stopBefore(4)
			await ingest(path, text("new", 10))
			expect(document()).toMatchObject({
				chunkCount: 10,
				chunksComplete: false,
			})
			control.reset()
			expect((await ingest(path, text("new", 10))).errors).toEqual([])
			expectStored(text("new", 10))
		})
	},
)

describe("a large document on the fenced path", () => {
	it("is imported when nothing is stored", async () => {
		const { ingest, expectStored, units } = setup()
		const result = await ingest("fenced", OLD)
		expect(result).toMatchObject({ errors: [], chunksCreated: 1_150 })
		expectStored(OLD)
		expect(units()).toBe(1_150)
	})

	it("is not stored twice when another import stores the path first", async () => {
		const { control, ingest, expectStored } = setup()
		control.before = async (number) => {
			if (number !== 2) return
			control.before = async () => {}
			await ingest("fenced", OTHER)
		}
		expect((await ingest("fenced", OLD)).errors).toEqual([
			`book.md: ${CHANGED}`,
		])
		expectStored(OTHER)
	})

	it("stores nothing over another import of a new path that finished first", async () => {
		const { control, ingest, expectStored } = setup()
		const theirs = text("other", 30)
		control.before = async () => {
			control.before = async () => {}
			expect((await ingest("fenced", theirs)).errors).toEqual([])
		}
		expect(await ingest("fenced", text("new", 40))).toMatchObject({
			errors: [`book.md: ${CHANGED}`],
			documentsProcessed: 0,
			chunksCreated: 0,
		})
		expectStored(theirs)
	})

	it("is repaired when its chunks are incomplete", async () => {
		const { fake, ingest, seed, expectStored } = setup()
		await seed(OLD)
		Object.assign(fake.collection("knowledge_base").docs[0], {
			chunksComplete: false,
		})
		fake.collection("kb_chunks").docs.splice(0, 200)
		expect((await ingest("fenced", OLD)).errors).toEqual([])
		expectStored(OLD)
	})

	it.each([2, 3, 5, 7])(
		"writes nothing more once an erasure starts before step %i",
		async (at) => {
			const { fake, control, ingest, seed } = setup()
			await seed(OLD)
			let before = ""
			const rows = () =>
				JSON.stringify([fake.all("knowledge_base"), fake.all("kb_chunks")])
			control.before = async (number) => {
				if (number !== at) return
				const gate = fake
					.collection("meta")
					.docs.find((row) => String(row._id).includes("erasure-epoch"))
				expect(gate).toBeDefined()
				Object.assign(gate ?? {}, { epoch: 99 })
				before = rows()
			}
			await expect(ingest("fenced", NEW)).rejects.toMatchObject({
				code: "ERASURE_GATE_CONFLICT",
			})
			expect(rows()).toBe(before)
		},
	)

	it("does not finish a plan made before another import changed the text", async () => {
		const { fake, control, ingest, seed, expectStored } = setup()
		await seed(text("old", 20))
		Object.assign(fake.collection("knowledge_base").docs[0], {
			chunksComplete: false,
		})
		// The repair of the old text was planned; then the text is replaced in
		// place, which keeps the document's id.
		control.before = async () => {
			control.before = async () => {}
			expect((await ingest("fenced", NEW)).errors).toEqual([])
		}
		expect((await ingest("fenced", text("old", 20))).errors).toEqual([
			`book.md: ${CHANGED}`,
		])
		expectStored(NEW)
	})
})

it("an import in steps does not complete over the late writes of a plain repair", async () => {
	const { fake, control, ingest, seed, document, expectStored } = setup()
	await seed(OTHER)
	Object.assign(fake.collection("knowledge_base").docs[0], {
		chunksComplete: false,
	})
	const chunks = fake.collection("kb_chunks")
	const write = chunks.bulkWrite
	let release = () => {}
	const released = new Promise<void>((resolve) => {
		release = resolve
	})
	let waiting = () => {}
	const repairWaits = new Promise<void>((resolve) => {
		waiting = resolve
	})
	chunks.bulkWrite = async (ops, options) => {
		chunks.bulkWrite = write
		waiting()
		await released
		return write(ops, options)
	}
	const repair = ingest("plain", OTHER)
	await repairWaits
	// 1 is the single try, 2 the claim, 3-4 the new chunks, 5 looks for old ones.
	control.before = async (number) => {
		if (number !== 5) return
		release()
		await repair
	}
	expect((await ingest("plain", NEW)).errors).toEqual([`book.md: ${CHANGED}`])
	expect((await repair).errors).toEqual([`book.md: ${CHANGED}`])
	expect(document().chunksComplete).toBe(false)
	control.reset()
	expect((await ingest("plain", NEW)).errors).toEqual([])
	expectStored(NEW)
})

describe("a large document that a reviewer approves", () => {
	const HELD = `${ATTACK}\n${NEW}`
	const setupHeld = async (doc: Partial<KBDocument> = {}, content = HELD) => {
		const world = setup()
		const held = (await world.ingest("fenced", content, { doc })).held[0]
		const { quarantineId } = held
		const row = () => world.fake.all("memory_quarantine")[0]
		// 1 claims the row, 2 is the single try, 3 claims the document.
		const approve = async () => {
			world.control.reset()
			return promoteQuarantined(await world.review(quarantineId))
		}
		const stopApproval = async (at: number) => {
			world.control.reset()
			world.control.before = stopBefore(at)
			await expect(
				promoteQuarantined(await world.review(quarantineId)),
			).rejects.toThrow("stopped")
			world.control.reset()
		}
		return { ...world, row, approve, stopApproval, quarantineId }
	}

	it("is stored in steps", async () => {
		const { approve, row, expectStored } = await setupHeld()
		await expect(approve()).resolves.toMatchObject({ status: "promoted" })
		expect(row().status).toBe("promoted")
		expectStored(HELD)
	})

	it("can be approved again after a stop, and never counts as done before", async () => {
		const { approve, stopApproval, row, document, expectStored } =
			await setupHeld()
		await stopApproval(5)
		expect(document()).toMatchObject({ chunksComplete: false })
		expect(row().status).toBe("promoting")
		await expect(approve()).resolves.toMatchObject({ status: "promoted" })
		expectStored(HELD)
	})

	it("goes back to the queue when the stop left nothing stored", async () => {
		const { fake, stopApproval, row } = await setupHeld()
		await stopApproval(3)
		expect(fake.all("knowledge_base")).toEqual([])
		expect(row().status).toBe("pending-review")
		// The single transaction was rolled back, and its mark with it.
		expect(row()).not.toHaveProperty("storageStarted")
	})

	it("says that text may remain after another import takes the document and stops", async () => {
		const world = await setupHeld()
		const { control, ingest, review, document, quarantineId } = world
		control.reset()
		control.before = async (number) => {
			if (number !== 5) return
			// The other import makes its single try and claim, then stops.
			let theirs = 0
			control.before = async () => {
				if (++theirs === 3) throw new Error("stopped")
			}
			expect((await ingest("fenced", OTHER)).errors).toEqual([
				"book.md: stopped",
			])
			control.before = async () => {}
		}
		await expect(
			promoteQuarantined(await review(quarantineId)),
		).rejects.toThrow(CHANGED)
		expect(document()).not.toHaveProperty("quarantineId")
		expect(world.storedLines()).toContain(ATTACK)
		await expect(
			rejectQuarantined(await review(quarantineId)),
		).resolves.toMatchObject({ memoryMayRemain: true })
	})

	it("says that text may remain when it is rejected after a stop, and an import does not finish it", async () => {
		const { fake, stopApproval, review, ingest, document, quarantineId } =
			await setupHeld()
		await stopApproval(5)
		await expect(
			rejectQuarantined(await review(quarantineId)),
		).resolves.toMatchObject({ memoryMayRemain: true })
		const before = fake.all("kb_chunks").length
		expect(await ingest("fenced", HELD)).toMatchObject({
			documentsProcessed: 0,
			held: [{ quarantineId, rejected: true }],
		})
		expect(document().chunksComplete).toBe(false)
		expect(fake.all("kb_chunks")).toHaveLength(before)
	})

	it("loses a rejected tag when the same text is imported without it", async () => {
		const {
			stopApproval,
			review,
			ingest,
			document,
			quarantineId,
			expectStored,
		} = await setupHeld({ tags: [ATTACK] }, NEW)
		await stopApproval(5)
		await rejectQuarantined(await review(quarantineId))
		expect(await ingest("fenced", NEW)).toMatchObject({ errors: [], held: [] })
		expectStored(NEW)
		expect(document().tags).toEqual([])
	})

	it("stores nothing more once it is rejected while its steps run", async () => {
		const { fake, control, review, row, document, quarantineId } =
			await setupHeld()
		const chunks = () => JSON.stringify(fake.all("kb_chunks"))
		let atRejection = ""
		control.reset()
		control.before = async (number) => {
			if (number !== 5) return
			control.before = async () => {}
			// The lease ran out, so the row can be rejected.
			Object.assign(fake.collection("memory_quarantine").docs[0], {
				promoteLeaseExpiresAt: new Date(0),
			})
			await rejectQuarantined(await review(quarantineId))
			atRejection = chunks()
		}
		await expect(
			promoteQuarantined(await review(quarantineId)),
		).rejects.toMatchObject({ reason: "not-found" })
		expect(row().status).toBe("rejected")
		expect(document().chunksComplete).toBe(false)
		// The first batch landed before the rejection, and only that one.
		expect(fake.all("kb_chunks")).toHaveLength(500)
		expect(chunks()).toBe(atRejection)
	})

	it("leaves the claim of the next reviewer alone when it fails late", async () => {
		const { fake, control, review, row, approve, quarantineId, expectStored } =
			await setupHeld()
		control.reset()
		control.before = async (number) => {
			if (number !== 5) return
			control.before = async () => {}
			Object.assign(fake.collection("memory_quarantine").docs[0], {
				promoteLeaseExpiresAt: new Date(0),
				promoteClaimedAt: new Date(0),
			})
			await approve()
		}
		await expect(
			promoteQuarantined(await review(quarantineId)),
		).rejects.toThrow(CHANGED)
		expect(row().status).toBe("promoted")
		expectStored(HELD)
	})
})

// Keeps the fake honest: its session is what the import passes on.
it("control: the test database refuses and rolls back a large transaction", async () => {
	const { fake } = setup()
	const chunks = fake.collection("kb_chunks") as unknown as {
		bulkWrite: (ops: Document[], options: { session: unknown }) => Promise<void>
	}
	const session = fake.db.client.startSession() as ClientSession
	await expect(
		session.withTransaction(async () => {
			await chunks.bulkWrite(
				lines("x", WRITES_PER_TRANSACTION + 1).map((line, i) => ({
					updateOne: {
						filter: { path: PATH, ordinal: i },
						update: { $set: { path: PATH, ordinal: i, text: line } },
						upsert: true,
					},
				})),
				{ session },
			)
		}),
	).rejects.toMatchObject({ code: 112 })
	expect(fake.all("kb_chunks")).toEqual([])
})
