# Changelog

All notable changes to Memongo will be documented in this file.

## 4.7.0 — 2026-12-31

Nothing to do for stored data. One new index is built at startup. If your app repeats model calls by itself, read
[4.7 changes](BEHAVIOR-CHANGES.md#47-changes) first.

- Fixed: without a `requestId`, the chat middlewares did not store a message that repeated an
  earlier one, such as a second "yes", or that ended with the same 200 characters. The Vercel
  middleware now also reads every text part of a message.
- `POST /v1/lifecycle/list` shows the facts stored for a user, and those the model read only
  once, which were dropped before. You can confirm, correct or reject them. Also `listFacts` and
  `listUnconfirmedFacts` in the client and `memongo_lifecycle_list` in MCP.
- A fact you corrected or rejected is no longer brought back by a later message with the old
  statement, or by consolidation, unless the user says "Remember that ...".
- `POST /v1/admin/erase-user` deletes everything an agent holds for one user, and says what it
  cannot reach. Also `eraseUser` in the client and `memongo_erase_user` in MCP.
- A forget preview lists later replies that may repeat the forgotten text, for you to choose.
- Fixed: importing a very large document failed, mostly after two minutes, when the MongoDB
  cache was too small for one transaction. It could happen when a document was replaced, and
  also when one was imported for the first time, repaired, or approved after review. Such a
  document is now stored in steps (#71).
- The review console can list entries with the status `promoting`.

## 4.6.0 — 2026-12-29

Nothing to do for stored data, and no index changes. Search results can change; see
[4.6 changes](BEHAVIOR-CHANGES.md#46-changes).

Searches that run at once wait less. With ten at a time, 95% finished within 0.94 seconds, and
1.55 seconds before the last three changes below. That is one undisturbed run on one 12-core
machine, not a promise: on the same machine under other load, some runs took more than 1 second.

- Changed: a search moves near-copies of a long message behind the other messages, so
  messages that say something else take their places. It applies to messages with 100 or more
  distinct words that share at least 70% of their words with one that stays above them. A
  second version of a long text can therefore drop out of a short list. Results of other
  kinds keep their places, the first recent message a search asks for stays, and a detailed
  search that filters by time, exact evidence or conversation is unchanged. To turn the
  rule off, set `MEMONGO_SCORING_ABLATION=near-copies`.
- Changed: the MongoDB connection pool holds up to 50 connections per server, not 10, so
  searches that run at once no longer wait for a connection. With `MEMONGO_SHARED_CLIENT=0`
  it stays 10, and a value you set in `MEMONGO_MONGODB_MAX_POOL_SIZE` or `maxPoolSize` still
  wins. If several Memongo processes share a small Atlas cluster, check the
  [connection budget](docs/platform/self-host.md#configuration).
- Changed: an agent writes the records about its searches one at a time after the answer, so
  they seldom make each other retry, and closing it waits up to 5 seconds for the rest. For the
  limits and exceptions, see [4.6 changes](BEHAVIOR-CHANGES.md#46-changes).
- Changed: a search no longer searches facts, procedures or documents, or embeds the query
  for them, when the agent has none stored. Results do not change; the outcome rows and
  the embedding count do. See
  [4.6 changes](BEHAVIOR-CHANGES.md#46-changes).

## 4.5.3 — 2026-12-27

Nothing to do for stored data, and no index changes. If you read the lists of recall traces,
access trends or jobs through MCP or the AI SDK tools in code, their shape changed; see
[4.5.3 changes](BEHAVIOR-CHANGES.md#453-changes).

- Fixed: `POST /v1/import/conversations` accepted an unknown `scope` such as `users` and
  imported as if none was sent. It answers `400`, also for scope `user` without a
  `scopeRef` or `userId`, and scope `tenant` without a `scopeRef`. Scope `session` still needs none: each conversation has its own session.
- Fixed: the MCP and AI SDK tools for lifecycle update and delete, procedure outcome, memory
  feedback and consolidate returned stored text without the label that marks it as
  untrusted. They carry `provenance` first; the other fields do not change.
- Fixed: the tools for recall traces, access trends, jobs and status had no such label
  either. A trace can hold the search text and the key of a stored fact, access trends list
  those keys, the error of a failed job can quote the model's answer, and status can name
  entities matched by the last search. The three list tools now answer
  `{ provenance, items }` instead of a bare list.

## 4.5.2 — 2026-12-27

Two of these fixes gave a wrong result without an error: a long question that was cut,
and a misspelled scope that was accepted. Nothing to do for stored data, and no index
changes. If you read held writes or history through MCP or the AI SDK tools in code,
their shape changed; see [4.5.2 changes](BEHAVIOR-CHANGES.md#452-changes).

- Fixed: a search, recall or context query longer than 2,000 characters lost its end,
  where the question usually is. It now keeps the first 500 and the last 1,499
  characters. Shorter queries do not change.
- Fixed: `POST /v1/write-structured`, `/v1/write-procedure`, `/v1/extract`,
  `/v1/novelty-scan` and `/v1/consolidate` accepted an unknown `scope` such as `users`.
  The three others then ran over all scopes of the agent, unless a `scopeRef` was sent.
  The two writes stored under the agent scope when the scope stood beside `entry`, and
  failed when it stood inside. All answer `400` as `/v1/add` does, also for scope `user`
  without a `scopeRef`.
- Fixed: on the same routes, scope `session` with a `sessionId` and no `scopeRef` covered
  every session of the agent, or failed with `500`. It now means that one session.
- Fixed: the MCP and AI SDK tools for a chain trace, history and novelty, and the MCP tools
  for held writes and relevance explain, returned stored text without the label that marks
  it as untrusted. They carry `provenance` first, as search does (#82).
- Fixed: `POST /v1/admin/relevance/explain` left out the agent's documents that a search
  in a session shows to the same caller (#39).
- Added: `totalTimeoutMs` in `@memongo/client` limits one whole call with its retries
  and waits (#132). Off by default; `timeoutMs` still limits each attempt.
- Removed: new documents no longer carry `embeddingStatus`. It said `pending` forever and
  nothing read it (#26). Stored documents keep theirs; `/v1/stats` does not change.
- Docs: Automated Embedding is generally available on Atlas since August 2026, and still
  Preview on self-managed MongoDB and Atlas Local. Without a key every `/v1` route answers
  `401`; two pages said the API was open. New: signing in to Atlas with an AWS role and no
  password (#126), and that a `customId` is unique for one agent, not for one user.

## 4.5.1 — 2026-12-27

Two fixes, and nothing to do when you upgrade. Stored data, indexes and the API's
routes do not change.

- Fixed: `POST /v1/admin/quarantine/promote` answered `500` for a held document when
  another agent owns the stored one, by path or by text, in the same scope. It is
  refused with `409` and the reason, a forced import included.
- Fixed: some very long texts could stall the server, or Pi with the extension, for
  seconds or minutes: a run of spaces in a session transcript or after a credential name
  in a log text, many URLs without a space between them in a log text, a run of dots in
  a host name, and a very long word, dotted name or repeated "timeseries" in a database
  error. What is matched or masked did not change.

## 4.5.0 — 2026-12-27

Text that looks like a prompt injection no longer reaches memory through
procedures, documents or the side fields of a fact. Data that is already stored is not
migrated, and indexes do not change.

- Changed: a procedure or knowledge-base document that matches the injection
  patterns waits for a reviewer, as a fact already did. `POST /v1/write-procedure`
  answers `202` with `quarantined: true`, and the stored version stays as it was.
- Changed: a conversation message that matches is stored and recalled as before,
  with a flag. Nothing is derived from it.
- Fixed: a fact is screened in its tags, provenance, artifact and source agent too,
  not only in its key, value and context.
- Fixed: a held entry whose text changes gets a new `quarantineId`, and the review
  shows all of its text, so nobody approves text they did not read.
- Fixed: a text with a very long run of spaces after `[` or `<|` could stop the server
  for minutes while it was screened.
- Fixed: forgetting a message, fact or procedure also deletes the held entries made
  from it.
- Added: `GET /v1/admin/quarantine` takes `quarantineId`, and returns that entry with
  its text in full. Entries carry `kind`: `procedure`, `kb-document`, or none for a
  fact.
- The patterns did not change, and stay a fixed list that a paraphrase or another
  language passes. See [`BEHAVIOR-CHANGES.md`](BEHAVIOR-CHANGES.md#45-changes)
  for what this covers and what to check.

## 4.4.0 — 2026-12-27

Fixes for both quickstarts, the conversation import and the SDK's search result
types. Stored data does not change.

- Fixed: the Docker quickstart reported the API healthy while `/ready` answered
  503\. `up --wait` now returns only when the API is ready. Download
  `docker/quickstart.yml` again to get this.
- Fixed: the quickstart from source stopped at startup when no Voyage key was set.
  The guide now asks for your Atlas Model key before it starts the database, and CI
  runs its steps up to `/ready` on every pull request.
- Fixed: `POST /v1/import/conversations` answered 500, with no reasons, when no
  conversation in the dataset was valid, or the file was blank. It now answers
  `422 CONVERSATION_IMPORT_REJECTED`, and the message counts why each record was
  rejected.
- Fixed: the SDK types `role` and `derivation` on search results.
- Deprecated: `memory.mongodb.graph.entityExtraction.model` and `.timeoutMs` do
  nothing, and never did. Memongo still starts with them and logs one warning that
  they do nothing and will be refused in the next major version. Delete both.
- Docs: the [database roles](docs/platform/database-roles.md) Memongo needs, which
  the boot error now names. What `/ready` checks, and when the privilege check
  runs, are described as they behave.
- Tests: attack cases for owner separation, write quarantine and the untrusted
  label, against a real MongoDB; and a check that `search()` and
  `relevanceExplain()` search the same way.

## 4.3.0 — 2026-12-27

Memongo now notices when MongoDB's search index has silently lost documents, and gets
them back. No API call, stored field or index definition changes.

- Added: Memongo finds stored messages, facts, procedures and knowledge-base chunks
  that are missing from a `READY` search index, and gets them indexed again. MongoDB
  reports no error for such a gap, so search silently misses those documents. The
  check runs every 6 hours per open agent; `MEMONGO_SEARCH_INDEX_REPAIR_MS` changes
  that, and `0` turns it off. `GET /v1/status/detailed` shows the last run in
  `searchIndexRepair`. See
  [`docs/platform/self-host.md`](docs/platform/self-host.md#documents-missing-from-a-search-index).

## 4.2.0 — 2026-12-26

Search by meaning is no longer crowded out by everyday words, so the context holds
more of what a question needs. The API and stored data do not change.

- Fixed, with the default `scoreFusion`: messages that share only everyday words
  with the question ("what", "is", "my") rarely rank above messages closer to it
  in meaning now. Names, codes and rare words still count. Scores of hits that
  match by words are lower than before and depend on how many documents the
  collection holds: check a `minScore` you tuned. The formula is in
  [`BEHAVIOR-CHANGES.md`](BEHAVIOR-CHANGES.md#search-reads-four-kinds-and-orders-them-on-one-score).
- Fixed, with either fusion method: a fact or procedure that only the word search
  found is scored on that same scale, so it no longer outranks a conversation turn
  with the same word match.
- Changed: the context bundle picks from the 50 best search hits, not 20, so
  short messages fill the token budget instead of leaving most of it unused. With
  `rankFusion` and a budget near 1,000 tokens it can hold slightly less evidence.
- Fixed, with the default `scoreFusion`: a conversation turn or a knowledge-base
  chunk could score differently in a short and a long answer. With the default
  `numCandidates` both searches now read to the same depth for up to 60 results;
  a lower `numCandidates`, or a recipe that sets one, still reads less.

## 4.1.0 — 2026-12-25

The libraries Memongo is built on are on their newest major versions. The API and
stored data do not change.

- **Needs Node.js 22.24 or later** for the npm packages, because MongoDB driver 8
  does. Node.js 20 reached its end of life in April 2026. The container brings its
  own Node.js, now 26.
- Libraries: MongoDB driver 8, Hono 5, Zod 4, chokidar 6. If your code passes
  its own MongoDB objects to `@memongo/memory-engine/internal`, it needs `mongodb` 8
  as well.
- `@memongo/tools` works with AI SDK 5, 6 and 7.
- The wording of validation errors changed with Zod 4. The status and `error.code`
  stay, and the text still names the field.
- Build and tests: TypeScript 7, Vitest 5, Next.js 16, Bun 1.5.

## 4.0.0 — 2026-12-25

A major version: whose memory a `userId` means, what is stored without a language
model, and how results are ordered all changed. Read
[Upgrading to 4.0](BEHAVIOR-CHANGES.md#upgrading-to-40) first. Stop every 3.0.2
process before the first forget.

- **Breaking:** a `userId` means that user's memory in the API, client, MCP
  server, tools and middleware. Upgrade clients together with the server.
- **Breaking:** without a language model, only "remember" instructions are stored
  as facts. Consolidation stores none from messages.
- **Breaking:** search reads turns, facts, procedures and documents every time and
  orders them on one score. Retune a `minScore` you set.
- **Breaking:** `queryRewriting.enabled: true` fails startup by name. Retrieval modes, options
  and indexes that only the benchmark used are gone.
- Add `POST /v1/forget`: a preview, then permanent deletion of a message and what
  was built from it.
- Add `POST /v1/retract`: a message, fact or procedure is no longer true, and its
  history stays.
- Add a pinned user: `new MemongoClient({ userId })`, `MEMONGO_USER_ID` and
  `createMemongoTools(client, { userId })`.
- A document stored once for an agent is found by searches of its users, when the
  key allows it.
- Fix: messages that share a time come back in the order they were sent, each
  reply under its question. An imported conversation came back shuffled.
- Fix: a larger `tokenBudget` no longer delivers less evidence.
- Fix: a message, its search chunk and its extraction job commit together.
- Extraction jobs run in groups, so saving from many agents at once is faster.

## 3.0.2 — 2026-12-25

- **Security:** in the AI SDK and OpenAI middleware, one user's text could still
  reach another user's prompt when a request had an `agentId`, a `userId` and a
  `sessionId`: sessions with equal names were shared, and the context also read
  the memory of the agent. A request with an `agentId` and a `userId`, and
  no `scope` or `scopeRef`, now always uses the user's own scope; the session is
  a label.
- **Security:** in `providerOptions.memongo`, a numeric `userId` was ignored, so
  those users shared the agent's memory. Whole numbers are now used as ids; other
  types and inexact numbers get no memory.
- **Security:** a blank `agentId` no longer puts all users in one memory; it
  counts as missing. A blank or unusable `userId` gets no memory, and the error
  goes to `onError`.
- **Security:** a constructor `scopeRef` of `user:<id>` is no longer used for a
  request that names another `userId`.
- **After the upgrade**, turns of such requests stored under a session or the
  agent stay there and are not part of the user's context. The same holds for
  documents stored in the agent scope. Read them with an explicit `scope`
  (turns from requests with a blank `agentId` are in agent `main`).
- Known limit: without an `agentId`, the user id is also the agent id. Do not use
  the name of an agent, or `main`, as a user id there.

## 3.0.1 — 2026-12-25

- **Security:** in the AI SDK and OpenAI middleware, `agentId` together with
  `userId`, and no `scope`, `scopeRef` or `sessionId`, stored and read every
  user's turns in the memory of the agent, so one user's text could be injected
  into another user's prompt. That combination now uses the user's own scope.
  Turns stored that way before stay in the agent scope; requests with a
  `sessionId` still read them until 3.0.2. Set `scope: "agent"` to share one
  memory on purpose. Earlier releases are affected too; there, pass
  `scope: "user"`.
- Publish the API container for arm64 as well as amd64, so
  `docker/quickstart.yml` runs on Apple Silicon.
- Fix the API address in the `@memongo/mcp` README.

## 3.0.0 — 2026-12-25

The first npm release since 2.2.5: 2.3.0 was tagged in the source and never
published. It is a major version because the startup contract, several settings
and some responses changed. Read [Behavior changes](BEHAVIOR-CHANGES.md) before
you upgrade.

- **Breaking:** Memongo refuses to start on MongoDB older than 8.3, without
  Search index management or Automated Embedding, or on a standalone server.
- **Breaking:** the Voyage HTTP reranker, `js-merge` fusion, the legacy search
  fallback and their settings are gone; a removed setting fails startup by name.
- **Breaking:** a search whose lanes failed is an HTTP error with typed
  outcomes, and recall, file read, chain trace and the quarantine list require
  `scope` and `scopeRef`.
- Add `docker/quickstart.yml`: MongoDB and the API from published images.

The entries below change what is stored, what is returned and how much text is
injected.

- A context bundle with a query now delivers the evidence that search found:
  4,000 estimated tokens by default (was 450), at most 16,000 (was 4,000), with
  conversation turns in full and as question-and-answer pairs. A caller that
  sets no `tokenBudget` injects up to about nine times more text.
- Facts are placed by the date they were stated. An older statement that is
  processed late is filed in history instead of replacing the current value, and
  a quarantine approval reports that with `historyOnly: true`.
- Store far fewer junk facts: the built-in patterns take facts only from user
  messages, a "remember" instruction must open the message, critical words such as "war"
  or "outage" no longer store a fact, and a stored statement is at most 700
  characters.
- Context expansion returns the turns next to a hit, not the oldest turns of the
  session.
- Several processes can start on one database at the same time. A second start
  sends no schema change.
- The local and CI image is `mongodb-atlas-local:9.0.9` (was a `preview` build).
- Fix consolidation stopping on one flagged text. With `llmDedup`, a merged
  text that matched the prompt-injection patterns failed the run, and later runs
  failed on it again; that merge is now skipped and both facts stay. A fact that
  is flagged while it replaces a contradicted one is held for review, and the
  run goes on.
- Fix raw MongoDB error text reaching consolidation run records and logs when a
  graph write failed inside a transaction.
- `search` returns results in the order of their scores; `searchDetailed` still
  reorders them for diversity at the end. The step that kept at most three turns
  of a session in the first ten results of a conversation question (one for "how
  many" and similar questions), and moved the others behind every weaker result,
  is gone, with its lane caps and boosts. Several turns of one session can now
  lead the results. `metadata.laneControls`, the `phase:lane-controls` latency
  entry and the `session-evidence-boost` ablation no longer exist.
- Fix knowledge-base search returning nothing when one chunk matched, and
  dropping the lowest match otherwise. `$scoreFusion` KB scores are now the raw
  vector score plus a bounded text bonus instead of a `minMaxScaler` blend, so
  they sit higher (about 0.5 to 0.85 with `voyage-4-large`, previously relative
  to the other hits). Retune any KB `minScore` you set; the default 0.1 no
  longer filters out irrelevant chunks.

## 2.3.0 — 2026-10-22

- Add `POST /v1/events/get`, which returns one conversation event by id only
  inside the caller's agentId, scope and scopeRef, and only while it is
  unexpired. Every other case returns the same 404 `EVENT_NOT_FOUND`.

See [release details and validation limits](docs/platform/releases/2.3.0.md).

## 2.2.5 — 2026-10-16

- Report malformed generic benchmark JSON and JSONL records as typed rejections
  with line, conversation, turn and reason coordinates. Valid JSON with an
  invalid shape is a rejection, not a failed line.
- Carry rejected turn and conversation counts through benchmark ingest results,
  checkpoints and QA summaries. Publication runs refuse any rejection, resume
  refuses mismatched counts and comparisons require explicit zero counts.
- Describe conversation-import rejection diagnostics in OpenAPI and the
  TypeScript client, and expose rejection counts on the relevance benchmark
  result type.

See [release details and validation limits](docs/platform/releases/2.2.5.md).

## 2.2.4 — 2026-10-15

- Withhold remote URL, response-body and runtime payloads from HTTP provider
  and reranker failure diagnostics.
- Bind benchmark resume and comparison eligibility to executable source/build
  bytes, complete configuration and keyed credential fingerprints; align MongoDB
  preflight and parity with the selected run target.
- Use exact paired McNemar inference only for eligible comparisons, report
  latency denominators, and require complete ingestion and successful cleanup.
- Derive proof verdicts from observed checks and require positive controls for
  evaluation absence claims; bind reranker corpus v2 queries and relevant
  answers to the same scenario.
- Avoid argument-limit failures when importing conversations with large numbers
  of rejected turns, while retaining individual rejection diagnostics.
- Withhold benchmark completion scores when ingestion failed, including resumed
  runs, and reject malformed checkpoint failure counters.
- Parse supported benchmark timestamps with explicit UTC semantics and validate
  them before ingestion. Version the parser treatment and resume identity;
  existing benchmark baselines and checkpoints require fresh runs.

See [release details and validation limits](docs/platform/releases/2.2.4.md).

## 2.2.3 — 2026-10-13

- Preserve explicitly requested autoEmbed scalar and binary quantization when
  MongoDB rejects a create or update, instead of silently retrying with omission.
- Describe omitted autoEmbed quantization as the server default rather than an
  explicit full-precision request.

See [release details and validation limits](docs/platform/releases/2.2.3.md).

## 2.2.2 — 2026-10-12

- Preserve repeated bare possessive user facts when extraction omits one terminal
  sentence period, with the existing narrow first-person possessive equivalence.
- Require canonical user evidence and recheck exact event role, body, timestamp
  and lifecycle under the write fence before promoting those claims.

See [release details and validation limits](docs/platform/releases/2.2.2.md).

## 2.2.1 — 2026-10-12

- Add opt-in derived-memory diagnostics and preserve grounded contextual claims
  across one optional terminal sentence period.
- Upgrade the MongoDB driver dependency to ^7.7.0 and isolate benchmark factory
  workspaces and storage measurement lifecycle.
- Adopt HTTP rerank-3 with consistent bounded rerank windows.
- Drain evicted managers before shared-client shutdown and enforce required
  benchmark text/vector readiness for invalid strict-mode timeout settings.
- Record effective readiness timings in run identity. Configuration hashes change;
  old checkpoints are incompatible. Use fresh runs and paired controls.

See [release details and validation limits](docs/platform/releases/2.2.1.md).

## 2.2.0 — 2026-10-02

Reliability fixes across the engine, HTTP API, SDK, MCP, and middleware. This
release incorporates 140 independently reviewed bounded repairs. That count
tracks accepted changes, not unique defects or benchmark gains.

- Fence lifecycle writes and background work against erasure and stale ownership.
- Bound queries and diagnostic processing; redact nested provider and database errors.
- Propagate middleware owner coordinates and enforce scoped request authority.
- Return specific conflict responses for fenced lifecycle operations and reject
  ambiguous legacy quarantine promotion before claiming work.
- Preserve canonical quarantine identity and restore session coordinates during promotion.
- Start the published MCP executable correctly through npm bin symlinks.
- Suspend automatic paid wiki generation and scheduled provider tests; manual
  workflows remain available.

Validation and release limits are recorded in `docs/platform/releases/2.2.0.md`.

### Detailed changes

### KB search scope resolution

- KB searches honor an explicit scope when deriving the partition reference.
  Explicit references win; omitted scope preserves the legacy agent partition.
  Trusted global/workspace calls now search those shared partitions, which normal
  file sync does not populate. Direct engine ingestion or an explicit reference
  is needed to access an existing non-agent corpus.
- HTTP KB search rejects invalid non-empty scope strings and missing required
  user/tenant references or session coordinates with 400. Scoped-key 403 guards
  are unchanged. HTTP sessionId wins over sessionKey; existing SDK/MCP session
  callers can pass an explicit reference. Wrongly typed scopes remain lenient.

### Additional read request retries

- `profile`, `hydrateActiveSlate` and `recallConversation` now use the existing
  bounded 429/503 retry loop before failing or returning a silent fallback.
  Request bodies stay identical across attempts. Retrieval work, coordination
  writes and telemetry can repeat; per-attempt timeouts and backoff can extend
  total latency. `readFile` and other unkeyed POST methods retain their current
  failure behavior.

### Quarantine list state

- Quarantine list filters and client row types include `promoting`, matching
  the leased state already stored by the engine. API and MCP requests for
  that state now retain the filter. Completed review receipts still report
  only `promoted` or `rejected`.

### Conversation recall limit

- `POST /v1/recall-conversation` honors `limit` up to the advertised 200;
  it previously capped requests at 100. Requests above 100 can now return
  larger responses and require more retrieval work. Other search limits
  remain 100, and omitted or non-finite recall limits keep the engine default.

### API JSON identity validation

- `/v1` requests with nonempty bodies must use `Content-Type: application/json`;
  parameters such as `charset` are allowed. Missing or other media types,
  including `+json` variants, return 415 `UNSUPPORTED_MEDIA_TYPE` instead of
  executing body operation fields with query/default identity. Empty bodies
  remain supported. Authentication and body-size checks still run first;
  malformed JSON with JSON media still returns 400 `INVALID_JSON`.
  `@memongo/client` already sends the required header.

### Conversation recall query bounds

- Direct conversation recall trims queries and applies the same 2,000 UTF-16
  code-unit ceiling as memory search. All lanes and `metadata.queryUsed`
  receive the bounded query. Literal matches and temporal phrases beyond the
  ceiling no longer participate, so over-length query results can differ.
  Truncation records one `search-query-clamped` event, including calls that
  return early for inverted dates. Slicing can split a surrogate pair.

### Middleware owner coordinates

- Both middlewares forward optional `scopeRef` on context reads and turn
  capture; Vercel also supports per-request refs. Explicit user scope with a
  nonblank `userId` derives `user:<trimmed id>`. A request supplying scope
  does not inherit the constructor's ref; neither does a request overriding
  `userId` under user scope. Blank user overrides remain API errors without
  an explicit ref. Implicit scope defaults are preserved.
- Refs qualify derived turn keys. Calls without refs retain legacy keys;
  adding a ref can duplicate a turn retried across the change. These fields
  are trusted-host coordinates, not end-user authentication or new API grants.

### Search execution query bounds

- Every `searchV2` entry, including shared-budget calls, and generated search
  rewrites now use the existing 2,000 UTF-16 code-unit ceiling. Configured
  rewrites exceeding it are truncated consistently for parent lanes and
  recursive fallback; planner, cache and rerank retain their original-query
  semantics. Standalone rewrite settings and shared admission/budgets are
  unchanged. Slicing can split a surrogate pair at the boundary.
- `search-query-clamped` telemetry also records generated rewrite truncation,
  with the length before truncation. Bounded recursive re-entry does not emit
  another clamp event.

### Recall lane failure diagnostics

- Hybrid and semantic conversation-recall fallback warnings now retain only
  the lane label, own finite numeric error code, query length and digest.
  They omit driver error text. The retry classifier, failure callbacks,
  fallback results and response metadata are unchanged.

### Recall timezone diagnostics

- Invalid conversation-recall timezone warnings omit the caller's timezone
  text. Validation and the existing UTC fallback behavior are unchanged.

### Exact-evidence full text

- Exact-evidence admission also checks available `text`, separately from the
  preview and locator fields. An anchor after the 700-character preview can
  now admit a result when it is in the retained text. Existing producers cap
  text at 16,000 characters; content beyond that is not fetched. Preview-only
  results and provenance, scope and time restrictions remain supported.

### Exact-evidence anchor edges

- Quoted anchors such as `c++`, `$100`, `.env` and non-ASCII text now match
  their literal text when a non-word edge meets whitespace or punctuation.
  ASCII word-character edges retain word-boundary matching. Non-word edges
  impose no neighbor constraint, so `c++` also matches within `c+++`.
  Anchor extraction, whitespace folding and the existing OR rule are unchanged.

### Lifecycle handle revision validation

- Lifecycle, feedback and procedure-outcome routes now reject handles with a
  missing, non-integer, non-finite or less-than-one `revision` with 400
  `VALIDATION_ERROR`, matching the published schema and MCP validation.
  Missing or malformed revisions previously bypassed the observed-revision
  check. Existing positive integer revisions remain accepted.

### Query failure diagnostics

- Planner, search outer-failure and lane-coverage logs now omit the `error` field
  and free-text error detail. They retain the operation label, finite numeric
  `code` when present, `queryLength` and `queryDigest`. Use the digest for
  correlation instead of the former `[query:…]` error text. Planner/search
  callers still receive the original error; coverage fallback is unchanged.

### MCP alias authorization

- Semantic aliases now inherit their canonical tool's admin requirement.
  `memongo_memory_*` and `memongo_import_conversation_history` require both
  `MEMONGO_MCP_ALIASES=1` and `MEMONGO_MCP_ADMIN=1`; authenticated HTTP callers
  also need the admin credential. `memongo_recall_messages` remains available
  with the aliases flag alone. This applies to both tool listing and calls.

### Explicit tenant erasure target

- `/v1/admin/erase` and `memongo_erase_agent` now require an explicit nonblank
  agent ID. API requests without a target return 400 `VALIDATION_ERROR`; MCP
  calls return a tool error. Erasure no longer falls back to `MEMONGO_AGENT_ID`
  or the default agent. API body/query/nested identity precedence is unchanged.
  The client type remains optional, so callers must supply a target at runtime.

### Memory admission and API bind guards

- Consolidation rejects `maxEvents` unless it is a positive safe integer,
  before provider, database or tracking-job work. Omitted values still default
  to 100; zero no longer selects an unlimited event scan. Invalid numeric
  values through `/v1/consolidate` currently return `CONSOLIDATE_FAILED` (500).
- Whitespace-only `MEMONGO_API_KEY` and `MEMONGO_API_SCOPED_KEYS` now count as
  absent when checking API bind safety. Routable binds refuse startup unless
  authentication is configured or both existing insecure override flags are
  explicitly enabled. Loopback development remains supported.

### API contract hardening (upgrade note)

- Previously silently-ignored request input now returns 400 `VALIDATION_ERROR`
  naming the offending field (**breaking** for callers that relied on lenient
  acceptance): `/v1/context-bundle` `mode` must be `full` or `wake-up` (any
  other value previously produced the default `full` bundle with a 200);
  `/v1/chain-trace` `collection` must be one of the five traversable
  collections (`structured_mem`, `entities`, `relations`, `procedures`,
  `entity_links` — other names previously returned a fabricated
  `chainComplete: true` empty chain); `/v1/search-detailed` nested objects
  (`searchMode`, `sourcePreference`, `timeRange`, `searchConfig`, scope
  objects) and the context-route `timeRange` presets are schema-validated,
  so unknown keys, operator-shaped keys, and typo'd presets are rejected
  instead of cast through to the engine.
- The accepted `mode` and chain-trace `collection` value sets are
  single-sourced from `@memongo/lib` and enforced to match across the API,
  the TypeScript client (compile-time via the workspace type-check), the MCP
  tool schemas, and the AI SDK tools package.
- The client's automatic retry loop now retries only inherently idempotent
  GETs, requests carrying an `Idempotency-Key`, and the per-item-keyed bulk
  write; unkeyed mutations fail fast on the first 5xx or 429 instead of
  risking a double apply.
- The server now reads `x-memongo-client-version` and logs one deduped
  warning per client/server version pair on mismatch (the header was
  previously sent by the client and never read).

### Query result cache removed (upgrade note)

- The query result cache is removed: public `search`/`searchDetailed` no
  longer read persisted `query_cache` rows and no longer join identical
  in-flight queries — every call runs its own retrieval. This removes
  persisted and in-flight result reuse only; how up-to-date the underlying
  sources are is unchanged by this removal (stored-source freshness is
  tracked separately).
- **Breaking** for consumers of the published root barrel
  (`@memongo/memory-engine@2.0.0`): nine exports are removed from both the
  root and the deprecated `./internal` subpath — `checkCache`, `writeCache`,
  `normalizeQuery`, `hashQuery`, `QueryCacheEntry`, `QueryCacheConfig`,
  `CacheCheckResult`, `DEFAULT_CACHE_CONFIG` (previously
  `mongodb-query-cache.js`), and `getCacheHitRate` (previously
  `mongodb-telemetry.js`). There is no in-package replacement: result caching
  no longer exists, and neither does hit-rate telemetry. Callers that built
  on these must drop them. The internal `queryCacheCollection` helper
  remains for legacy-row maintenance.
- Legacy `cache.*` config keys (`enabled`, `conversationTtlSec`, `kbTtlSec`,
  `similarityThreshold`) are still accepted but ignored: resolution forces
  `cache.enabled: false` and the types are `@deprecated`. They cannot
  re-enable serving; remove them from your config at your own pace.
- Rows already stored in `query_cache` are never served. They remain bounded
  by the existing cleanup paths — write-path invalidation
  (`invalidateQueryCache`), the retained TTL index, and tenant erasure —
  which now act purely as legacy-data cleanup. Rollback note: before
  reverting to a cache-serving release, delete all legacy query-cache rows
  from the configured prefixed `query_cache` collection first — surviving
  legacy rows become serveable again as soon as the old serving code
  runs.

### Deployment defaults (upgrade note)

- The shared-client runtime is now the default: all memory managers for the
  same MongoDB URI share one client and one bounded connection pool
  (`maxPoolSize` 10), the manager cache is LRU-capped with idle eviction in
  every mode, and the standing memory-job sweep is 30 s (writes still drain
  immediately). Connections are fixed per URI, and standing poll traffic is
  capped by the bounded manager cache (<=50 sweeps per 30 s); ~150 agents on
  an M10 node previously exhausted its 1,500-connection budget. Deployments
  that relied on per-manager client isolation must set
  `MEMONGO_SHARED_CLIENT=0` (or `false`/`no`/`off`).
  Migration notes: in opt-out mode an idle agent re-bootstraps its manager
  and reconnects after the idle TTL (10 min default), and in the default
  shared mode pool options resolve per URI — the first agent to connect
  fixes the pool options for that URI, and differing per-agent pool
  settings are ignored (a warning is logged).

### Runtime capability re-verification

- Capability checks are no longer boot-cached: `/ready` vector-lane and
  embedding-availability probes now answer from a live index-status round
  trip (`listSearchIndexes` + queryable/type checks) instead of the boot
  snapshot, so an index that becomes unqueryable mid-flight flips the
  ready report instead of staying green.
- The change-stream watcher is supervised: a dead stream re-opens
  immediately once, then with exponential backoff (1 s doubling to a 30 s
  ceiling, unbounded attempts), the gap signal fires immediately, a real
  change event resets the backoff budget, and a `liveness` surface
  (`active`, `state`, `reopenAttempts`, `nextReopenDelayMs`) is exposed on
  `getDetailedStatus()` and `/v2/status` (previously the watcher gave up
  permanently after three attempts).
- When a search lane fails, index readiness is re-polled (throttled to one
  in-flight probe) and the outcome surfaces in status as
  `searchLanes.vectorSearch` / `searchLanes.textSearch` with the failing
  path, error, and probe timestamp.
- The Pi coding-agent extension no longer caches a startup probe failure
  for the whole session: a background retry with capped exponential
  backoff (2 s doubling to 60 s, at most one probe per minute) heals
  availability as soon as the API answers, so starting Pi before
  `memongo serve` no longer leaves semantic memory silently dead until
  restart.

### Shared-prefix migration tooling

- `scripts/migrate-to-shared-prefix.ts` migrates per-agent collections
  (`<prefix><agent>_<base>`) into shared `<prefix><base>` collections with a
  dry-run manifest, a server-side `$merge` copy verified by SHA-256 digest
  multisets, and an optional `--drop` that removes a source only after its
  own copy verifies.
- `scripts/mongodb-ttl-retention-hold.mjs` holds TTL retention during the
  window: it inventories exact collection UUIDs and supported TTL policies,
  pauses with two-pass validation, marks verified source absence after the
  migration, and restores per namespace. It accepts the connection string
  only via the `MEMONGO_MONGODB_URI` environment variable and never echoes it
  into logs or the hold file.
- `scripts/prepare-mongodb-runtime.ts --schema-only` runs the configured
  schema preparation (`ensureCollections` + `ensureStandardIndexes` with the
  resolved retention values) and emits a `mongodb:prepare-schema PASS`
  receipt, without Search index creation, capability detection, or
  readiness polling.
- The operator procedure — session setup, backup gate, schema-only
  preparation, inventory and pause, human-reviewed dry-run and apply,
  live-state reconciliation, restore, and parity verification — is published
  as the "MongoDB shared-prefix migration" guide in the Operations section
  of the docs.

## 2.0.0 - 2026-07-31

Major release: security hardening, tenant isolation, and engine robustness.
All changes are validated against real MongoDB Atlas clusters (8.3+) in CI.

### Security (upgrade recommended)

- Enforced a hard tenant isolation floor on every read and write path:
  `scope`/`scopeRef` are now server-authoritative, closing a tenant-write
  identity bypass. Unauthorized cross-tenant requests now return 403
  (**breaking** for callers that relied on the previous permissive behavior).
- Closed the last unfiltered engine read: the `readFile` `kb:`/`reference:`
  locator now filters on the caller's full resolved identity
  (`agentId` + `scope` + `scopeRef`), so a knowledge-base path or title match
  can no longer return another tenant's document content from a shared
  collection. An explicit `?scope=`/`?scopeRef=` on the path (the
  structured-path convention) reaches a shared-corpus document the caller
  ingested; unknown values fail closed. The two coexisting KB read semantics
  (scopeRef-partitioned list/stat/remove/search vs identity-strict
  full-content reads) are now documented at the source.
- Pi extension auto-capture is now **off by default** (**breaking** for Pi
  users who relied on silent capture): `MEMONGO_PI_AUTO_CAPTURE=1` opts back
  in. At registration the extension prints one notice stating exactly what
  capture sends (the raw text of user and assistant turns, no redaction,
  plus session id and resolved scope), and the README documents the data
  boundary and the per-surface agentId defaults (`pi` here, `main` for the
  bridge and console).
- Unified agent identity resolution so route authorization and memory-manager
  selection can never disagree.
- Secured API defaults and stricter search-index readiness gating.

### Reliability and correctness

- Bi-temporal recall correctness: validity filtering no longer drops valid
  results under overfetch; temporal queries are exact.
- Durable memory jobs: claim/renew leases are stamped with server time
  (`$$NOW`), immune to client clock skew; completed jobs expire via TTL.
- Unique-index violations now fail loudly with actionable errors instead of
  being silently swallowed; duplicate-key races retry safely.
- Change-stream consumers survive invalidate events and resume-token loss.
- Transactions use `writeConcern: { w: "majority", wtimeoutMS: 5000 }`.
- Remote embedding calls gained timeouts, retries with backoff, and vector
  sanitization; batch HTTP paths retry transient failures.
- Knowledge-base writes enforce byte-accurate size limits (UTF-8, 15 MiB).

### Benchmark integrity

- The LongMemEval benchmark harness now verifies the official dataset
  byte-for-byte against a pinned digest, runs the shipped retrieval pipeline
  only (no benchmark-only lanes), and gates publication on release criteria
  including a live conversation-recall regression suite.
- Official retrieval metrics follow the LongMemEval evaluator exactly; nDCG
  credits each relevant item once.

### MongoDB 8.3+ features (opt-in, off by default)

- `MEMONGO_VECTOR_INDEXING_METHOD=flat` — flat vector indexes for
  many-small-tenant workloads.
- `MEMONGO_VECTOR_STORED_SOURCE=1` — stored source fields on search-lane
  vector indexes with `returnStoredSource` retrieval.

### Removed (**breaking**)

- Client-side embedding cache configuration (`embeddingCacheTtlDays`) and the
  `cachedEmbeddings` / `collectionSizes.embeddingCache` statistics: the engine
  embeds server-side end-to-end (Atlas autoEmbed), so a client-side embedding
  cache is structurally impossible. Consumers of those SDK types must drop
  the fields.

## 1.1.0 - 2026-06-24

- Prepared the public Apache-2.0 open-source release.
- Published the MongoDB-native memory engine, bridge, client, AI SDK tools, MCP
  server, API, web console, and docs as the supported launch surface.
- Added scoped benchmark evidence wording without claiming a Mem0 LongMemEval
  judged-answer win or broad ecosystem leadership.
- Added release gates for type checking, linting, build, tests, publishability,
  proof pack, and agent smoke validation.
