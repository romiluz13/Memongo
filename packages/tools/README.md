# @memongo/tools

AI SDK tool helpers for Memongo. Use this package when you want to expose supported Memongo operations as Vercel AI SDK tools.

## Install

```bash
npm install @memongo/tools
```

## When to use this package

- You are wiring Memongo into an AI SDK agent.
- You want ready-made tool definitions for search, KB search, read, add, write-event, profile, status, chain-trace, novelty-scan, and consolidate.

## Example

```ts
import { MemongoClient } from "@memongo/client"
import { createMemongoTools } from "@memongo/tools"

const client = new MemongoClient({ baseUrl: "http://127.0.0.1:3847" })
const tools = createMemongoTools(client)
```

Tools that return stored text carry a top-level untrusted-memory provenance
notice, preserving the underlying response fields and nested provenance. History
is a list, so `memongo_lifecycle_history` returns `{ provenance, items }`. The
notice is advisory model context; it does not replace authorization or guarantee
protection against prompt injection.

## Tools for one user

```ts
const tools = createMemongoTools(client, { userId: "dana" })
```

The model is offered no `agentId`, `scope` or `scopeRef`, and a call that names one, another user, another user's handle or a handle of another agent is refused. Conversation import is refused too, because it reads a shared workspace file. A 3.x server does not check a handle's agent. A missing or blank `userId` throws. A client that is already pinned gives the same tools. Tools that no scope can limit (self edit, jobs, traces, access analytics) answer with a refusal. These tools change only the memory of `user:<userId>`. They read that memory, plus the agent's documents if the API key allows them: the admin key does, and a scoped key needs `agent:<agentId>` of the API server's default agent in `scopeRefs`, `agent` in `scopes` when it lists scopes, and no `agentIds`. They read no other memory outside `user:<userId>`, even rows written before the pin.

Without a pin the model chooses the owner arguments, and a `userId` argument is refused. Other arguments it invents are dropped.

## Forget and retract

`memongo_retract` marks memories as no longer true and keeps their history. `memongo_forget` deletes them for good and exists only when you ask for it:

```ts
const tools = createMemongoTools(client, { userId: "dana", allowForget: true })
```

The first `memongo_forget` call returns a preview and deletes nothing; the second sends its token. One model can make both calls, so the preview does not protect you from the model: turn it on only where a model may delete. Pinned tools reach only that user's memory. A write returns the bare event id: put `events/` in front of it. Documents, `conversation:` locators, graph ids and memory files are refused. A fact can come back while its message stays. Documents and memory files are not checked; remove the text at its source. Backups and files on disk are not touched.

The middleware gives every turn a new write key, so a sentence you forgot is stored again when the user says it again. A call with a `requestId` keeps the same key. If you repeat such a call after forgetting its message, the write gets 422 `IDEMPOTENCY_CONFLICT` for 90 days and the message is not stored.

## Middleware behavior

`withMemongo` (Vercel AI SDK) and `createOpenAIMiddleware` (OpenAI SDK) fetch context from the API for each model call. They do not reuse earlier rendered responses, so each call reaches the server's current authorization and retrieval checks. Turn capture sends conversation events with idempotency keys. The `_clearCache` export from `@memongo/tools/vercel` remains a callable no-op for compatibility.

Set `tokenBudget` to size the injected context. Unset, the server default applies: 4,000 tokens for a request with a user query (16,000 at most). A wake-up context is always 250.

