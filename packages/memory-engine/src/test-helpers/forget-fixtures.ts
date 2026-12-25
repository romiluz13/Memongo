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
	return createStatefulMongoFake({ prefix: PREFIX })
}
