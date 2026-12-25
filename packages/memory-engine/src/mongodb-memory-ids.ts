import type { MemoryScope } from "@memongo/lib"
import { resolveScopeRef } from "./mongodb-scope.js"

export const MAX_MEMORY_IDS = 100

export type Partition = {
	agentId: string
	scope: MemoryScope
	scopeRef: string
}

export type MemoryId =
	| { kind: "message"; id: string; eventId: string }
	| { kind: "fact"; id: string; type: string; key: string }
	| { kind: "procedure"; id: string; procedureId: string }
	| { kind: "quarantine"; id: string; quarantineId: string }
	| { kind: "episode"; id: string; episodeId: string }

export class UnsupportedMemoryIdError extends Error {
	constructor(id: string) {
		super(
			`cannot act on "${id}": only messages, facts, procedures, quarantined entries and episodes. A memory file or knowledge document is restored by its source, and graph rows go with their messages.`,
		)
		this.name = "UnsupportedMemoryIdError"
	}
}

export const messageId = (eventId: string) => `events/${eventId}`
export const factId = (type: string, key: string) => `structured:${type}:${key}`
export const procedureId = (id: string) => `procedure:${id}`
export const quarantineEntryId = (id: string) => `quarantine:${id}`
export const episodeEntryId = (id: string) => `episode:${id}`

export function resolvePartition(params: {
	agentId: string
	scope: MemoryScope
	scopeRef?: string
}): Partition {
	return {
		agentId: params.agentId,
		scope: params.scope,
		scopeRef: resolveScopeRef(params),
	}
}

/**
 * A search result path or locator, as an id of the caller's partition. Null
 * when the path names another partition. A fact key may itself hold "?" or
 * ":", so only a trailing `?scope=` suffix is read as the partition.
 */
function parseMemoryId(raw: string, partition: Partition): MemoryId | null {
	const suffix = /\?scope=[^?]*$/.exec(raw)
	const path = suffix ? raw.slice(0, suffix.index) : raw
	if (suffix) {
		const query = new URLSearchParams(suffix[0].slice(1))
		if (
			(query.get("scope") ?? partition.scope) !== partition.scope ||
			(query.get("scopeRef") ?? partition.scopeRef) !== partition.scopeRef
		)
			return null
	}
	const match =
		/^(events\/|event:|structured:|procedure:|quarantine:|episode:)([\s\S]+)$/.exec(
			path,
		)
	if (!match) throw new UnsupportedMemoryIdError(raw)
	const [, prefix, rest] = match
	switch (prefix) {
		case "structured:": {
			const [type, ...key] = rest.split(":")
			if (!type || key.length === 0) throw new UnsupportedMemoryIdError(raw)
			return {
				kind: "fact",
				id: factId(type, key.join(":")),
				type,
				key: key.join(":"),
			}
		}
		case "procedure:":
			return { kind: "procedure", id: procedureId(rest), procedureId: rest }
		case "quarantine:":
			return {
				kind: "quarantine",
				id: quarantineEntryId(rest),
				quarantineId: rest,
			}
		case "episode:":
			return { kind: "episode", id: episodeEntryId(rest), episodeId: rest }
		default:
			return { kind: "message", id: messageId(rest), eventId: rest }
	}
}

export function parseMemoryIds(
	ids: string[],
	partition: Partition,
): { parsed: MemoryId[]; foreign: string[] } {
	const unique = [...new Set(ids)]
	if (unique.length === 0 || unique.length > MAX_MEMORY_IDS) {
		throw new Error(`ids must hold between 1 and ${MAX_MEMORY_IDS} entries`)
	}
	const parsed = new Map<string, MemoryId>()
	const foreign: string[] = []
	for (const raw of unique) {
		const id = parseMemoryId(raw, partition)
		if (id) parsed.set(id.id, id)
		else foreign.push(raw)
	}
	return { parsed: [...parsed.values()], foreign }
}
