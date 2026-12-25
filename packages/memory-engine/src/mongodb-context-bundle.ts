import type { Db, Document } from "mongodb"
import { type MemoryScope, createSubsystemLogger } from "@memongo/lib"
import {
	derivationFromRole,
	isUserDerivation,
	parseResultRole,
} from "./memory-derivation.js"
import { buildDiscoveryProjection } from "./mongodb-discovery-projections.js"
import { searchDiscoveryCandidates } from "./mongodb-discovery-search.js"
import { hydrateActiveSlate } from "./mongodb-active-slate.js"
import { synthesizeProfile, type ProfileSynthesis } from "./mongodb-profile.js"
import { resolveTimeRangePreset } from "./mongodb-retrieval-planner.js"
import { episodesCollection, eventsCollection } from "./mongodb-schema.js"
import { sharedDocumentOrigin, resolveScopeRef } from "./mongodb-scope.js"
import { emitTelemetry, type TelemetryDocument } from "./mongodb-telemetry.js"
import {
	ErasureGateConflictError,
	type AdmissionToken,
} from "./mongodb-write-fence.js"
import { buildEventLifecycleClause } from "./mongodb-temporal.js"
import type {
	SearchLaneOutcome,
	SearchOutcomeStatus,
} from "./search-outcomes.js"
import {
	SectionFailureCollector,
	nestSectionFailures,
	sectionFailuresFromLaneOutcomes,
	type SectionFailure,
} from "./section-failures.js"
import type {
	MemoryContextBundle,
	MemoryContextBundleRequest,
	MemoryContextBundleSection,
	MemoryContextBundleSectionItem,
	MemoryDiscoveryProjection,
	MemoryDiscoveryProjectionKind,
	MemoryResultDerivation,
	MemorySearchResult,
	MemorySearchTimeRange,
	MemorySearchTrustSummary,
} from "./types.js"
import { readNearest } from "./mongodb-turn-order.js"

const log = createSubsystemLogger("memory:mongodb:context-bundle")
function emitReadTelemetry(
	db: Db,
	prefix: string,
	doc: Omit<TelemetryDocument, "ts">,
	admission?: AdmissionToken,
): void {
	if (admission) {
		void emitTelemetry(db, prefix, doc, { admission }).catch(() =>
			log.warn("context-bundle telemetry emit failed"),
		)
	} else {
		emitTelemetry(db, prefix, doc)
	}
}

const DEFAULT_TOKEN_BUDGET = 450
const DEFAULT_QUERY_TOKEN_BUDGET = 4000
const MIN_TOKEN_BUDGET = 128
const MAX_TOKEN_BUDGET = 16_000
// Measured: asking searchV2 for 50 reorders its top and drops evidence that 20
// keeps within the same budget, so more are searched only when more may show.
const DEFAULT_EVIDENCE_CANDIDATES = 20
const MAX_EVIDENCE_ITEMS = 50
const SUPPORT_BUDGET_SHARE = 0.25
const DEFAULT_MAX_PROJECTION_ITEMS = 4
const MAX_PROJECTION_ITEMS = 8
const DEFAULT_MAX_RECENT_EVENTS = 4
const MAX_RECENT_EVENTS = 8
const DEFAULT_MAX_ACTIVE_ITEMS = 4
const MAX_PROFILE_ITEMS = 6
const CUT_QUESTION_CHARS = 400

type SearchBundleResult = {
	results: MemorySearchResult[]
	/** The other turn of a hit's exchange, keyed by the hit's path. */
	partners?: ReadonlyMap<string, MemorySearchResult>
	/** Paths of conversation turns in conversation order. */
	turnOrder?: string[]
	pathsExecuted: string[]
	trustSummary?: MemorySearchTrustSummary
	/** X-09: the search's lane rows, status and throttle marker, kept verbatim. */
	laneOutcomes?: SearchLaneOutcome[]
	outcomeStatus?: SearchOutcomeStatus
	throttled?: { retryAfterMs: number }
	/** Rows for optional enrichment (context expansion) that failed. */
	failures?: SectionFailure[]
}

type CandidateSection = {
	kind: MemoryContextBundleSection["kind"]
	title: string
	summary?: string
	items: MemoryContextBundleSectionItem[]
	partial?: boolean
}

type EpisodeSummaryDoc = {
	episodeId?: string
	title?: string
	summary?: string
	shortTermSummary?: string
	mediumTermSummary?: string
	longTermSummary?: string
	topics?: string[]
	timeRange?: {
		start?: Date
		end?: Date
	}
	scope?: MemoryScope
	scopeRef?: string
	sourceEventIds?: string[]
}

function estimateTokens(text: string): number {
	if (!text.trim()) {
		return 0
	}
	return Math.max(1, Math.ceil(text.length / 4))
}

function clampTokenBudget(
	tokenBudget: number | undefined,
	defaultValue: number,
): number {
	if (!Number.isFinite(tokenBudget)) {
		return defaultValue
	}
	return Math.max(
		MIN_TOKEN_BUDGET,
		Math.min(MAX_TOKEN_BUDGET, Math.floor(tokenBudget ?? 0)),
	)
}

function clampCount(
	value: number | undefined,
	defaultValue: number,
	maxValue: number,
): number {
	if (!Number.isFinite(value)) {
		return defaultValue
	}
	return Math.max(1, Math.min(maxValue, Math.floor(value ?? 0)))
}

