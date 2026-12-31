/**
 * Users and shared documents over HTTP, against a real server and MongoDB.
 *
 * Starts the built API (apps/api/dist/server.js) on a database of its own,
 * drives it with the built @memongo/client, and drops the database afterwards.
 * Documents have no HTTP write route, so they are stored with ingestToKB. An
 * import writes to its agent's own scope only, so a user's documents are
 * written directly.
 *
 * Gated on MEMONGO_TEST_MONGODB_URI and VOYAGE_API_KEY. The deployment must
 * serve autoEmbed indexes, so its search process needs a model key too. Every
 * search and write here costs embedding calls.
 *
 * Run (from the repo root, after `bun run build`):
 *   MEMONGO_TEST_MONGODB_URI=... VOYAGE_API_KEY=... \
 *     bun run --cwd scripts vitest run --config vitest.e2e.config.ts \
 *     user-shared-documents.e2e.test.ts
 */
import { type ChildProcess, spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MemongoClient, UserIdentityError } from "@memongo/client"
import { MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
	ingestToKB,
	type KBDocument,
} from "../packages/memory-engine/src/mongodb-kb.ts"
import { captureAdmissionToken } from "../packages/memory-engine/src/mongodb-write-fence.ts"
import { storeDocumentRows } from "../packages/memory-engine/src/test-helpers/stored-document.ts"
import { scrubLogText } from "./ci/proof-pack-diagnostics.js"

const URI = process.env.MEMONGO_TEST_MONGODB_URI?.trim() ?? ""
const VOYAGE_KEY = process.env.VOYAGE_API_KEY?.trim() ?? ""
const missing = [
	...(URI ? [] : ["MEMONGO_TEST_MONGODB_URI"]),
	...(VOYAGE_KEY ? [] : ["VOYAGE_API_KEY"]),
]
if (missing.length > 0) {
	console.warn(
		`user-shared-documents e2e skipped: set ${missing.join(" and ")}`,
	)
}

const DB_NAME = `memongo_e2e_userdocs_${randomUUID().slice(0, 8)}`
const PREFIX = "e2e_"
const AGENT = "e2e-agent"
const OTHER_AGENT = "e2e-other-agent"
const SHARED_REF = `agent:${AGENT}`
const USERS = ["alice", "bob"] as const
type User = (typeof USERS)[number]

const ADMIN_KEY = randomBytes(24).toString("hex")
const SHARED_KEYS = {
	alice: randomBytes(24).toString("hex"),
	bob: randomBytes(24).toString("hex"),
}
const OWN_ONLY_KEYS = {
	alice: randomBytes(24).toString("hex"),
	bob: randomBytes(24).toString("hex"),
}

// Made-up words, so a result can be traced to the one text that holds it.
const OWN = {
	alice: {
		turn: "quartzfinch",
		fact: "amberfinch",
		procedure: "tealfinch",
	},
	bob: { turn: "quartzotter", fact: "amberotter", procedure: "tealotter" },
} as const
const HANDBOOK = "cobaltheron"
const COPIED = "saffronwren"
const NOTES = { alice: "ivoryfinch", bob: "ivoryotter" } as const
const OTHER_DOC = "onyxbadger"
const FORGOTTEN = "rubyfinch"

const QUERY = "What is my release checklist codeword, owner and procedure?"
const WAIT = { timeout: 300_000, interval: 3_000 }

type Item = {
	path?: string
	snippet?: string
	summary?: string
	scopeRef?: string
	provenance?: { scopeRef?: string }
}
type Route = "search" | "searchDetailed" | "contextBundle" | "searchKB"
const MEMORY_ROUTES: Route[] = ["search", "searchDetailed", "contextBundle"]
const DOCUMENT_ROUTES: Route[] = [...MEMORY_ROUTES, "searchKB"]

let baseUrl = ""
let server: ChildProcess | undefined
let serverLog = ""
let tempDir = ""
let mongo: MongoClient | undefined

function client(apiKey: string, userId?: User): MemongoClient {
	return new MemongoClient({
		baseUrl,
		apiKey,
		timeoutMs: 60_000,
		...(userId ? { userId } : {}),
	})
}

