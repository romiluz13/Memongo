# @memongo/client

TypeScript HTTP client for the Memongo API. Use this package when you want to call the supported public API from an app, job, or integration.

## Install

```bash
npm install @memongo/client
```

## When to use this package

- You are talking to `apps/api`.
- You want retrying HTTP requests and a typed client surface.
- You do not need direct engine access.

## Example

```ts
import { MemongoClient } from "@memongo/client"

const client = new MemongoClient({
	baseUrl: "http://127.0.0.1:3847",
	userId: "dana",
})

await client.add({
	content: "The user prefers concise release notes.",
	sessionId: "monday",
})

const results = await client.search({
	query: "What does the user prefer?",
})
```

A search, recall or context bundle uses at most 2,000 characters of `query`. From a longer one it keeps the first 500 and the last 1,499 characters, so a question after a pasted text still counts, and the middle does not. Document search (`searchKB`) has no such limit.

A new memory is searchable a few seconds after the write. Without a `userId` or `scope`, a `sessionId` keeps the memory inside that one session, and only a call that names the same session finds it.

## One memory per user

Pass `userId` on a call, and it means scope `user`, ref `user:<userId>`. A `sessionId` stays a label. The client sends the resolved `scope` and `scopeRef`, so this also holds against an older server.

```ts
await client.add({ content: "Allergic to peanuts.", userId: "dana" })

const dana = new MemongoClient({ baseUrl, apiKey, userId: "dana" })
await dana.search({ query: "allergies" })
```

A client built with `userId` (or `client.withUser(id)`) is pinned. It refuses, before sending, a call naming another user, any `agentId`, a shared scope or another ref, calls no scope can limit (self edit, erasure, sync, jobs, traces, access analytics, quarantine promotion and rejection), and conversation import, which reads a shared workspace file. Status, stats and probes still work. `readFile` needs a tenant locator ending `?scope=user&scopeRef=user:<userId>`. A lifecycle handle must carry the user's scope and ref. Refusals throw `UserIdentityError`, also with `silent`.

A blank, `null` or inexact numeric id is refused, and so is a `userId` key set to `undefined` in the constructor. With an explicit shared scope on an unpinned client, `userId` is only a label. `containerTag` is read as `scopeRef`, so use `sessionId` for a session label beside `userId`.

A lifecycle call with a `userId`, pinned or not, sends it, and the server refuses a handle from another agent than its default one. An application with its own `agentId` leaves `userId` out of those calls on an unpinned client. A 3.x server does not check this. A 3.x client drops `userId` before sending, so no server can refuse it: upgrade the client.

This addresses memory; it authenticates nobody. Give a user's own process an API key limited to `user:<userId>`.

**Upgrading:** rows written while `userId` was ignored are in the agent's shared memory or in `session:<id>`. A call with `userId`, and a pinned client, no longer see them. The agent's documents stay readable with the admin key. A scoped key reads them only if it allows `agent:<agentId>` (the ref in `scopeRefs`, and `agent` in `scopes` when it lists scopes). A call that names no `agentId`, such as a pinned client's, means the server's default agent; a key with `agentIds` refuses such a call. Read the other rows without `userId`, using the scope and ref they were written under.

## Forget and retract

```ts
await memongo.retract({ ids }) // no longer true, history stays

const preview = await memongo.forget({ ids }) // deletes nothing
if (preview.kind === "preview" && preview.items.length > 0) {
	// show preview.items and preview.related to the user first
	await memongo.forget({ ids, token: preview.token }) // deletes for good
}
```

`ids` are the ids search results and context lines show (messages, facts, procedures; forget also takes quarantined entries and episodes). A write returns the bare event id: put `events/` in front of it. Documents, `conversation:` locators, graph ids and memory files are refused. Name the `scope` and `scopeRef` the memory is in, or the ids come back in `missing`; a pinned client does this itself. A stale token throws with status 409 and the error's `ids` to preview again. A fact can come back while its message stays. Documents and memory files are not checked; remove the text at its source. Backups and files on disk are not touched.