function getSourceEventIds(doc: {
	sourceEventIds?: unknown
}): string[] | undefined {
	if (!Array.isArray(doc.sourceEventIds)) {
		return undefined
	}
	const ids = doc.sourceEventIds.filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	)
	return ids.length > 0 ? ids : undefined
}

function resolveTimeRange(
	timeRange?: MemorySearchTimeRange,
): { start: Date; end: Date } | undefined {
	if (!timeRange) {
		return undefined
	}
	if (timeRange.start || timeRange.end) {
		const end = timeRange.end ? new Date(timeRange.end) : new Date()
		const start = timeRange.start
			? new Date(timeRange.start)
			: resolveTimeRangePreset("last-7d", end).start
		return { start, end }
	}
	if (timeRange.preset) {
		return resolveTimeRangePreset(timeRange.preset, new Date())
	}
	return undefined
}

/**
 * Recent events are read with the EVENT's own scope/scopeRef, so drilling into a
 * session means swapping the query identity. A caller-supplied sessionId is not
 * a dimension of the authorized policy, so it must only ever NARROW inside the
 * authorized identity — never replace it.
 *
 * Containment we can actually prove:
 *  - a session-scoped caller may only read its own session, so the requested
 *    sessionId is ignored entirely;
 *  - an agent-wide caller owns every session under that agentId, so narrowing
 *    to one of them is safe.
 *
 * Every other authorized scope (user/workspace/tenant/global) keeps its own
 * identity and ignores the requested sessionId — it fails closed rather than
 * escaping into a session that may belong to another tenant.
 */
function resolveRecentEventIdentity(params: {
	agentId: string
	scope: MemoryScope
	scopeRef: string
	requestedSessionId?: string
}): { scope: MemoryScope; scopeRef: string; sessionId?: string } {
	const { agentId, scope, scopeRef } = params
	if (scope === "session") {
		return {
			scope,
			scopeRef,
			...(scopeRef.startsWith("session:")
				? { sessionId: scopeRef.slice("session:".length) }
				: {}),
		}
	}
	const requested = params.requestedSessionId?.trim()
	if (requested && scopeRef === resolveScopeRef({ scope: "agent", agentId })) {
		return {
			scope: "session",
			scopeRef: resolveScopeRef({
				scope: "session",
				agentId,
				sessionId: requested,
			}),
			sessionId: requested,
		}
	}
	return { scope, scopeRef }
}

function summarizeSources(items: Array<{ source?: string }>): string {
	const unique = Array.from(
		new Set(
			items
				.map((item) => item.source?.trim())
				.filter((value): value is string => Boolean(value)),
		),
	)
	return unique.length > 0 ? unique.join(", ") : "memory"
}

function searchResultTitle(result: MemorySearchResult): string {
	if (result.citation?.trim()) {
		return result.citation
	}
	if (result.canonicalId?.trim()) {
		return result.canonicalId
	}
	return result.path
}

function formatTimestamp(value?: Date): string | undefined {
	if (!(value instanceof Date)) {
		return undefined
	}
	return value.toISOString().replace(".000Z", "Z")
}

// JSON.stringify escapes all C0 controls but emits U+0085/U+2028/U+2029
// raw; escaping those three keeps framed text free of any line-terminating
// code point, so payload text can never start a line.
function frameUntrusted(value: string | undefined): string {
	const trimmed = value?.trim()
	if (!trimmed) {
		return ""
	}
	return JSON.stringify(trimmed)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/\u0085/g, "\\u0085")
}

const KNOWN_DERIVATIONS = new Set<string>([
	"user",
	"user-extracted",
	"agent",
	"derived",
	"inferred",
	"reference",
] satisfies Array<MemoryResultDerivation>)

// Both section selection and item markers use derivation before role.
function resolveEvidenceDerivation(source: {
	derivation?: unknown
	role?: unknown
}): MemoryResultDerivation | undefined {
	const derivation = source.derivation
	if (typeof derivation === "string" && KNOWN_DERIVATIONS.has(derivation)) {
		return derivation as MemoryResultDerivation
	}
	const role = parseResultRole(source.role)
	if (role) {
		return derivationFromRole(role)
	}
	return undefined
}

// Authorship comes only from provenance metadata (RET-09), never item
// text; unknown or absent provenance must not read as user-stated.
function authorshipMarker(item: MemoryContextBundleSectionItem): string {
	const derivation = resolveEvidenceDerivation(item.metadata ?? {})
	return derivation ? `[${derivation}]` : "[unattributed]"
}

function renderItem(item: MemoryContextBundleSectionItem): string {
	// Trusted markers (authorship, timestamp, trust enum) render outside
	// the quotes so they stay structurally distinct from framed payload.
	const title = frameUntrusted(item.title) || '"Untitled"'
	const summary = frameUntrusted(item.summary)
	const pathLabel = frameUntrusted(item.path)
	const timeLabel = formatTimestamp(item.timestamp)
	const trustLabel = item.trust?.confidence

	// A turn whose author is known needs no title: its event path is its one id.
	const turn = turnPath(item)
	if (turn && resolveEvidenceDerivation(item.metadata ?? {})) {
		const time = timeLabel?.slice(0, 16).replace("T", " ")
		return [
			`- ${authorshipMarker(item)}`,
			time && `[${time}]`,
			summary,
			// A short turn added cut is whole, so its line must not say it is cut.
			item.metadata?.cut === true &&
				item.summary.length >= CUT_QUESTION_CHARS &&
				"{cut}",
			trustLabel && trustLabel !== "high" && `{trust:${trustLabel}}`,
			`(${frameUntrusted(turn)})`,
		]
			.filter(Boolean)
			.join(" ")
	}

	let line = `- ${authorshipMarker(item)} ${title}`
	if (timeLabel) {
		line += ` [${timeLabel}]`
	}
	if (summary) {
		line += `: ${summary}`
	}
	if (trustLabel) {
		line += ` {trust:${trustLabel}}`
	}
	if (pathLabel) {
		line += ` (${pathLabel})`
	}
	return line
}