/** The hits one route serves, and the whole answer for checking what leaked. */
async function ask(
	memory: MemongoClient,
	route: Route,
): Promise<{ items: Item[]; answer: string }> {
	if (route === "contextBundle") {
		const bundle = (await memory.buildContextBundle({
			query: QUERY,
			tokenBudget: 16_000,
		})) as unknown as { sections: Array<{ items: Item[] }> }
		return {
			items: bundle.sections.flatMap((section) => section.items),
			answer: JSON.stringify(bundle),
		}
	}
	const response =
		route === "search"
			? await memory.search({ query: QUERY, limit: 20 })
			: route === "searchDetailed"
				? await memory.searchDetailed({ query: QUERY, maxResults: 20 })
				: await memory.searchKB({ query: QUERY, limit: 20 })
	return { items: response.results, answer: JSON.stringify(response) }
}

function holding(items: Item[], marker: string): Item[] {
	return items.filter((item) =>
		`${item.snippet ?? ""} ${item.summary ?? ""}`.includes(marker),
	)
}

function originOf(item: Item | undefined): string | undefined {
	return item?.provenance?.scopeRef ?? item?.scopeRef
}

async function freePort(): Promise<number> {
	const probe = createServer()
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve))
	const address = probe.address()
	await new Promise((resolve) => probe.close(resolve))
	if (!address || typeof address === "string") throw new Error("no free port")
	return address.port
}

