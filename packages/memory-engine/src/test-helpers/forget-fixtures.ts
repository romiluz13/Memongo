import { projectEventChunk, type CanonicalEvent } from "../mongodb-events.js"
import {
	withFencedWrite,
	captureAdmissionToken,
} from "../mongodb-write-fence.js"
import {
	createStatefulMongoFake,
	type StatefulMongoFake,
} from "./stateful-mongo-fake.js"

export const PREFIX = "test_"
export const AGENT = "a1"
export const PARTITION = { scope: "agent" as const, scopeRef: "agent:a1" }

export function message(
	eventId: string,
	body: string,
	overrides: Partial<CanonicalEvent> = {},
): CanonicalEvent {
	const timestamp = overrides.timestamp ?? new Date("2026-01-01T00:00:00Z")
	return {
		eventId,
		agentId: AGENT,
		role: "user",
		body,
		...PARTITION,
		sessionId: "s1",
		timestamp,
		validAt: timestamp,
		...overrides,
	}
}

export async function admit(fake: StatefulMongoFake) {
	return captureAdmissionToken({ db: fake.db, prefix: PREFIX, agentId: AGENT })
}

export async function project(
	fake: StatefulMongoFake,
	event: CanonicalEvent,
): Promise<{ chunkCreated: boolean }> {
	return withFencedWrite({
		db: fake.db,
		prefix: PREFIX,
		token: await admit(fake),
		fn: (session) =>
			projectEventChunk({
				db: fake.db,
				prefix: PREFIX,
				event,
				session,
				recordRun: false,
			}),
	})
}

export async function seedMessages(
	fake: StatefulMongoFake,
	...events: CanonicalEvent[]
): Promise<void> {
	for (const event of events) {
		await fake.collection("events").insertOne({ ...event })
		await project(fake, event)
	}
}

export function forgetFake(): StatefulMongoFake {
	return createStatefulMongoFake({ prefix: PREFIX, rollback: true })
}

const WRITES = [
	"insertOne",
	"insertMany",
	"updateOne",
	"updateMany",
	"bulkWrite",
	"findOneAndUpdate",
	"deleteOne",
	"deleteMany",
] as const

/**
 * Every write that reached a collection without a session, and so would
 * survive an abort of the caller's transaction.
 */
export function watchSessionlessWrites(fake: StatefulMongoFake): string[] {
	const sessionless: string[] = []
	const collection = fake.db.collection.bind(fake.db)
	const watched = new WeakSet<object>()
	Object.assign(fake.db, {
		collection: (name: string) => {
			const target = collection(name) as unknown as Record<
				string,
				(...args: unknown[]) => unknown
			>
			if (watched.has(target)) return target
			watched.add(target)
			for (const method of WRITES) {
				const original = target[method].bind(target)
				target[method] = (...args: unknown[]) => {
					const last = args.at(-1) as { session?: unknown } | undefined
					if (!last?.session) sessionless.push(`${name}.${method}`)
					return original(...args)
				}
			}
			return target
		},
	})
	return sessionless
}

export const CODE = "My locker code is 4411."

export function fact(key: string, value: string, sourceEventIds?: string[]) {
	return {
		agentId: AGENT,
		...PARTITION,
		type: "fact",
		key,
		value,
		state: "active",
		revision: 1,
		updatedAt: new Date("2026-01-02T00:00:00Z"),
		...(sourceEventIds ? { sourceEventIds } : {}),
	}
}

/**
 * One secret ("4411") in every kind of row that can carry it, next to rows
 * that share a source message with it or merely sit in the same session.
 */
export async function seedSecret(fake: StatefulMongoFake): Promise<void> {
	const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute))
	await seedMessages(
		fake,
		message("m1", CODE, { timestamp: at(1) }),
		message("m2", "Noted, I will remember it.", {
			role: "assistant",
			timestamp: at(2),
		}),
		message("m3", "The gym opens at nine.", { timestamp: at(3) }),
	)
	const facts = fake.collection("structured_mem")
	await facts.insertOne(fact("locker", "Locker code 4411", ["m1"]))
	await facts.insertOne(fact("gym-bag", "The user has a gym bag", ["m1"]))
	await facts.insertOne(fact("routine", "The user goes at nine", ["m1", "m3"]))
	await fake.collection("procedures").insertOne({
		agentId: AGENT,
		...PARTITION,
		procedureId: "open-locker",
		name: "Open the locker",
		steps: ["enter 4411"],
		state: "active",
		revision: 1,
		sourceEventIds: ["m1"],
	})
	await fake.collection("memory_quarantine").insertOne({
		quarantineId: "q1",
		agentId: AGENT,
		...PARTITION,
		content: CODE,
		status: "pending-review",
		sourceEventIds: ["m1"],
	})
	await fake.collection("episodes").insertOne({
		episodeId: "e1",
		agentId: AGENT,
		...PARTITION,
		title: "Locker",
		summary: "User gave locker code 4411.",
		sourceEventIds: ["m1", "m2", "m3"],
	})
}

export const EVERY_COLLECTION = [
	"events",
	"chunks",
	"structured_mem",
	"structured_mem_revisions",
	"procedures",
	"procedure_revisions",
	"memory_quarantine",
	"episodes",
	"entities",
	"relations",
	"entity_links",
	"memory_jobs",
	"memory_evidence",
	"session_chunks",
	"memory_mutations",
	"query_cache",
	"access_events",
]

export function snapshot(fake: StatefulMongoFake) {
	return Object.fromEntries(
		EVERY_COLLECTION.map((name) => [name, fake.all(name)]),
	)
}