function renderSectionText(
	section: {
		title: string
		summary?: string
		items: MemoryContextBundleSectionItem[]
	},
	itemLines: string[] = section.items.map(renderItem),
): string {
	const lines = [`## ${section.title}`]
	// Summaries embed stored source labels and the client sessionId.
	const summary = frameUntrusted(section.summary)
	if (summary) {
		lines.push(summary)
	}
	lines.push(...itemLines)
	return lines.join("\n")
}

function materializeSection(
	candidate: CandidateSection,
	remainingBudget: number,
): MemoryContextBundleSection | null {
	if (candidate.items.length === 0 && !candidate.summary?.trim()) {
		return null
	}
	const keptItems: MemoryContextBundleSectionItem[] = []
	let truncated = false

	const baseText = renderSectionText({
		title: candidate.title,
		summary: candidate.summary,
		items: [],
	})
	if (estimateTokens(baseText) > remainingBudget) {
		return null
	}

	for (const item of candidate.items) {
		const nextItems = [...keptItems, item]
		const nextText = renderSectionText({
			title: candidate.title,
			summary: candidate.summary,
			items: nextItems,
		})
		if (estimateTokens(nextText) <= remainingBudget) {
			keptItems.push(item)
			continue
		}
		truncated = true
		break
	}

	const rendered = renderSectionText({
		title: candidate.title,
		summary: candidate.summary,
		items: keptItems,
	})
	return {
		kind: candidate.kind,
		title: candidate.title,
		...(candidate.summary?.trim() ? { summary: candidate.summary.trim() } : {}),
		items: keptItems,
		estimatedTokens: estimateTokens(rendered),
		truncated,
		partial: candidate.partial ?? false,
	}
}

const EPISODE_SUMMARY_PROJECTION: Document = {
	episodeId: 1,
	title: 1,
	summary: 1,
	shortTermSummary: 1,
	mediumTermSummary: 1,
	longTermSummary: 1,
	topics: 1,
	timeRange: 1,
	scope: 1,
	scopeRef: 1,
	sourceEventIds: 1,
}

async function loadEpisodeSummary(params: {
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	query?: string
	timeRange?: MemorySearchTimeRange
}): Promise<EpisodeSummaryDoc | null> {
	const { db, prefix, agentId, scope, scopeRef, query, timeRange } = params
	const tenant = { agentId, scope, scopeRef }
	const resolvedTimeRange = resolveTimeRange(timeRange)
	const windowFilter: Document = resolvedTimeRange
		? {
				"timeRange.end": { $gte: resolvedTimeRange.start },
				"timeRange.start": { $lte: resolvedTimeRange.end },
			}
		: {}
	const sort: Record<string, 1 | -1> = { "timeRange.end": -1, updatedAt: -1 }
	if (!query) {
		return episodesCollection(db, prefix)
			.find({ ...tenant, status: { $ne: "deleted" }, ...windowFilter })
			.sort(sort)
			.limit(1)
			.project(EPISODE_SUMMARY_PROJECTION)
			.next() as Promise<EpisodeSummaryDoc | null>
	}
	const [match] = await searchDiscoveryCandidates({
		collection: episodesCollection(db, prefix),
		indexName: "episode_autocomplete",
		healthCollection: "episodes",
		lane: "episodic",
		query,
		textPaths: ["title", "summary", "topics"],
		tenant,
		mustNot: [{ equals: { path: "status", value: "deleted" } }],
		recheck: { ...tenant, status: { $ne: "deleted" }, ...windowFilter },
		sort,
		limit: 1,
		project: EPISODE_SUMMARY_PROJECTION,
	})
	return (match as EpisodeSummaryDoc | undefined) ?? null
}

/** The event path of a conversation turn, the same in every section. */
function turnPath(item: {
	path?: string
	canonicalId?: string
}): string | undefined {
	if (item.path?.startsWith("events/")) return item.path
	return item.canonicalId?.startsWith("event:")
		? `events/${item.canonicalId.slice("event:".length)}`
		: undefined
}

type AdmittedSections = {
	sections: Map<CandidateSection, MemoryContextBundleSection>
	parts: string[]
	truncated: boolean
}

/**
 * Sections in candidate order, each in what the earlier ones left. Given the
 * turns already shown (a query bundle), no turn is shown again and a section
 * that keeps none of its items is left out rather than rendered as a heading.
 */