async function startServer(): Promise<void> {
	const port = await freePort()
	tempDir = await mkdtemp(path.join(os.tmpdir(), "memongo-e2e-userdocs-"))
	const configPath = path.join(tempDir, "memongo.json")
	await writeFile(configPath, "{}")
	// Nothing of the operator's own Memongo setup may reach this server: it
	// could point it at another database or turn on paid enrichment.
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !name.startsWith("MEMONGO_") && !name.startsWith("MONGODB_"),
		),
	)
	const scopedKeys = USERS.flatMap((user) => [
		{
			token: SHARED_KEYS[user],
			scopes: ["user", "agent"],
			scopeRefs: [`user:${user}`, SHARED_REF],
		},
		{ token: OWN_ONLY_KEYS[user], scopeRefs: [`user:${user}`] },
	])
	server = spawn(
		"node",
		[fileURLToPath(new URL("../apps/api/dist/server.js", import.meta.url))],
		{
			env: {
				...inherited,
				MEMONGO_MONGODB_URI: URI,
				MEMONGO_FORCE_MONGODB_URI: URI,
				MEMONGO_MONGODB_DATABASE: DB_NAME,
				MEMONGO_MONGODB_COLLECTION_PREFIX: PREFIX,
				MEMONGO_AGENT_ID: AGENT,
				MEMONGO_CONFIG_PATH: configPath,
				MEMONGO_WORKSPACE_DIR: path.join(tempDir, "workspace"),
				MEMONGO_API_HOST: "127.0.0.1",
				MEMONGO_API_PORT: String(port),
				MEMONGO_API_KEY: ADMIN_KEY,
				MEMONGO_API_SCOPED_KEYS: JSON.stringify(scopedKeys),
				MEMONGO_API_RATE_LIMIT: "0",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	)
	const keep = (chunk: Buffer) => {
		serverLog = (serverLog + chunk.toString()).slice(-20_000)
	}
	server.stdout?.on("data", keep)
	server.stderr?.on("data", keep)
	baseUrl = `http://127.0.0.1:${port}`
	// The server binds its port only after every required index is READY.
	await vi.waitFor(
		async () => {
			if (server?.exitCode !== null) return
			expect((await fetch(`${baseUrl}/health`)).ok).toBe(true)
		},
		{ timeout: 600_000, interval: 1_000 },
	)
	if (server.exitCode !== null) {
		throw new Error(`the API server exited with ${server.exitCode}`)
	}
}

async function stopServer(): Promise<void> {
	if (!server || server.exitCode !== null || server.signalCode !== null) return
	const exited = new Promise((resolve) => server?.once("exit", resolve))
	server.kill("SIGTERM")
	const force = setTimeout(() => server?.kill("SIGKILL"), 20_000)
	await exited
	clearTimeout(force)
}

async function storeDocument(
	owner: { agentId: string; user?: User },
	file: string,
	content: string,
	tagged: boolean,
): Promise<void> {
	if (!mongo) throw new Error("MongoDB is not connected")
	const db = mongo.db(DB_NAME)
	const document: KBDocument = {
		title: file,
		content,
		source: { type: "manual", path: file, importedBy: "api" },
		...(tagged ? { tags: ["handbook"], category: "policy" } : {}),
		hash: createHash("sha256").update(content).digest("hex"),
	}
	if (owner.user) {
		await storeDocumentRows({
			db,
			prefix: PREFIX,
			agentId: owner.agentId,
			scope: "user",
			scopeRef: `user:${owner.user}`,
			document,
		})
		return
	}
	const result = await ingestToKB({
		db,
		prefix: PREFIX,
		embeddingMode: "automated",
		scope: { agentId: owner.agentId },
		documents: [document],
		admission: await captureAdmissionToken({
			db,
			prefix: PREFIX,
			agentId: owner.agentId,
		}),
	})
	expect(result.errors).toEqual([])
	expect(result.documentsProcessed).toBe(1)
}

async function writeMemories(user: User): Promise<void> {
	const memory = client(ADMIN_KEY, user)
	const words = OWN[user]
	const turn = await memory.writeEvent({
		role: "user",
		body: `For the release checklist my codeword is ${words.turn}.`,
		sessionId: `session-${user}`,
		searchBarrier: {},
	})
	expect(turn).toMatchObject({ ok: true, searchBarrier: { committed: true } })
	const fact = await memory.writeStructured({
		entry: {
			type: "fact",
			key: `release-checklist-owner-${user}`,
			value: `My release checklist owner is ${words.fact}.`,
		},
		searchBarrier: {},
	})
	expect(fact).toMatchObject({
		upserted: true,
		searchBarrier: { committed: true },
	})
	expect(fact.quarantined).toBeFalsy()
	const procedure = await memory.writeProcedure({
		entry: {
			procedureId: `release-checklist-${user}`,
			name: `${words.procedure} release checklist procedure`,
			steps: [`Run the ${words.procedure} smoke test`, "Publish the release"],
		},
		searchBarrier: {},
	})
	expect(procedure).toMatchObject({
		upserted: true,
		searchBarrier: { committed: true },
	})
}

describe.skipIf(missing.length > 0)(
	"users and shared documents over HTTP",
	() => {
		beforeAll(async () => {
			try {
				await startServer()
				mongo = new MongoClient(URI)
				await mongo.connect()

				const shared = { agentId: AGENT }
				const copied = `# On call\n\nThe release checklist names the on-call page ${COPIED}.`
				await storeDocument(
					shared,
					"handbook.md",
					`# Release handbook\n\nEvery release checklist follows the ${HANDBOOK} handbook: freeze, test, tag.`,
					true,
				)
				await storeDocument(shared, "oncall.md", copied, false)
				await storeDocument(
					{ agentId: AGENT, user: "alice" },
					"oncall.md",
					copied,
					false,
				)
				for (const user of USERS) {
					await storeDocument(
						{ agentId: AGENT, user },
						`${user}-notes.md`,
						`# Notes\n\nMy release checklist notes are filed under ${NOTES[user]}.`,
						true,
					)
				}
				await storeDocument(
					{ agentId: OTHER_AGENT },
					"other.md",
					`# Other team\n\nThe other release checklist handbook is ${OTHER_DOC}.`,
					true,
				)
				for (const user of USERS) await writeMemories(user)

				// Every text must be searchable before any absence means something.
				// Documents have no write barrier, so wait on what each owner sees.
				await vi.waitFor(async () => {
					for (const user of USERS) {
						const { answer } = await ask(
							client(OWN_ONLY_KEYS[user], user),
							"search",
						)
						for (const word of Object.values(OWN[user])) {
							expect(answer).toContain(word)
						}
					}
					for (const user of USERS) {
						const own = await ask(client(OWN_ONLY_KEYS[user], user), "searchKB")
						expect(own.answer).toContain(NOTES[user])
						if (user === "alice") expect(own.answer).toContain(COPIED)
					}
					const agents = await ask(client(ADMIN_KEY, "bob"), "searchKB")
					expect(agents.answer).toContain(HANDBOOK)
					expect(agents.answer).toContain(COPIED)
					const other = await client(ADMIN_KEY).searchKB({
						query: QUERY,
						agentId: OTHER_AGENT,
						scope: "agent",
						scopeRef: `agent:${OTHER_AGENT}`,
					})
					expect(JSON.stringify(other)).toContain(OTHER_DOC)
				}, WAIT)
			} catch (error) {
				console.error(
					scrubLogText(serverLog, [
						URI,
						VOYAGE_KEY,
						ADMIN_KEY,
						...Object.values(SHARED_KEYS),
						...Object.values(OWN_ONLY_KEYS),
					]),
				)
				throw error
			}
		}, 1_200_000)

		afterAll(async () => {
			// The server goes first, so nothing writes after the database is gone.
			await stopServer()
			try {
				await mongo?.db(DB_NAME).dropDatabase()
			} finally {
				await mongo?.close()
				if (tempDir) await rm(tempDir, { recursive: true, force: true })
			}
		}, 180_000)

		describe.each(USERS)("%s", (user) => {
			const other = user === "alice" ? "bob" : "alice"

			it.each(MEMORY_ROUTES)(
				"finds only their own turn, fact and procedure through %s",
				async (route) => {
					const { answer } = await ask(client(ADMIN_KEY, user), route)

					for (const word of Object.values(OWN[user])) {
						expect(answer).toContain(word)
					}
					for (const word of Object.values(OWN[other])) {
						expect(answer).not.toContain(word)
					}
					expect(answer).toContain(NOTES[user])
					expect(answer).not.toContain(NOTES[other])
					expect(answer).not.toContain(OTHER_DOC)
				},
			)

			it.each(DOCUMENT_ROUTES)(
				"reads the agent's handbook through %s only where the key allows it",
				async (route) => {
					for (const key of [ADMIN_KEY, SHARED_KEYS[user]]) {
						const { items, answer } = await ask(client(key, user), route)
						const hits = holding(items, HANDBOOK)
						expect(hits).toHaveLength(1)
						expect(originOf(hits[0])).toBe(SHARED_REF)
						expect(answer).not.toContain(OTHER_DOC)
					}

					const limited = await ask(client(OWN_ONLY_KEYS[user], user), route)
					expect(limited.answer).toContain(NOTES[user])
					expect(limited.answer).not.toContain(NOTES[other])
					expect(limited.answer).not.toContain(HANDBOOK)
					// Only alice's own copy of the page is within an own-ref key.
					expect(holding(limited.items, COPIED)).toHaveLength(
						user === "alice" ? 1 : 0,
					)
					expect(limited.answer).not.toContain(OTHER_DOC)
				},
			)

			it.each(DOCUMENT_ROUTES)(
				"sees the copied page once through %s",
				async (route) => {
					const { items } = await ask(client(ADMIN_KEY, user), route)
					const hits = holding(items, COPIED)

					expect(hits).toHaveLength(1)
					// alice holds a copy, served as hers; bob reads the agent's.
					if (user === "alice") {
						expect(originOf(hits[0])).not.toBe(SHARED_REF)
					} else {
						expect(originOf(hits[0])).toBe(SHARED_REF)
					}
				},
			)
		})

		it.each([{ tags: ["handbook"] }, { category: "policy" }])(
			"filters both refs by %o",
			async (filter) => {
				for (const user of USERS) {
					const response = await client(ADMIN_KEY, user).searchKB({
						query: QUERY,
						limit: 20,
						filter,
					})
					const answer = JSON.stringify(response)

					expect(answer).toContain(HANDBOOK)
					expect(answer).toContain(NOTES[user])
					expect(answer).not.toContain(
						NOTES[user === "alice" ? "bob" : "alice"],
					)
					expect(answer).not.toContain(COPIED)
					expect(answer).not.toContain(OTHER_DOC)
				}
			},
		)

		it("refuses another user before anything is sent", async () => {
			const alice = client(ADMIN_KEY, "alice")
			const sent = vi.spyOn(globalThis, "fetch")
			try {
				const query = QUERY
				const userId = "bob"
				await expect(alice.search({ query, userId })).rejects.toThrow(
					UserIdentityError,
				)
				await expect(alice.searchDetailed({ query, userId })).rejects.toThrow(
					UserIdentityError,
				)
				await expect(alice.searchKB({ query, userId })).rejects.toThrow(
					UserIdentityError,
				)
				await expect(
					alice.buildContextBundle({ query, userId }),
				).rejects.toThrow(UserIdentityError)
				await expect(
					alice.writeEvent({ role: "user", body: "not mine", userId }),
				).rejects.toThrow(UserIdentityError)
				expect(sent).not.toHaveBeenCalled()
			} finally {
				sent.mockRestore()
			}
		})

		it("forgets a user's message and nothing of the other user's", async () => {
			const alice = client(OWN_ONLY_KEYS.alice, "alice")
			const bob = client(OWN_ONLY_KEYS.bob, "bob")
			await alice.writeEvent({
				role: "user",
				body: `My release checklist locker code is ${FORGOTTEN}.`,
				sessionId: "session-alice",
				searchBarrier: {},
			})
			let id = ""
			await vi.waitFor(async () => {
				const { items } = await ask(alice, "search")
				id = holding(items, FORGOTTEN)[0]?.path ?? ""
				expect(id).toMatch(/^events\//)
			}, WAIT)

			expect(await bob.forget({ ids: [id] })).toMatchObject({
				kind: "preview",
				items: [],
				missing: [id],
			})
			const preview = await alice.forget({ ids: [id] })
			if (preview.kind !== "preview") throw new Error("expected a preview")
			expect(preview.items.map((item) => item.id)).toContain(id)
			expect(JSON.stringify(preview.items)).toContain(FORGOTTEN)
			await expect(
				alice.forget({ ids: [id], token: "stale" }),
			).rejects.toMatchObject({ status: 409 })
			expect((await ask(alice, "search")).answer).toContain(FORGOTTEN)

			expect(
				await alice.forget({ ids: [id], token: preview.token }),
			).toMatchObject({ kind: "forgotten", forgotten: [id] })

			for (const route of DOCUMENT_ROUTES) {
				expect((await ask(alice, route)).answer).not.toContain(FORGOTTEN)
			}
			const { answer } = await ask(bob, "search")
			for (const word of Object.values(OWN.bob)) {
				expect(answer).toContain(word)
			}
			expect((await ask(bob, "searchKB")).answer).toContain(NOTES.bob)
		}, 600_000)

		it.each([
			["no time", undefined],
			["one shared time", "2026-03-02T09:00:00.000Z"],
		])(
			"gives a conversation sent with %s back in order",
			async (name, timestamp) => {
				const memory = client(SHARED_KEYS.bob, "bob")
				const sessionId = `order-${name.replaceAll(" ", "-")}`
				const turns = Array.from({ length: 6 }, (_, n) => [
					{
						role: "user" as const,
						body: `${sessionId}: may I use locker ${n}?`,
					},
					{
						role: "assistant" as const,
						body: `${sessionId}: rule ${n} says yes.`,
					},
				]).flat()
				const { receipts } = await memory.writeEvents({
					events: turns.map((turn) => ({
						...turn,
						sessionId,
						...(timestamp ? { timestamp } : {}),
					})),
				})
				expect(receipts.every((receipt) => receipt.ok)).toBe(true)

				await vi.waitFor(async () => {
					const { rendered } = await memory.buildContextBundle({
						query: `${sessionId}: may I use a locker?`,
						tokenBudget: 8_000,
					})
					const evidence = rendered
						.split("## ")
						.find((section) => section.startsWith("Conversation Evidence"))
					const shown = turns
						.map((turn) => evidence?.indexOf(turn.body) ?? -1)
						.filter((at) => at >= 0)
					expect(shown.length).toBe(turns.length)
					expect(shown).toEqual([...shown].sort((a, b) => a - b))
				}, WAIT)
			},
			600_000,
		)
	},
)