To end one fact or procedure you hold a handle for, `deleteLifecycleItem` also works; `retract` does it by search id and `forget` erases.

## See and correct facts

```ts
const { items } = await memongo.listUnconfirmedFacts({ userId: "dana" })
const [fact] = items // read in one message only; nothing recalls it as a fact

await memongo.writeStructured({ entry: fact }) // confirm
const value = "Dana lives in Bern"
await memongo.writeStructured({ entry: { ...fact, value } }) // or correct
await memongo.writeStructured({ entry: { ...fact, state: "invalidated" } }) // or reject
```

`listFacts` lists the stored facts, each with the handle that `updateLifecycleItem` and `deleteLifecycleItem` take. A pinned client refuses the entry's `agentId`, so leave it out: `const { agentId, ...entry } = fact`. A stored fact does not prove that a person approved it: any caller that can write facts can confirm one. `listUnconfirmedFacts` reads the newest 1,000 messages that hold such a fact. Answered entries leave the list, so after you answer a page, ask again from `offset` 0.

## Memory intelligence methods

- `client.traceChain()` -- reasoning chain traversal (`POST /v1/chain-trace`)
- `client.scanNovelty()` -- surprisal novelty detection (`POST /v1/novelty-scan`)
- `client.consolidate()` -- trigger consolidation agent (`POST /v1/consolidate`)

## Retries and idempotency

A `customId` is unique for one agent, not for one user. If two users of the same
agent send `customId: "msg-1"`, the second message is refused: `422
IDEMPOTENCY_CONFLICT`, or a failed receipt inside a batch. Put the user in it, for
example `dana:msg-1`.

An explicit `customId` must be a nonblank string. `add` and `writeEvent`
also require a valid HTTP header value: Latin-1 characters are allowed;
NUL, CR, LF, and characters above U+00FF are rejected. Batch IDs in
`writeEvents` are sent in JSON and can contain Unicode. Invalid IDs reject
the call before any request is sent; one invalid batch ID rejects the whole
batch. Omitted or null IDs still receive generated UUIDs. Untyped callers
that supplied numeric IDs must now supply strings.

A write that fails with `commitState: "unknown"` may or may not be stored.
Retry it with an idempotency key: pass `customId` and send the same one again,
so the message is stored once.

Eligible requests are retried up to `maxRetries` (default 2) on `429` and `503`,
honoring the server's `Retry-After` header when present. Retrying is only
safe for requests that are idempotent by construction, so the client only
retries:

- `GET`/`HEAD` requests,
- `getLifecycleItem`, `getLifecycleHistory`, `profile`, `hydrateActiveSlate`
  and `recallConversation`, whose `POST` endpoints retrieve existing memory, and
- `POST` requests carrying an `Idempotency-Key` header — `add`,
  `writeEvent` (one key per logical write, reused across that call's
  retries), and `writeEvents` (every batch item carries its own
  idempotency key, and the server turns per-item replays into receipt
  entries).

The three direct conversation write endpoints return `429 WRITE_QUEUE_FULL`
when the per-agent queue rejects admission. The rejected call writes nothing;
a rejected batch returns no receipts, including per-item validation receipts.
The server supplies no `Retry-After` estimate for queue saturation. The SDK
uses its existing bounded backoff for retry-safe writes: `add` and `writeEvent`
with their idempotency keys, and `writeEvents` with per-item keys. Raw unkeyed
write requests need a caller-controlled retry decision. Conversation imports
can commit earlier batches before failing and retain their existing error
response; this queue classification does not change import retry behavior.

Lifecycle updates, lifecycle deletion and memory feedback return `409` with code `MEMORY_LIFECYCLE_CONFLICT` when the handle is stale or invalidated. Fetch the current item and decide whether the change still applies before submitting a new mutation; an invalidated item cannot be updated. The client does not automatically retry `409`.