function admitSections(
	candidates: CandidateSection[],
	committed: string[],
	tokenBudget: number,
	shownTurns?: ReadonlySet<string>,
): AdmittedSections {
	const sections: AdmittedSections["sections"] = new Map()
	const parts: string[] = []
	let truncated = false
	const shown = new Set(shownTurns)
	for (const candidate of candidates) {
		const items = shownTurns
			? candidate.items.filter((item) => !shown.has(turnPath(item) ?? ""))
			: candidate.items
		if (candidate.items.length > 0 && items.length === 0) continue
		// Per-section estimates never see the "\n\n" join separators, so a
		// summed budget can admit sections whose joined render overflows.
		// Charge each pending separator before admitting the next section.
		const before = [...committed, ...parts]
		const committedText = before.join("\n\n")
		const committedTokens = estimateTokens(
			before.length > 0 ? `${committedText}\n\n` : committedText,
		)
		const section = materializeSection(
			{ ...candidate, items },
			Math.max(0, tokenBudget - committedTokens),
		)
		if (!section || (shownTurns && items.length && !section.items.length)) {
			truncated = true
			continue
		}
		sections.set(candidate, section)
		for (const item of section.items) {
			const turn = turnPath(item)
			if (turn) shown.add(turn)
		}
		parts.push(renderSectionText(section))
		truncated ||= section.truncated
	}
	return { sections, parts, truncated }
}

function isExplicitEvidence(result: MemorySearchResult): boolean {
	return isUserDerivation(resolveEvidenceDerivation(result))
}

function toEvidenceItem(result: MemorySearchResult) {
	const shared = sharedDocumentOrigin(result)
	return {
		title: searchResultTitle(result),
		summary: result.text ?? result.snippet,
		path: result.path,
		source: result.source,
		canonicalId: result.canonicalId,
		timestamp: result.timestamp,
		scope: result.scope ?? shared?.scope,
		scopeRef: result.scopeRef ?? shared?.scopeRef,
		sourceEventIds: result.sourceEventIds,
		trust: result.trust,
		// RET-09: surface the classification basis so bundle consumers (and
		// tests) can see WHY an item landed in its section.
		metadata: {
			...(result.role ? { role: result.role } : {}),
			...(result.derivation ? { derivation: result.derivation } : {}),
		},
	}
}

type EvidenceEntry = {
	result: MemorySearchResult
	item: ReturnType<typeof toEvidenceItem>
	line: string
}

function toEvidenceEntry(
	result: MemorySearchResult,
	cut = false,
): EvidenceEntry {
	const full = toEvidenceItem(result)
	const item = cut
		? {
				...full,
				summary: full.summary.slice(0, CUT_QUESTION_CHARS),
				metadata: { ...full.metadata, cut },
			}
		: full
	// A short turn added cut is whole, so its line must not say it is cut.
	const line = renderItem(
		full.summary.length > CUT_QUESTION_CHARS ? item : full,
	)
	return { result, item, line }
}

/**
 * Split search results into explicit evidence (user-stated facts) and
 * derived insights (agent-extracted, inferred). Prevents retrieval dilution
 * where derived insights crowd out explicit facts in a single result set.
 * (Phase 3.2 — Multi-Level Prefetching, from Honcho two-pass pattern)
 */
function buildEvidenceSections(
	entries: EvidenceEntry[],
	turnOrder: string[] = [],
) {
	const turns: EvidenceEntry[] = []
	const explicit: EvidenceEntry[] = []
	const derived: EvidenceEntry[] = []
	for (const entry of entries) {
		if (turnPath(entry.result)) {
			turns.push(entry)
		} else if (isExplicitEvidence(entry.result)) {
			explicit.push(entry)
		} else {
			derived.push(entry)
		}
	}

	const sections: Array<{ candidate: CandidateSection; lines: string[] }> = []
	const add = (title: string, chosen: EvidenceEntry[], summary: string) => {
		if (chosen.length === 0) return
		sections.push({
			candidate: {
				kind: "query-evidence",
				title,
				summary,
				items: chosen.map((entry) => entry.item),
			},
			lines: chosen.map((entry) => entry.line),
		})
	}

	const place = new Map(turnOrder.map((path, index) => [path, index]))
	turns.sort(
		(a, b) =>
			(a.result.timestamp?.getTime() ?? 0) -
				(b.result.timestamp?.getTime() ?? 0) ||
			(a.result.sessionId ?? "").localeCompare(b.result.sessionId ?? "") ||
			(place.get(a.result.path) ?? 0) - (place.get(b.result.path) ?? 0),
	)
	add(
		"Conversation Evidence",
		turns,
		`${turns.length} conversation turn${turns.length === 1 ? "" : "s"}, oldest first.`,
	)

	add(
		"Direct Evidence",
		explicit,
		`${explicit.length} user-stated fact${explicit.length === 1 ? "" : "s"} across ${summarizeSources(explicit.map((entry) => entry.item))}.`,
	)

	const sourceSummary = summarizeSources(derived.map((entry) => entry.item))
	// RET-09: the derived bucket can hold cited reference spans (KB)
	// alongside agent-generated text — say which, instead of labeling
	// everything "agent-inferred".
	const referenceCount = derived.filter(
		(entry) => entry.item.metadata?.derivation === "reference",
	).length
	const agentCount = derived.length - referenceCount
	add(
		"Derived Insights",
		derived,
		referenceCount > 0
			? `${agentCount} agent-inferred insight${agentCount === 1 ? "" : "s"} and ${referenceCount} reference span${referenceCount === 1 ? "" : "s"} across ${sourceSummary}.`
			: `${derived.length} agent-inferred insight${derived.length === 1 ? "" : "s"} across ${sourceSummary}.`,
	)

	return sections
}

/** One addition to the evidence: turns, a long question perhaps still cut. */
type PackingStep = {
	turns: MemorySearchResult[]
	cut?: MemorySearchResult
	/** The line characters it adds at most. */
	chars: number
	/** A step that comes directly after this one, wherever this one is placed. */
	then?: PackingStep
}

const lineChars = (result: MemorySearchResult, cut = false) =>
	toEvidenceEntry(result, cut).line.length