Middleware options accept `scope` and `scopeRef`. Vercel calls can override them through `providerOptions.memongo`; OpenAI uses constructor options. Explicit refs are trimmed. A request supplying `scope` must also supply its ref, or use `scope: "user"` with a nonblank `userId`, which derives `user:<trimmed id>`. A request without `scope` can inherit the constructor ref, except that a request supplying `userId` under user scope derives its own user ref. An explicit ref must agree with `userId`, as below. A blank user override cannot inherit the constructor user ref. Context reads and turn writes send the same coordinates. With both `agentId` and `userId`, and no `scope` or `scopeRef`, the middleware uses the user's own scope across all of their sessions; `sessionId` is a label. Set `scope: "agent"` or `scope: "session"` to share on purpose. A request with a blank or unusable `userId` gets no memory, and the error goes to `onError`, or without it warns once per reason. A constructor `scopeRef` that names one user (`user:<id>`) is not used for a request with another `userId`. Without an `agentId`, the user id is also the agent id and the middleware warns once: the user id `main` is refused there, and do not use the name of another agent as a user id. `userId` alone preserves the existing scope default. Beside a `userId`, user scope takes only `user:<userId>`, and `user:<someone else>` is refused under any scope; refs under workspace, tenant, agent, global and session scope are the application's choice. A `null` `userId` is refused, not treated as absent. So is a `userId` key set to `undefined`, in the options or in `providerOptions.memongo`: nothing is read or saved. The usual cause is `userId: session.user?.id` for a visitor who is not logged in. Either leave the key out, `...(session.user ? { userId: session.user.id } : {})`, which means no user (the call then uses whatever memory the other options name, shared by every visitor), or give each visitor an id of their own. These rows are not the ones `@memongo/client`, the tools or MCP reach for the same `userId` (`user:<id>` under one agent); set `agentId` for that.

These are trusted-host coordinates, not end-user authentication. An unrestricted API key accepts caller-chosen refs; hosts must assign distinct coordinates to their users and enforce authorization. Scoped API-key checks remain server-side. Missing user identity with explicit user scope and no ref remains an API error, reported through the existing middleware failure hook.

With a `requestId`, the turn key includes the resolved refs. Adding a ref to an existing deployment changes that key, so a retry that spans the change can store a turn twice. The `user:<id>` derivation mirrors the engine and must evolve with its canonical identity format.

Every turn is stored. The same message sent twice is two turns. If your app repeats a whole call itself, for example to retry after an error, pass the same `requestId`, or the turn is stored twice. Vercel accepts `providerOptions.memongo.requestId`; both middlewares accept a constructor `requestId`. A nonblank per-call ID wins, then a nonblank constructor ID. Whitespace-only values fall through, and nonblank IDs keep their exact bytes. Use one ID only for one turn and its retries, with the same content. The ID is hashed with the resolved memory coordinates and is not used for context retrieval. Stable keys need WebCrypto; without it a retry is stored again.

In a tool loop, the model is called once per step, and each prompt repeats the user message. The middleware stores it only when no assistant or tool message comes after it, so it is stored once. This also means a prompt that ends with your own assistant message, such as a prefill, does not store the user message.

Do not leave one fixed constructor ID on a middleware reused for distinct turns: later turns reuse the first turn's keys and are not stored. OpenAI currently has only the constructor channel, so use an instance for one turn and its retries. One ID covers a whole tool loop. If more than one step of the loop returns text, only the first text is stored under that ID, and the later ones are reported through `onError`. Only assistant text is captured; reasoning and tool-only output are omitted, and OpenAI streams capture the user message only.

## Memory intelligence tools

- `memongo_chain_trace` -- reasoning chain traversal (provenance via `$lookup`)
- `memongo_novelty_scan` -- surprisal novelty detection (Atlas Vector Search centroid)
- `memongo_consolidate` -- trigger offline consolidation (Dreamer pipeline)

If you need a different agent wrapper or a custom tool set, build on top of [`@memongo/client`](../client/README.md).

The OpenAI Chat Completions middleware uses only nonempty `type: "text"`
parts of the latest user content array, joined with newlines, for memory queries
and user-turn capture. It forwards the original messages, including images,
audio and file parts, to the provider. An empty or image-only latest array supplies
no user query or user capture; plain empty strings and null retain the legacy
fallback to an earlier user message. Assistant text may still be captured on a
nonstreaming call. Responses API `input_text` parts are outside this wrapper's
contract. The Vercel wrapper joins the text parts of the latest user message the
same way. If that message has no text, it takes the query from an earlier user
message, and does not store that message again once it was answered.