`updateLifecycleItem` and `applyMemoryFeedback` return `MemongoLifecycleMutationResult`.
A held `202` response has `quarantined: true`, `matchedPatterns` and an optional
`quarantineId`; it has no memory handle or data and does not mean the write was
applied. A normal response is the lifecycle item. TypeScript callers that
previously accessed item fields unconditionally must now check the disposition:

```ts
const result = await client.updateLifecycleItem({ handle, patch })
if (result.quarantined === true) {
	console.log(result.quarantineId, result.matchedPatterns)
} else {
	console.log(result.handle, result.data)
}
```

`writeStructured` and `writeProcedure` answer a held write the same way, with the row
to review in `id`: check `quarantined` before you use `id` as a memory.

The HTTP response and JavaScript behavior are unchanged. The exported
`MemongoQuarantineDisposition` retains its optional fields; use the result union
when consuming these methods.

Every other `POST` fails fast on `429`/`503` instead of retrying. That
includes mutations where a replay could double-write memory
(`writeStructured`, `writeProcedure`, `selfEdit`, `consolidate`,
`importConversations`, `extract`, lifecycle updates, admin actions) and
query-shaped `POST`s such as `search` and `buildContextBundle`. Apart from
the read methods above, the client treats unkeyed `POST`s
conservatively. If you need retries for those calls, retry at the
application layer after verifying the operation is safe to repeat.

Each retry can repeat coordination-gate writes, telemetry and retrieval work.
`timeoutMs` (default 30 seconds) limits each attempt, and every retry starts it
again. To limit the whole call, set `totalTimeoutMs` (whole milliseconds): it covers every attempt,
the response body and the waits between retries, and is off by default.

```ts
const client = new MemongoClient({ timeoutMs: 3_000, totalTimeoutMs: 5_000 })
```

A retry whose wait would not fit in the time left is not made, and the call
rejects at once with the server's last answer (`429` or `503`). An attempt that
is still running at the limit rejects with a `TimeoutError`; a write stopped that
way may still have been stored, so retry it with the same `customId`.

`state` returns an error when all three state reads reject. It returns `503`
only when every rejection matches the supported dependency-unavailable
classifier; other total failures return `500`. As a `GET`, `state` retries
`503` within the configured retry budget. Fulfilled partial state still returns
`200` with `partial: true`. Helpers can fulfill empty results after handling
their own failures, so a dependency outage does not always produce `503`.

The client also sends `x-memongo-client-version` on every request; the
server logs a version-skew warning (once per client/server version pair)
when it does not match its own release version. The header is telemetry
only — requests are never rejected for skew.

If you need server-side helpers or direct engine access, use [`@memongo/memory-bridge`](../memory-bridge/README.md) or [`@memongo/memory-engine`](../memory-engine/README.md).

Quarantine `promoteQuarantined` and `rejectQuarantined` return `404` (`NOT_FOUND`)
when the row is missing for the selected agent, or `409`
(`QUARANTINE_REVIEW_CONFLICT`) when it was already reviewed, has an active
promotion lease, lost a concurrent claim, or holds a procedure or document whose stored
version changed since. Refresh the quarantine state before
deciding again. Approving a document also returns `409` when another agent owns the stored
document in that scope: reject the entry. The client does not automatically retry either
status.

`listQuarantined` cuts a long document and sets `truncated`; pass its `quarantineId` to
get all of it.

The quarantine-list endpoint returns `400` for an unsupported status, including
an empty `?status=`. Omit `status` to list all stages. The client does not retry
`400`; its query builder omits empty strings and undefined values.

Structured writes, lifecycle updates/deletes and structured feedback return `409 STRUCTURED_MEMORY_REVISION_CONFLICT` when the engine's specific revision-conflict error propagates. This differs from `409 MEMORY_LIFECYCLE_CONFLICT` for a stale or invalidated handle. Fetch current state and decide whether to resubmit; the SDK does not automatically retry 409, and no `Retry-After` is supplied. Generic transaction errors, uncertain commit outcomes and timeout wrappers retain their existing error handling. Public admitted writes use the driver's fenced transaction retries, so this response does not imply exactly three attempts or that the full request is safe to repeat.