/**
 * One order for every budget, packed until the first step that does not fit,
 * so a larger budget only adds. Two orders share it: search order, which keeps
 * a long turn the search ranked high, and rank times length, which keeps many
 * short ones. A step takes whichever place comes first, counted in characters,
 * so it is shown when it would fit in half the room under either.
 */
function packingSteps(
	results: MemorySearchResult[],
	partners: ReadonlyMap<string, MemorySearchResult> | undefined,
): PackingStep[] {
	const step = (
		turns: MemorySearchResult[],
		cut?: MemorySearchResult,
	): PackingStep => ({
		turns,
		cut,
		chars: turns.reduce((n, turn) => n + lineChars(turn, turn === cut), 0),
	})
	const isLong = (result: MemorySearchResult) =>
		(result.text ?? result.snippet).length > CUT_QUESTION_CHARS
	const hits: PackingStep[] = []
	const replies: PackingStep[] = []
	const fullQuestions: PackingStep[] = []
	const exchange = (
		question: MemorySearchResult,
		reply: MemorySearchResult,
		into: PackingStep[],
		questionFound = false,
	) => {
		if (!isLong(question)) {
			into.push(step([question, reply]))
			return
		}
		const cut = step([question, reply], question)
		into.push(cut)
		const full = {
			turns: [question],
			chars: lineChars(question) - lineChars(question, true),
		}
		// The text of a user hit is what was found; a question that only came
		// with its reply waits until everything else is in.
		if (questionFound) cut.then = full
		else fullQuestions.push(full)
	}
	for (const result of results) {
		const partner = partners?.get(result.path)
		if (partner?.role === "user") {
			exchange(partner, result, hits)
		} else if (
			partner?.role === "assistant" &&
			isLong(result) &&
			lineChars(partner) <= lineChars(result) - lineChars(result, true)
		) {
			// Cut, the question and its reply take no more than the question did.
			exchange(result, partner, hits, true)
		} else {
			hits.push(step([result]))
			if (partner?.role === "assistant") exchange(result, partner, replies)
		}
	}

	const inSearchOrder = [...hits, ...replies, ...fullQuestions]
	const place = new Map<PackingStep, number>()
	const rank = new Map(inSearchOrder.map((each, index) => [each, index + 1]))
	const byRankAndLength = [...inSearchOrder].sort(
		(a, b) => (rank.get(a) ?? 0) * a.chars - (rank.get(b) ?? 0) * b.chars,
	)
	for (const order of [byRankAndLength, inSearchOrder]) {
		let chars = 0
		for (const each of order) {
			chars += each.chars
			place.set(each, Math.min(chars, place.get(each) ?? chars))
		}
	}
	return byRankAndLength
		.sort((a, b) => (place.get(a) ?? 0) - (place.get(b) ?? 0))
		.flatMap((each) => (each.then ? [each, each.then] : [each]))
}

/**
 * An assistant turn comes only with the question it answers. A question over
 * CUT_QUESTION_CHARS is cut while the room does not hold it in full. After the
 * first step that does not fit, the hits not yet shown fill the room left, all
 * marked cut: unlike the other turns, a larger budget may not show them.
 */
function admitEvidence(params: {
	results: MemorySearchResult[]
	partners?: ReadonlyMap<string, MemorySearchResult>
	turnOrder?: string[]
	maxHits: number
	committed: string[]
	tokenBudget: number
}): AdmittedSections & { shownTurns: Set<string> } {
	const { committed, tokenBudget } = params
	let admitted: EvidenceEntry[] = []
	let truncated = false
	const render = (entries: EvidenceEntry[]) =>
		buildEvidenceSections(entries).map(({ candidate, lines }) =>
			renderSectionText(candidate, lines),
		)
	const fits = (entries: EvidenceEntry[]) =>
		estimateTokens([...committed, ...render(entries)].join("\n\n")) <=
		tokenBudget

	const shownTurns = new Set<string>()
	for (const { turns, cut } of packingSteps(
		params.results.slice(0, params.maxHits),
		params.partners,
	)) {
		const next = [...admitted]
		for (const result of turns) {
			const turn = turnPath(result)
			if (!turn || !shownTurns.has(turn)) {
				next.push(toEvidenceEntry(result, result === cut))
			} else if (result !== cut) {
				const at = next.findIndex(
					(entry) =>
						turnPath(entry.result) === turn &&
						"cut" in (entry.item.metadata ?? {}),
				)
				if (at >= 0) next[at] = toEvidenceEntry(result)
			}
		}
		if (!fits(next)) {
			truncated = true
			break
		}
		admitted = next
		for (const result of turns) {
			const turn = turnPath(result)
			if (turn) shownTurns.add(turn)
		}
	}

	for (const result of truncated
		? params.results.slice(0, params.maxHits)
		: []) {
		const turn = turnPath(result)
		if (turn ? shownTurns.has(turn) : admitted.some((e) => e.result === result))
			continue
		const partner = params.partners?.get(result.path)
		const question =
			partner?.role === "user" && !shownTurns.has(turnPath(partner) ?? "")
				? [partner]
				: []
		const more = [...question, result].map((each) =>
			toEvidenceEntry(each, true),
		)
		if (!fits([...admitted, ...more])) continue
		admitted = [...admitted, ...more]
		for (const entry of more) {
			const shown = turnPath(entry.result)
			if (shown) shownTurns.add(shown)
		}
	}

	// Facts and references are listed in search order, not in packing order.
	const searched = new Map(params.results.map((result, i) => [result, i]))
	admitted.sort(
		(a, b) => (searched.get(a.result) ?? 0) - (searched.get(b.result) ?? 0),
	)

	const sections: AdmittedSections["sections"] = new Map()
	const parts: string[] = []
	for (const { candidate, lines } of buildEvidenceSections(
		admitted,
		params.turnOrder,
	)) {
		const text = renderSectionText(candidate, lines)
		sections.set(candidate, {
			...candidate,
			estimatedTokens: estimateTokens(text),
			truncated,
			partial: false,
		})
		parts.push(text)
	}
	return { sections, parts, truncated, shownTurns }
}

