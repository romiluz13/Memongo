import type { ClientSession, Collection, Db, Document } from "mongodb"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	getBestEffortFailureCounts,
	resetBestEffortFailureCounts,
} from "./best-effort.js"
import {
	extractLlmStructuredCandidates,
	extractProcedureCandidatesFromEvent,
	extractStructuredCandidatesFromEvent,
	heuristicEpisodeSummarizer,
	persistPreparedDerivedMemoryPromotion,
	prepareDerivedMemoryPromotion,
	promoteDerivedMemoryFromEvent,
	resolveStructuredCandidatesForPromotion,
} from "./mongodb-derived-memory.js"
import {
	EnrichmentParseError,
	type EnrichmentProvider,
} from "./mongodb-llm-enrichment.js"

function mockLlmProvider(content: string): EnrichmentProvider {
	return {
		name: "mock",
		chatCompletion: async (params) =>
			JSON.stringify(params.messages).includes("validFrom")
				? { content: JSON.stringify({ validFrom: null, validTo: null }) }
				: { content },
	}
}

const loggerMocks = vi.hoisted(() => ({
	warn: vi.fn(),
	info: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
}))

vi.mock("@memongo/lib", async () => {
	const actual =
		await vi.importActual<typeof import("@memongo/lib")>("@memongo/lib")
	return {
		...actual,
		createSubsystemLogger: () => loggerMocks,
	}
})

vi.mock("./mongodb-structured-memory.js", async () => {
	const actual = await vi.importActual<
		typeof import("./mongodb-structured-memory.js")
	>("./mongodb-structured-memory.js")
	return {
		...actual,
		writeStructuredMemory: vi.fn(async () => ({ upserted: true, id: "mem-1" })),
	}
})

vi.mock("./mongodb-procedures.js", async () => {
	const actual = await vi.importActual<
		typeof import("./mongodb-procedures.js")
	>("./mongodb-procedures.js")
	return {
		...actual,
		writeProcedure: vi.fn(async () => ({ upserted: true, id: "proc-1" })),
	}
})

vi.mock("./mongodb-ops.js", () => ({
	recordProjectionRun: vi.fn(async () => undefined),
}))

vi.mock("./mongodb-consolidator.js", async () => {
	const actual = await vi.importActual<
		typeof import("./mongodb-consolidator.js")
	>("./mongodb-consolidator.js")
	return {
		...actual,
		isDerivableFromContext: vi.fn(() => false),
	}
})

function createMockCollection(
	overrides: Partial<Record<string, unknown>> = {},
): Collection {
	return {
		findOne: vi.fn(async () => null),
		find: vi.fn(() => ({ toArray: vi.fn(async () => []) })),
		aggregate: vi.fn(() => ({ toArray: vi.fn(async () => []) })),
		...overrides,
	} as unknown as Collection
}

// The supporting-event lookup is one `$search` aggregate; `events` is what the
// Search stage proposes.
function searchProposes(events: Document[]) {
	return {
		aggregate: vi.fn(() => ({ toArray: vi.fn(async () => events) })),
	}
}

function createMockDb(collections: Record<string, Collection>): Db {
	return {
		collection: vi.fn((name: string) => {
			return collections[name] ?? createMockCollection()
		}),
	} as unknown as Db
}