function buildSummarySection(
	summaryDoc: EpisodeSummaryDoc,
): CandidateSection | null {
	const chosenSummary =
		summaryDoc.shortTermSummary ??
		summaryDoc.mediumTermSummary ??
		summaryDoc.longTermSummary ??
		summaryDoc.summary
	if (!chosenSummary?.trim()) {
		return null
	}
	return {
		kind: "summary",
		title: "Episode Summary",
		items: [
			{
				title: summaryDoc.title?.trim() || "Recent episode",
				summary: chosenSummary.trim().slice(0, 900),
				path: summaryDoc.episodeId
					? `episode:${summaryDoc.episodeId}`
					: undefined,
				source: "episodic",
				timestamp: summaryDoc.timeRange?.end,
				scope: summaryDoc.scope,
				scopeRef: summaryDoc.scopeRef,
				sourceEventIds: getSourceEventIds(summaryDoc),
				metadata:
					Array.isArray(summaryDoc.topics) && summaryDoc.topics.length > 0
						? { topics: summaryDoc.topics.slice(0, 8) }
						: undefined,
			},
		],
	}
}

function buildRecentEventsSection(
	sessionId: string | undefined,
	eventDocs: Document[],
): CandidateSection | null {
	if (eventDocs.length === 0) {
		return null
	}
	return {
		kind: "recent-events",
		title: sessionId ? "Recent Session Events" : "Recent Events",
		summary: sessionId
			? `Most recent conversation anchors from session ${sessionId}.`
			: "Most recent conversation anchors in the requested scope.",
		items: eventDocs.map((doc) => ({
			title:
				typeof doc.role === "string" && doc.role.trim()
					? `${doc.role} event`
					: "conversation event",
			summary: typeof doc.body === "string" ? doc.body.slice(0, 700) : "",
			path:
				typeof doc.eventId === "string" ? `events/${doc.eventId}` : undefined,
			source: "conversation",
			canonicalId:
				typeof doc.eventId === "string" ? `event:${doc.eventId}` : undefined,
			timestamp: doc.timestamp instanceof Date ? doc.timestamp : undefined,
			scope:
				typeof doc.scope === "string" ? (doc.scope as MemoryScope) : undefined,
			scopeRef: typeof doc.scopeRef === "string" ? doc.scopeRef : undefined,
			sourceEventIds:
				typeof doc.eventId === "string" ? [doc.eventId] : undefined,
			metadata: typeof doc.role === "string" ? { role: doc.role } : undefined,
		})),
	}
}

function buildDiscoverySection(
	projection: MemoryDiscoveryProjection,
): CandidateSection | null {
	const items = projection.sections.flatMap((section) =>
		section.evidence.map((entry) => ({
			title: `${section.title}: ${entry.title}`,
			summary: entry.summary,
			path: entry.path,
			source: entry.source,
			canonicalId: entry.canonicalId,
			timestamp: entry.timestamp,
			scope: entry.scope,
			scopeRef: entry.scopeRef,
			sourceEventIds: entry.sourceEventIds,
		})),
	)
	if (items.length === 0 && !projection.summary.trim()) {
		return null
	}
	return {
		kind: "discovery-projection",
		title: "Discovery Projection",
		summary: projection.summary,
		items,
		partial: projection.metadata.partial,
	}
}

function buildProfileSection(
	profile: ProfileSynthesis,
): CandidateSection | null {
	const items: MemoryContextBundleSectionItem[] = [
		...profile.decisions.slice(0, 2).map((item) => ({
			title: `Decision: ${item.key}`,
			summary: item.value.slice(0, 500),
			source: "structured",
			timestamp: item.validFrom ?? item.updatedAt,
			metadata: { salience: item.salience },
		})),
		...profile.facts.slice(0, 2).map((item) => ({
			title: `Fact: ${item.key}`,
			summary: item.value.slice(0, 500),
			source: "structured",
			timestamp: item.validFrom ?? item.updatedAt,
			metadata: { salience: item.salience },
		})),
		...profile.todos.slice(0, 1).map((item) => ({
			title: `Todo: ${item.key}`,
			summary: item.value.slice(0, 500),
			source: "structured",
			timestamp: item.validFrom ?? item.updatedAt,
			metadata: { salience: item.salience },
		})),
		...profile.topEntities.slice(0, 1).map((item) => ({
			title: `Entity: ${item.name}`,
			summary: `${item.type} with ${item.relationCount} linked relation${item.relationCount === 1 ? "" : "s"}.`,
			source: "graph",
		})),
	].slice(0, MAX_PROFILE_ITEMS)

	if (items.length === 0) {
		return null
	}
	const lastActive = profile.activityPatterns.lastActive
	return {
		kind: "profile",
		title: "Profile Synthesis",
		summary: lastActive
			? `Profile synthesis across structured memory, entities, episodes, and events. Last active at ${lastActive.toISOString().replace(".000Z", "Z")}.`
			: "Profile synthesis across structured memory, entities, episodes, and events.",
		items,
	}
}

export async function buildContextBundle(params: {
	admission?: AdmissionToken
	db: Db
	prefix: string
	agentId: string
	scope: MemoryScope
	scopeRef: string
	request?: MemoryContextBundleRequest
	search?: (params: {
		query: string
		scope: MemoryScope
		scopeRef: string
		maxResults: number
		sessionId?: string
	}) => Promise<SearchBundleResult>
}): Promise<MemoryContextBundle> {
	const startedAt = Date.now()
	const { db, prefix, agentId, scope, scopeRef } = params
	if (
		params.admission &&
		(params.admission.kind !== "admission" ||
			params.admission.agentId !== agentId)
	)
		throw new ErasureGateConflictError(agentId)
	const request = params.request ?? {}
	const isWakeUp = request.mode === "wake-up"
	const query = isWakeUp ? undefined : request.query?.trim() || undefined
	const recentEventIdentity = resolveRecentEventIdentity({
		agentId,
		scope,
		scopeRef,
		requestedSessionId:
			typeof request.sessionId === "string" ? request.sessionId : undefined,
	})
	const sessionId = recentEventIdentity.sessionId
	const tokenBudget = isWakeUp
		? 250
		: clampTokenBudget(
				request.tokenBudget,
				query ? DEFAULT_QUERY_TOKEN_BUDGET : DEFAULT_TOKEN_BUDGET,
			)
	const maxActiveItems = isWakeUp
		? 5
		: clampCount(request.maxActiveItems, DEFAULT_MAX_ACTIVE_ITEMS, 6)
	const maxEvidenceItems = clampCount(
		request.maxEvidenceItems,
		DEFAULT_EVIDENCE_CANDIDATES,
		MAX_EVIDENCE_ITEMS,
	)
	const maxRecentEvents = isWakeUp
		? 1
		: clampCount(
				request.maxRecentEvents,
				DEFAULT_MAX_RECENT_EVENTS,
				MAX_RECENT_EVENTS,
			)
	const recentEventScope = recentEventIdentity.scope
	const recentEventScopeRef = recentEventIdentity.scopeRef

	const pathsExecuted = new Set<string>()
	const collector = new SectionFailureCollector({
		log,
		operation: "buildContextBundle",
		query,
	})

	const [activeSlateResult, searchResult, summaryResult, recentEventsResult] =
		await Promise.all([
			collector.settle(
				"active-slate",
				"lane",
				() =>
					hydrateActiveSlate({
						admission: params.admission,
						db,
						prefix,
						agentId,
						scope,
						scopeRef,
						maxItems: maxActiveItems,
					}),
				{ queryless: true },
			),
			query && params.search
				? collector.settle(
						"query-evidence",
						"lane",
						() =>
							params.search?.({
								query,
								scope,
								scopeRef,
								maxResults: Math.max(
									DEFAULT_EVIDENCE_CANDIDATES,
									maxEvidenceItems,
								),
								sessionId,
							}) ?? Promise.resolve({ results: [], pathsExecuted: [] }),
					)
				: Promise.resolve(undefined),
			collector.settle("episode-summary", "lane", () =>
				loadEpisodeSummary({
					db,
					prefix,
					agentId,
					scope,
					scopeRef,
					query,
					timeRange: request.timeRange,
				}),
			),
			collector.settle(
				"recent-events",
				"lane",
				() =>
					readNearest(
						eventsCollection(db, prefix),
						{
							agentId,
							scope: recentEventScope,
							scopeRef: recentEventScopeRef,
							// RET-10: same event lifecycle guard the events search lanes
							// apply — an expired, invalidated, or not-yet-valid
							// event must not re-enter context through hydration.
							...buildEventLifecycleClause(),
						},
						-1,
						maxRecentEvents,
						{
							eventId: 1,
							role: 1,
							body: 1,
							timestamp: 1,
							scope: 1,
							scopeRef: 1,
							batch: 1,
						},
					),
				{ queryless: true },
			),
		])

	const candidates: CandidateSection[] = []

	// Evidence is admitted apart from these; it renders at this position.
	let evidenceAt = 0
	if (activeSlateResult.value) {
		pathsExecuted.add("active-slate")
		candidates.push({
			kind: "active-slate",
			title: "Active Slate",
			summary:
				"Highest-salience durable state assembled from structured memory, procedures, and recent anchors.",
			items: activeSlateResult.value.items.map((item) => ({
				title: item.title,
				summary: item.summary,
				path: item.path,
				source: item.source,
				canonicalId: item.canonicalId,
				timestamp: item.timestamp,
				scope: item.scope,
				scopeRef: item.scopeRef,
				sourceEventIds: item.sourceEventIds,
				metadata: {
					kind: item.kind,
					...(item.state ? { state: item.state } : {}),
					...(item.salience ? { salience: item.salience } : {}),
					...(item.kind === "recent-anchor" && item.provenance?.role
						? { role: item.provenance.role }
						: {}),
				},
			})),
			partial: activeSlateResult.value.metadata.partial,
		})
		collector.adopt(
			nestSectionFailures(
				"active-slate",
				activeSlateResult.value.metadata.failures,
			),
		)
	}

	evidenceAt = candidates.length
	if (searchResult?.value) {
		const evidence = searchResult.value
		for (const path of evidence.pathsExecuted) {
			pathsExecuted.add(path)
		}
		const evidenceFailures = sectionFailuresFromLaneOutcomes({
			section: "query-evidence",
			laneOutcomes: evidence.laneOutcomes,
			outcomeStatus: evidence.outcomeStatus,
			throttled: evidence.throttled,
		})
		if (evidence.throttled || evidence.outcomeStatus === "failed") {
			for (const row of evidenceFailures) collector.failRow(row)
		} else {
			collector.adopt(evidenceFailures)
		}
		collector.adopt(
			nestSectionFailures("query-evidence", evidence.failures ?? []),
		)
	}

	if (summaryResult.value) {
		pathsExecuted.add("episode-summary")
		const section = buildSummarySection(summaryResult.value)
		if (section) {
			candidates.push(section)
		}
	}

	if (recentEventsResult.value) {
		pathsExecuted.add("recent-events")
		const section = buildRecentEventsSection(
			sessionId,
			recentEventsResult.value,
		)
		if (section) {
			candidates.push(section)
		}
	}

	if (request.includeDiscoveryProjection && !isWakeUp) {
		const inferredKind: MemoryDiscoveryProjectionKind = request.discoveryKind
			? request.discoveryKind
			: query
				? "topic-brief"
				: "what-changed"
		const projectionResult = await collector.settle(
			"discovery-projection",
			"lane",
			() =>
				buildDiscoveryProjection({
					admission: params.admission,
					db,
					prefix,
					agentId,
					kind: inferredKind,
					query,
					scope,
					scopeRef,
					maxItems: clampCount(
						request.maxEvidenceItems,
						DEFAULT_MAX_PROJECTION_ITEMS,
						MAX_PROJECTION_ITEMS,
					),
					timeRange: request.timeRange,
				}),
		)
		if (projectionResult.value) {
			pathsExecuted.add("discovery-projection")
			collector.adopt(
				nestSectionFailures(
					"discovery-projection",
					projectionResult.value.metadata.failures,
				),
			)
			const section = buildDiscoverySection(projectionResult.value)
			if (section) {
				candidates.push(section)
			}
		}
	}

	if (request.includeProfile || isWakeUp) {
		const profileResult = await collector.settle(
			"profile",
			"lane",
			() =>
				synthesizeProfile({
					admission: params.admission,
					db,
					prefix,
					agentId,
					scope,
					scopeRef,
					maxPerType: isWakeUp ? 3 : 4,
					maxEntities: isWakeUp ? 0 : 2,
					maxEpisodes: isWakeUp ? 0 : 2,
				}),
			{ queryless: true },
		)
		if (profileResult.value) {
			pathsExecuted.add("profile")
			const section = buildProfileSection(profileResult.value)
			if (section) {
				candidates.push(section)
			}
		}
	}

	collector.throwIfAllFailed()

	// The other sections first claim at most their share, evidence takes all it
	// can of the rest, and they then fill whatever evidence left.
	const evidenceResults = searchResult?.value?.results ?? []
	const reserved =
		evidenceResults.length > 0
			? admitSections(
					candidates,
					[],
					Math.floor(tokenBudget * SUPPORT_BUDGET_SHARE),
					new Set(),
				).parts
			: []
	const evidence = admitEvidence({
		results: evidenceResults,
		partners: searchResult?.value?.partners,
		turnOrder: searchResult?.value?.turnOrder,
		maxHits: maxEvidenceItems,
		committed: reserved,
		tokenBudget,
	})
	const support = admitSections(
		candidates,
		evidence.parts,
		tokenBudget,
		query ? evidence.shownTurns : undefined,
	)

	const sections: MemoryContextBundleSection[] = []
	for (const [index, candidate] of [...candidates, undefined].entries()) {
		if (index === evidenceAt) sections.push(...evidence.sections.values())
		const section = candidate && support.sections.get(candidate)
		if (section) sections.push(section)
	}
	const truncated = evidence.truncated || support.truncated
	const rendered = sections
		.map((section) => renderSectionText(section))
		.join("\n\n")
	// Report the joined render (separators included), not a per-section sum.
	const estimatedTokensUsed = estimateTokens(rendered)

	emitReadTelemetry(
		db,
		prefix,
		{
			meta: { agentId, operation: "context-bundle" },
			durationMs: Date.now() - startedAt,
			ok: sections.length > 0,
			pathUsed: Array.from(pathsExecuted).join(","),
			itemCount: sections.reduce(
				(total, section) => total + section.items.length,
				0,
			),
			resultCount: sections.length,
		},
		params.admission,
	)

	return {
		agentId,
		...(query ? { query } : {}),
		scope,
		scopeRef,
		...(sessionId ? { sessionId } : {}),
		rendered,
		sections,
		metadata: {
			tokenBudget,
			estimatedTokensUsed,
			partial: collector.failures.length > 0,
			failures: collector.failures,
			truncated,
			pathsExecuted: Array.from(pathsExecuted),
			...(searchResult?.value?.trustSummary
				? { trustSummary: searchResult.value.trustSummary }
				: {}),
			...(searchResult?.value?.laneOutcomes?.length
				? { laneOutcomes: searchResult.value.laneOutcomes }
				: {}),
			...(searchResult?.value?.outcomeStatus
				? { outcomeStatus: searchResult.value.outcomeStatus }
				: {}),
			...(searchResult?.value?.throttled
				? { throttled: searchResult.value.throttled }
				: {}),
			sectionsIncluded: sections.map((section) => section.kind),
		},
		builtAt: new Date(),
	}
}