describe("mongodb-derived-memory", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	function extract(
		role: "user" | "assistant" | "system" | "tool",
		body: string,
	) {
		return extractStructuredCandidatesFromEvent({
			eventId: "evt-rule",
			agentId: "agent-1",
			role,
			body,
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent",
			scopeRef: "agent:agent-1",
		})
	}

	it.each([
		["assistant", "remember to check the weather"],
		["assistant", "Remember this: the launch codeword is X."],
		["user", "remember to check the weather"],
		["user", "It is important to check the weather before we leave."],
		["user", "I want to remember that trip."],
		["user", "attack"],
		["user", "We looked for shelter from the rain."],
		["assistant", "There is war and an outage right now."],
		["assistant", "I prefer tabs over spaces."],
		["assistant", "We decided to use Bun."],
		["assistant", "We are building a search index."],
		["user", "Decision-making is hard for her."],
		["user", "It is a decision for themselves to make."],
		["user", "Can you help me with my project?"],
		["user", "The project needs a new logo."],
		["user", "We decided yes."],
		["user", "I like it."],
		["user", "Project: ..."],
	] as const)("stores nothing from a %s message %j", (role, body) => {
		expect(extract(role, body)).toEqual([])
	})

	it.each([
		["Remember this: the launch codeword is X.", "the launch codeword is X."],
		[
			"Please remember that my flight is on Friday. Also, what should I pack?",
			"my flight is on Friday.",
		],
		[
			"Note: the gate code is 4821\nNow help me write a poem.",
			"the gate code is 4821",
		],
		["Keep in mind that Dr. Cohen is my dentist.", "Dr. Cohen is my dentist."],
		["Remember this:\n1. water the plants", "1. water the plants"],
	])("stores one sentence of the explicit instruction %j", (body, value) => {
		expect(extract("user", body)).toEqual([
			expect.objectContaining({
				type: "fact",
				value,
				promotionReason: "explicit-remember-instruction",
			}),
		])
	})

	it.each([
		"my doctor is at St. Mary's hospital in Boston.",
		"I live in the U.S. and work remotely.",
		"I moved from the U.S. Virgin Islands.",
		"the meeting is at 5 p.m. on Friday.",
		"my flight leaves at 9 a.m. Monday.",
		"my editor is J. Smith from Haifa.",
		"I live at No. 5 Herzl Street.",
		"I work at Acme Inc. Europe.",
		"my budget is approx. 500 dollars",
		"Gen. Smith is my boss.",
		"I am Capt. Jones.",
		"my address is 5 Oak Ave. Boston.",
		"my advisor is Assoc. Professor Levi.",
		"Dr. So is my dentist.",
		"the match is Israel vs. The Netherlands.",
		"I use Yahoo! Mail for work.",
	])("keeps the whole statement past an abbreviation: %j", (value) => {
		expect(extract("user", `Remember that ${value}`)).toEqual([
			expect.objectContaining({ type: "fact", value }),
		])
	})

	it.each([
		["I moved to Oslo. The weather is nice.", "I moved to Oslo."],
		["I'm vegetarian. Password for the wifi is hunter2.", "I'm vegetarian."],
		["my flight is LY 315. Dana has cancer.", "my flight is LY 315."],
		["Я живу в городе. Погода хорошая.", "Я живу в городе."],
		["j'habite en ville. Demain il pleut.", "j'habite en ville."],
		["my boss is Dana. She is kind.", "my boss is Dana."],
		["אני גר בחיפה. מה נשמע?", "אני גר בחיפה."],
		["I moved to Oslo! the weather is nice.", "I moved to Oslo!"],
		['my cat is Mitzi. "The boss" is her nickname.', "my cat is Mitzi."],
		["\n1. Buy milk\n2. Call mom", "1. Buy milk"],
	])("still ends the statement of %j at %j", (rest, value) => {
		expect(extract("user", `Remember that ${rest}`)).toEqual([
			expect.objectContaining({ type: "fact", value }),
		])
	})

	it.each([
		[
			"Remember my wife is allergic to peanuts.",
			"my wife is allergic to peanuts.",
		],
		["Remember I am allergic to peanuts", "I am allergic to peanuts"],
		["Please remember my flight is LY 315.", "my flight is LY 315."],
		["Remember, I'm vegetarian.", "I'm vegetarian."],
		["Remember the time zone is UTC+3.", "the time zone is UTC+3."],
		[
			"remember i am allergic to peanuts. what can i eat?",
			"i am allergic to peanuts. what can i eat?",
		],
		["Remember my allergies:\n\npeanuts", "my allergies: peanuts"],
		[
			"Remember the following:\n- the door code is 4412",
			"the following: - the door code is 4412",
		],
	])("stores the bare instruction %j", (body, value) => {
		expect(extract("user", body)).toEqual([
			expect.objectContaining({
				type: "fact",
				value,
				promotionReason: "explicit-remember-instruction",
			}),
		])
	})

	it.each([
		"Remember when we went to Rome?",
		"Remember the time we went to Rome",
		"Remember how we fixed it",
		"Remember what I said about Dana",
		"Remember our trip to Rome?",
		"Remember me?",
		"note that. ok",
		"Note your answer in JSON.",
		"Keep in mind the budget is 500.",
		"I remember my first car",
		"Do you remember my name?",
		"remember to buy milk",
		"Remember not to call before nine",
		"Notes from the meeting were long.",
		"Remember-me checkbox is broken.",
	])("stores nothing from %j", (body) => {
		expect(extract("user", body)).toEqual([])
	})

	it.each([
		["decision", "Decision: use Bun for builds.", "use Bun for builds."],
		["decision", "Key decisions so far: ship on Friday.", "ship on Friday."],
		["decision", "We decided to use Bun.", "to use Bun."],
		["preference", "I prefer tea.", "tea."],
		["project", "Project: Memongo", "Memongo"],
		["project", "The repo is at github.com/acme/app", "github.com/acme/app"],
		["fact", "Remember this: 4821.", "4821."],
		["fact", "Remember this: 我喜欢喝茶", "我喜欢喝茶"],
		["project", "I'm building a search index.", "a search index."],
		["project", "My project is a billing rewrite.", "a billing rewrite."],
		[
			"project",
			"The project called Project Atlas ships soon.",
			"Project Atlas ships soon.",
		],
		["project", "Project: the billing rewrite.", "the billing rewrite."],
	])("captures a %s from %j", (type, body, value) => {
		expect(extract("user", body)).toContainEqual(
			expect.objectContaining({ type, value }),
		)
	})

	it.each([
		["preference", "Honestly I prefer window seats. Book me one."],
		["project", "We are building a search index. Can you help?"],
		["decision", "We decided to use Bun. What next?"],
	])("keeps only the sentence that states the %s", (type, body) => {
		const [candidate, ...rest] = extract("user", body)
		expect(rest).toEqual([])
		expect(candidate?.type).toBe(type)
		expect(candidate?.value).not.toMatch(/Book me|Can you|What next/)
	})

	it("does not take the next sentence into a preference", () => {
		expect(extract("user", "I love pizza. Dana has cancer.")).toEqual([
			expect.objectContaining({ type: "preference", value: "pizza." }),
		])
	})

	it("keeps a title that is also a sentence opener", () => {
		expect(extract("user", "I love Dr. Who.")).toEqual([
			expect.objectContaining({ type: "preference", value: "Dr. Who." }),
		])
	})

	it.each([
		"my address is 12 Main Street, apt. B, Boston.",
		"I work at the dept. North wing.",
		"my mgr. Dana is away until May.",
	])("keeps a statement whole across a lowercase abbreviation: %s", (body) => {
		expect(extract("user", `Remember that ${body}`)).toEqual([
			expect.objectContaining({ type: "fact", value: body }),
		])
	})

	it("bounds the value of a statement that has no sentence end", () => {
		const words = Array.from({ length: 1100 }, (_, i) => `item${i}`).join(" ")
		const [candidate] = extract("user", `I prefer ${words}`)
		expect(candidate?.value.length).toBeLessThanOrEqual(700)
		expect(words.startsWith(`${candidate?.value} `)).toBe(true)
	})

	it("stamps candidate valid-time from the event timestamp (#32), not the write clock", () => {
		const eventTime = new Date("2026-03-21T10:00:00Z")
		const candidates = extractStructuredCandidatesFromEvent({
			eventId: "evt-vt",
			agentId: "agent-1",
			role: "user",
			body: "Remember this: the deploy region is us-east-1.",
			timestamp: eventTime,
			scope: "agent",
			scopeRef: "agent:agent-1",
		})
		expect(candidates.length).toBeGreaterThan(0)
		for (const candidate of candidates) {
			expect(candidate.validFrom?.toISOString()).toBe(eventTime.toISOString())
			expect(
				(candidate.provenance as Record<string, unknown>)?.validTimeSource,
			).toBe("event")
		}
	})

	it("promotes explicit preferences into structured preference memory", () => {
		const candidates = extractStructuredCandidatesFromEvent({
			eventId: "evt-2",
			agentId: "agent-1",
			role: "user",
			body: "I prefer concise answers with direct tradeoffs.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent",
			scopeRef: "agent:agent-1",
		})

		expect(
			candidates.some((candidate) => candidate.type === "preference"),
		).toBe(true)
	})

	it("does not durably promote a first-mention preference without reinforcement", async () => {
		const structuredCol = createMockCollection()
		const eventsCol = createMockCollection()

		const promotable = await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			event: {
				eventId: "evt-pref-1",
				agentId: "agent-1",
				role: "user",
				body: "I prefer concise answers with direct tradeoffs.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(promotable).toEqual([])
	})

	it("promotes a repeated preference after canonical evidence repeats", async () => {
		const structuredCol = createMockCollection()
		const supportingEvents = [
			{
				eventId: "evt-pref-0",
				body: "I prefer concise answers with direct tradeoffs.",
				timestamp: new Date("2026-03-20T10:00:00Z"),
			},
		]
		const eventsCol = createMockCollection(searchProposes(supportingEvents))

		const promotable = await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			event: {
				eventId: "evt-pref-1",
				agentId: "agent-1",
				role: "user",
				body: "I prefer concise answers with direct tradeoffs.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(promotable).toHaveLength(1)
		expect(promotable[0]?.type).toBe("preference")
		expect(promotable[0]?.reinforcementCount).toBe(2)
		expect(promotable[0]?.sourceEventIds).toEqual(["evt-pref-0", "evt-pref-1"])
		expect(promotable[0]?.provenance).toMatchObject({
			promotionTrigger: "repeated-evidence",
			supportingEventCount: 1,
		})
	})

	it("builds candidates from prefetched session facts without a per-event extraction call (P3.9)", async () => {
		const structuredCol = createMockCollection()
		const eventsCol = createMockCollection(
			searchProposes([
				{
					eventId: "evt-sibling",
					body: "The user grows cherry tomatoes in their garden.",
					timestamp: new Date("2026-03-20T10:00:00Z"),
				},
			]),
		)
		const chatCompletion = vi.fn(async () => ({
			content: JSON.stringify({ validFrom: null, validTo: null }),
		}))
		const provider = { name: "mock", chatCompletion }

		const promotable = await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			event: {
				eventId: "evt-batch-1",
				agentId: "agent-1",
				role: "user",
				body: "tending the garden again today",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
			provider: provider as unknown as EnrichmentProvider,
			model: "mock-model",
			prefetchedLlmFacts: ["The user grows cherry tomatoes in their garden."],
		})

		// The per-event FACT EXTRACTION call is what gets batched — temporal
		// refinement may still call the provider, but never with the
		// fact-extraction prompt.
		const extractionCalls = chatCompletion.mock.calls.filter((call) =>
			JSON.stringify(call[0]).includes(
				"Extract memory facts and QA pairs from the transcript below.",
			),
		)
		expect(extractionCalls).toHaveLength(0)
		expect(promotable).toHaveLength(1)
		expect(promotable[0]?.type).toBe("fact")
		expect(promotable[0]?.value).toContain("cherry tomatoes")
		expect(promotable[0]?.provenance).toMatchObject({
			promotionTrigger: "repeated-evidence",
		})
	})

	it("promotes explicit remember instructions immediately without waiting for reinforcement", async () => {
		const structuredCol = createMockCollection()
		const eventsCol = createMockCollection()

		const promotable = await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			event: {
				eventId: "evt-remember-1",
				agentId: "agent-1",
				role: "user",
				body: "Remember this: the launch codeword is Blue Finch.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(promotable).toHaveLength(1)
		expect(promotable[0]?.type).toBe("fact")
		expect(promotable[0]?.value).toContain("Blue Finch")
		expect(structuredCol.findOne).not.toHaveBeenCalled()
		expect(eventsCol.aggregate).not.toHaveBeenCalled()
		expect(eventsCol.find).not.toHaveBeenCalled()
	})

	it("prepares an existing-memory promotion with its exact revision and value", async () => {
		const event = {
			eventId: "evt-existing-guard",
			agentId: "agent-1",
			role: "user" as const,
			body: "I prefer concise answers with direct tradeoffs.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent" as const,
			scopeRef: "agent:agent-1",
		}
		const findOne = vi
			.fn()
			.mockResolvedValueOnce({ key: "durable-preference" })
			.mockResolvedValueOnce({
				value: "Previously stored preference",
				revision: 4,
			})
		const prepared = await prepareDerivedMemoryPromotion({
			db: createMockDb({
				test_structured_mem: createMockCollection({ findOne }),
				test_events: createMockCollection(),
			}),
			prefix: "test_",
			event,
		})

		expect(prepared.structuredCandidates).toHaveLength(1)
		const candidate = prepared.structuredCandidates[0]
		expect(
			prepared.promotionGuards[`${candidate.type}\0${candidate.key}`],
		).toEqual({
			kind: "existing",
			revision: 4,
			value: "Previously stored preference",
		})
	})

	it("skips a prepared promotion when its pinned existing revision changed", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		const event = {
			eventId: "evt-stale-existing",
			agentId: "agent-1",
			role: "user" as const,
			body: "Remember this: the deploy region is us-east-1.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent" as const,
			scopeRef: "agent:agent-1",
		}
		const candidate = extractStructuredCandidatesFromEvent(event)[0]
		expect(candidate).toBeDefined()
		const findOne = vi.fn(async () => null)
		const session = {} as ClientSession

		const result = await persistPreparedDerivedMemoryPromotion({
			db: createMockDb({
				test_structured_mem: createMockCollection({ findOne }),
				test_procedures: createMockCollection(),
			}),
			prefix: "test_",
			session,
			embeddingMode: "automated",
			event,
			prepared: {
				structuredCandidates: [candidate],
				procedureCandidates: [],
				promotionGuards: {
					[`${candidate.type}\0${candidate.key}`]: {
						kind: "existing",
						revision: 3,
						value: "the deploy region was us-west-2",
					},
				},
			},
		})

		expect(result).toEqual({
			structuredCreated: 0,
			proceduresCreated: 0,
			skipped: false,
		})
		expect(findOne).toHaveBeenCalledWith(
			expect.objectContaining({
				key: candidate.key,
				value: "the deploy region was us-west-2",
				revision: 3,
			}),
			{ session },
		)
		expect(writeStructuredMemory).not.toHaveBeenCalled()
	})

	it("skips a prepared promotion when supporting evidence changed", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		const event = {
			eventId: "evt-stale-evidence",
			agentId: "agent-1",
			role: "user" as const,
			body: "Remember this: the deploy region is us-east-1.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent" as const,
			scopeRef: "agent:agent-1",
		}
		const candidate = extractStructuredCandidatesFromEvent(event)[0]
		expect(candidate).toBeDefined()
		const evidenceAt = new Date("2026-03-20T10:00:00Z")
		const evidenceFindOne = vi.fn(async () => null)
		const session = {} as ClientSession

		await persistPreparedDerivedMemoryPromotion({
			db: createMockDb({
				test_structured_mem: createMockCollection(),
				test_procedures: createMockCollection(),
				test_events: createMockCollection({ findOne: evidenceFindOne }),
			}),
			prefix: "test_",
			session,
			embeddingMode: "automated",
			event,
			prepared: {
				structuredCandidates: [candidate],
				procedureCandidates: [],
				promotionGuards: {
					[`${candidate.type}\0${candidate.key}`]: {
						kind: "evidence",
						events: [
							{
								eventId: "evt-support",
								body: "the deploy region is us-east-1",
								timestamp: evidenceAt,
							},
						],
					},
				},
			},
		})

		expect(evidenceFindOne).toHaveBeenCalledWith(
			expect.objectContaining({
				eventId: "evt-support",
				body: "the deploy region is us-east-1",
				timestamp: evidenceAt,
			}),
			{ session },
		)
		expect(writeStructuredMemory).not.toHaveBeenCalled()
	})

	it("merges LLM-extracted facts into promotable candidates when a provider is configured", async () => {
		const structuredCol = createMockCollection()
		// Reinforcement path: LLM facts are requires-reinforcement, so supply
		// one supporting event so the candidate becomes promotable.
		const eventsCol = createMockCollection(
			searchProposes([
				{
					eventId: "evt-support-0",
					body: "User deploys to AWS us-east-1",
					timestamp: new Date("2026-03-20T10:00:00Z"),
				},
			]),
		)

		const provider = mockLlmProvider(
			JSON.stringify({
				facts: ["User deploys to AWS us-east-1"],
				qa_pairs: [],
				has_personal_content: false,
			}),
		)

		const promotable = await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			// Inert body: the regex extractor produces nothing here, so any
			// promotable fact must have come from the LLM path.
			event: {
				eventId: "evt-llm-merge-1",
				agentId: "agent-1",
				role: "user",
				body: "ok sounds good",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
			provider,
			model: "gpt-4o-mini",
		})

		expect(
			promotable.some((c) => c.value === "User deploys to AWS us-east-1"),
		).toBe(true)
	})

	it("rejects when the LLM provider fails, never falling back to regex candidates", async () => {
		const structuredCol = createMockCollection()
		const eventsCol = createMockCollection()
		const failure = new Error("llm upstream 500")
		const failingProvider: EnrichmentProvider = {
			name: "failing",
			chatCompletion: async () => {
				throw failure
			},
		}

		await expect(
			resolveStructuredCandidatesForPromotion({
				db: createMockDb({
					test_structured_mem: structuredCol,
					test_events: eventsCol,
				}),
				prefix: "test_",
				event: {
					eventId: "evt-llm-fail-1",
					agentId: "agent-1",
					role: "user",
					body: "Remember this: the launch codeword is Blue Finch.",
					timestamp: new Date("2026-03-21T10:00:00Z"),
					scope: "agent",
					scopeRef: "agent:agent-1",
				},
				provider: failingProvider,
				model: "gpt-4o-mini",
			}),
		).rejects.toBe(failure)
	})

	it("rejects with a typed parse error when the LLM extraction response is malformed", async () => {
		const failing = mockLlmProvider("this is not json")
		await expect(
			resolveStructuredCandidatesForPromotion({
				db: createMockDb({
					test_structured_mem: createMockCollection(),
					test_events: createMockCollection(),
				}),
				prefix: "test_",
				event: {
					eventId: "evt-llm-parse-1",
					agentId: "agent-1",
					role: "user",
					body: "Remember this: the launch codeword is Blue Finch.",
					timestamp: new Date("2026-03-21T10:00:00Z"),
					scope: "agent",
					scopeRef: "agent:agent-1",
				},
				provider: failing,
				model: "gpt-4o-mini",
			}),
		).rejects.toBeInstanceOf(EnrichmentParseError)
	})

	it("promotes nothing and writes nothing when the extraction provider fails", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		vi.mocked(writeStructuredMemory).mockClear()
		const failingProvider: EnrichmentProvider = {
			name: "failing",
			chatCompletion: async () => {
				throw new Error("llm upstream 500")
			},
		}

		await expect(
			promoteDerivedMemoryFromEvent({
				db: createMockDb({
					test_structured_mem: createMockCollection(),
					test_procedures: createMockCollection(),
					test_events: createMockCollection(),
				}),
				prefix: "test_",
				embeddingMode: "automated",
				provider: failingProvider,
				model: "gpt-4o-mini",
				event: {
					eventId: "evt-llm-fail-2",
					agentId: "agent-1",
					role: "user",
					body: "Remember this: the launch codeword is Blue Finch.",
					timestamp: new Date("2026-03-21T10:00:00Z"),
					scope: "agent",
					scopeRef: "agent:agent-1",
				},
			}),
		).rejects.toThrow("llm upstream 500")
		expect(writeStructuredMemory).not.toHaveBeenCalled()
	})

	it("extracts procedures from assistant workflow-style responses", () => {
		const procedures = extractProcedureCandidatesFromEvent({
			eventId: "evt-3",
			agentId: "agent-1",
			role: "assistant",
			body: [
				"For incident response:",
				"1. Check current service status.",
				"2. Notify the team lead.",
				"3. Escalate if customer impact continues.",
			].join("\n"),
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent",
			scopeRef: "agent:agent-1",
		})

		expect(procedures).toHaveLength(1)
		expect(procedures[0]?.name).toBe("incident response")
		expect(procedures[0]?.steps).toEqual([
			"Check current service status.",
			"Notify the team lead.",
			"Escalate if customer impact continues.",
		])
	})

	it("extracts procedures from flattened inline numbered assistant responses", () => {
		const procedures = extractProcedureCandidatesFromEvent({
			eventId: "evt-3b",
			agentId: "agent-1",
			role: "assistant",
			body: "For incident response: 1. Check current service status. 2. Notify the team lead. 3. Escalate if customer impact continues.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent",
			scopeRef: "agent:agent-1",
		})

		expect(procedures).toHaveLength(1)
		expect(procedures[0]?.steps).toEqual([
			"Check current service status.",
			"Notify the team lead.",
			"Escalate if customer impact continues.",
		])
	})

	it("does not turn assistant procedures into active critical facts just because they mention incidents", () => {
		const candidates = extractStructuredCandidatesFromEvent({
			eventId: "evt-4",
			agentId: "agent-1",
			role: "assistant",
			body: "For incident response: 1. Check current service status. 2. Notify the team lead.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent",
			scopeRef: "agent:agent-1",
		})

		expect(
			candidates.some((candidate) => candidate.salience === "critical"),
		).toBe(false)
	})

	it("builds deterministic heuristic episode summaries", async () => {
		const summary = await heuristicEpisodeSummarizer([
			{
				role: "user",
				body: "We hit a production outage in the billing pipeline.",
				timestamp: new Date("2026-03-21T09:00:00Z"),
			},
			{
				role: "assistant",
				body: "We should check MongoDB status, then notify the billing team.",
				timestamp: new Date("2026-03-21T09:05:00Z"),
			},
		])

		expect(summary.title.length).toBeGreaterThan(0)
		expect(summary.summary).toContain("2 messages")
		expect(summary.tags?.length).toBeGreaterThan(0)
	})

	it("skips promotion when this event was already promoted", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		const { writeProcedure } = await import("./mongodb-procedures.js")

		const db = createMockDb({
			test_structured_mem: createMockCollection({
				findOne: vi.fn(async () => ({ key: "fact-existing" })),
			}),
			test_procedures: createMockCollection({
				findOne: vi.fn(async () => ({ procedureId: "proc-existing" })),
			}),
		})

		const result = await promoteDerivedMemoryFromEvent({
			db,
			prefix: "test_",
			embeddingMode: "automated",
			event: {
				eventId: "evt-dup-1",
				agentId: "agent-1",
				role: "user",
				body: "Remember this: deployment window is Friday at noon.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(result).toEqual({
			structuredCreated: 0,
			proceduresCreated: 0,
			skipped: true,
			skipReason: "already-promoted",
		})
		expect(writeStructuredMemory).not.toHaveBeenCalled()
		expect(writeProcedure).not.toHaveBeenCalled()
	})

	it("filters derivable structured candidates before immediate promotion", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		const { isDerivableFromContext } = await import("./mongodb-consolidator.js")

		vi.mocked(isDerivableFromContext).mockImplementation((value) =>
			value.toLowerCase().includes("typescript"),
		)

		const db = createMockDb({
			test_structured_mem: createMockCollection({
				findOne: vi.fn(async () => null),
			}),
			test_procedures: createMockCollection({
				findOne: vi.fn(async () => null),
			}),
			test_events: createMockCollection(),
		})

		const result = await promoteDerivedMemoryFromEvent({
			db,
			prefix: "test_",
			embeddingMode: "automated",
			event: {
				eventId: "evt-derivable-1",
				agentId: "agent-1",
				role: "user",
				body: "Remember: uses TypeScript",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(result).toEqual({
			structuredCreated: 0,
			proceduresCreated: 0,
			skipped: false,
		})
		expect(writeStructuredMemory).not.toHaveBeenCalled()
	})

	it("recovers missing procedure promotion when structured memory already exists", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		const { writeProcedure } = await import("./mongodb-procedures.js")

		const db = createMockDb({
			test_structured_mem: createMockCollection({
				findOne: vi.fn(async () => ({ key: "fact-existing" })),
			}),
			test_procedures: createMockCollection({
				findOne: vi.fn(async () => null),
			}),
		})

		const result = await promoteDerivedMemoryFromEvent({
			db,
			prefix: "test_",
			embeddingMode: "automated",
			event: {
				eventId: "evt-partial-1",
				agentId: "agent-1",
				role: "assistant",
				body: [
					"Remember this: legal review is the current blocker.",
					"For release checklist:",
					"1. Check CI status.",
					"2. Confirm reviewer approval.",
				].join("\n"),
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(result).toEqual({
			structuredCreated: 0,
			proceduresCreated: 1,
			skipped: false,
		})
		expect(writeStructuredMemory).not.toHaveBeenCalled()
		expect(writeProcedure).toHaveBeenCalledTimes(1)
	})

	it("retries only the missing structured candidate after a partial failure", async () => {
		const { writeStructuredMemory } = await import(
			"./mongodb-structured-memory.js"
		)
		const writtenKeys = new Set<string>()
		const structured = createMockCollection({
			findOne: vi.fn(async (filter: Record<string, unknown>) =>
				writtenKeys.has(String(filter.key)) ? { key: filter.key } : null,
			),
		})
		// The second candidate, a preference, promotes on one supporting event.
		const support = {
			eventId: "evt-support",
			body: "I prefer morning deploys.",
			timestamp: new Date("2026-03-20T10:00:00Z"),
			role: "user",
		}
		const db = createMockDb({
			test_structured_mem: structured,
			test_events: createMockCollection({
				...searchProposes([support]),
				findOne: vi.fn(async () => support),
				find: vi.fn(() => ({ toArray: vi.fn(async () => [support]) })),
			}),
			test_procedures: createMockCollection(),
		})
		const failure = new Error("second candidate failed")
		vi.mocked(writeStructuredMemory)
			.mockImplementationOnce(async ({ entry }) => {
				writtenKeys.add(entry.key)
				return { upserted: true, id: entry.key }
			})
			.mockRejectedValueOnce(failure)
			.mockImplementationOnce(async ({ entry }) => {
				writtenKeys.add(entry.key)
				return { upserted: true, id: entry.key }
			})

		const event = {
			eventId: "evt-partial-candidates",
			agentId: "agent-1",
			role: "user" as const,
			body: "Remember this: the launch is blocked. I prefer morning deploys.",
			timestamp: new Date("2026-03-21T10:00:00Z"),
			scope: "agent" as const,
			scopeRef: "agent:agent-1",
		}

		await expect(
			promoteDerivedMemoryFromEvent({
				db,
				prefix: "test_",
				embeddingMode: "automated",
				event,
			}),
		).rejects.toBe(failure)
		await expect(
			promoteDerivedMemoryFromEvent({
				db,
				prefix: "test_",
				embeddingMode: "automated",
				event,
			}),
		).resolves.toEqual({
			structuredCreated: 1,
			proceduresCreated: 0,
			skipped: false,
		})
		expect(writeStructuredMemory).toHaveBeenCalledTimes(3)
		expect(writtenKeys.size).toBe(2)
	})

	it("declares projection-run bookkeeping best-effort: a log line and a counter, never a failed promotion", async () => {
		resetBestEffortFailureCounts()
		const { recordProjectionRun } = await import("./mongodb-ops.js")
		vi.mocked(recordProjectionRun).mockRejectedValue(
			new Error("ops unavailable"),
		)

		const db = createMockDb({
			test_structured_mem: createMockCollection({
				findOne: vi.fn(async () => null),
			}),
			test_procedures: createMockCollection({
				findOne: vi.fn(async () => null),
			}),
		})

		const result = await promoteDerivedMemoryFromEvent({
			db,
			prefix: "test_",
			embeddingMode: "automated",
			event: {
				eventId: "evt-ops-1",
				agentId: "agent-1",
				role: "user",
				body: "Remember this: the launch codeword is Blue Finch.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(result).toEqual({
			structuredCreated: 1,
			proceduresCreated: 0,
			skipped: false,
		})
		expect(loggerMocks.warn).toHaveBeenCalledWith(
			"best-effort structured promotion-projection-run failed",
			{},
		)
		expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain(
			"ops unavailable",
		)
		expect(getBestEffortFailureCounts()).toMatchObject({
			"structured promotion-projection-run": 1,
		})
	})
})

describe("TTL expiry guards (B1)", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("excludes expired events when searching for supporting evidence", async () => {
		const structuredCol = createMockCollection()
		const eventsCol = createMockCollection()

		await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			event: {
				eventId: "evt-ttl-1",
				agentId: "agent-1",
				role: "user",
				body: "I prefer concise answers with direct tradeoffs.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(eventsCol.aggregate).toHaveBeenCalled()
		const pipeline = (eventsCol.aggregate as ReturnType<typeof vi.fn>).mock
			.calls[0]?.[0] as Document[]
		expect(pipeline[1]?.$match).toMatchObject({
			$and: expect.arrayContaining([
				{
					$or: [
						{ expiresAt: { $exists: false } },
						{ expiresAt: { $gt: expect.any(Date) } },
					],
				},
				{
					$or: [
						{ validAt: { $exists: false } },
						{ validAt: { $lte: expect.any(Date) } },
					],
				},
				{
					$or: [
						{ invalidAt: { $exists: false } },
						{ invalidAt: null },
						{ invalidAt: { $gt: expect.any(Date) } },
					],
				},
			]),
		})
	})

	it("excludes expired durable memories from the promotion identity lookup", async () => {
		const identityFindOne = vi.fn(async () => null)
		const structuredCol = createMockCollection({ findOne: identityFindOne })
		const eventsCol = createMockCollection()

		await resolveStructuredCandidatesForPromotion({
			db: createMockDb({
				test_structured_mem: structuredCol,
				test_events: eventsCol,
			}),
			prefix: "test_",
			event: {
				eventId: "evt-ttl-2",
				agentId: "agent-1",
				role: "user",
				body: "I prefer concise answers with direct tradeoffs.",
				timestamp: new Date("2026-03-21T10:00:00Z"),
				scope: "agent",
				scopeRef: "agent:agent-1",
			},
		})

		expect(identityFindOne).toHaveBeenCalled()
		expect(identityFindOne.mock.calls[0]?.[0]).toMatchObject({
			$or: [
				{ expiresAt: { $exists: false } },
				{ expiresAt: { $gt: expect.any(Date) } },
			],
		})
	})
})

describe("extractLlmStructuredCandidates", () => {
	const event = {
		eventId: "evt-llm-1",
		agentId: "agent-1",
		role: "user" as const,
		body: "By the way, I always switch the editor to dark mode.",
		timestamp: new Date("2026-03-21T10:00:00Z"),
		scope: "agent" as const,
		scopeRef: "agent:agent-1",
	}

	it("maps LLM-extracted facts into structured fact candidates", async () => {
		const provider = mockLlmProvider(
			JSON.stringify({
				facts: ["User prefers dark mode in the editor"],
				qa_pairs: [],
				has_personal_content: true,
			}),
		)

		const candidates = await extractLlmStructuredCandidates({
			event,
			provider,
			model: "gpt-4o-mini",
		})

		expect(candidates).toHaveLength(1)
		const fact = candidates[0]
		expect(fact.type).toBe("fact")
		expect(fact.value).toBe("User prefers dark mode in the editor")
		expect(fact.sourceEventIds).toEqual(["evt-llm-1"])
		expect(fact.promotionReason).toBe("llm-extraction")
		expect(fact.promotionPolicy).toBe("requires-reinforcement")
	})

	it("returns no candidates when the LLM extracts no facts", async () => {
		const provider = mockLlmProvider(JSON.stringify({ facts: [] }))
		const candidates = await extractLlmStructuredCandidates({
			event,
			provider,
			model: "gpt-4o-mini",
		})
		expect(candidates).toEqual([])
	})
})
