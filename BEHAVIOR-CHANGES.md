# Behavior changes

This file lists what each release removed or changed. Read the upgrade section for your version first:

- From 4.6 to 4.7: [4.7 changes](#47-changes). If your app repeats a whole model call by itself, give the call a `requestId`, or the turn is stored twice.
- From 4.5 to 4.6: [4.6 changes](#46-changes). Near-copies of a long message move down in search results. If several processes share a small Atlas cluster, check its connection limit.
- From 4.5.2 to 4.5.3: [4.5.3 changes](#453-changes). A conversation import with a wrong scope now answers `400`.
- From 4.5.1 to 4.5.2: [4.5.2 changes](#452-changes). Some calls that were accepted now answer `400`.
- From 4.4 to 4.5: [4.5 changes](#45-changes). Someone has to review held procedures and documents.
- From 4.3 to 4.4: [4.4 changes](#44-changes). Nothing you must do.
- From 3.0.2 to 4.0: [Upgrading to 4.0](#upgrading-to-40). The changes themselves start at [4.0 changes](#40-changes).
- From 2.x: [Upgrading to M2](#upgrading-to-m2), then [Upgrading to 4.0](#upgrading-to-40).

## 4.7 changes

### Chat middleware (`withMemongo`, `createOpenAIMiddleware`)

- **A repeated message is stored.** Before, a call without a `requestId` built its write key from the
  last 200 characters of the message. A second "yes" in a session, or two long messages with
  the same ending, looked like a retry and was not stored. Each call now has its own key.
- **Risk: a call that your app repeats is stored twice.** If your app sends a whole model call
  again, for example after an error, pass the same `requestId`. The keys of calls with a
  `requestId` did not change. The keys of calls without one did, so a retry that spans the
  upgrade is stored twice.
- **A tool loop stores the user message once.** The model is called once for each step, and
  every prompt repeats the user message. It is stored only when no tool result comes after it.
  Without a `requestId`, the text of every step is now stored. A "continue" call that adds no
  new message stores the last user message again, unless it has the same `requestId`.
- **Two limits that did not change.** With one `requestId` for a whole tool loop, only the first
  step that returns text is stored, and the final answer can be refused; `onError` tells you.
  And when an OpenAI answer is streamed, only the user message is stored, not the answer.
- **The Vercel middleware reads every text part of the user message.** Before, it searched with
  and stored only the first.
- **A sentence you forgot is stored again when the user says it again.** Before, it was refused
  for 90 days.

### Forget

- **A forget preview also lists later replies that may repeat the text.** If the user said "My
  door code is 4417", `related` can list the assistant's "Use 4417 at the side door". There can
  be up to 20 of these, after the 100 rows that `related` could hold before. Nothing more is
  deleted by itself: to delete such a reply, preview again with its id as well.
- **It compares words, not meaning.** A reply is listed when it shares a word of three or
  more characters with a digit in it, such as a code, or two words of six or more letters with
  a forgotten user message or fact. It can list a reply that
  only mentions the same year, and it misses a paraphrase or a single short password. Only the
  newest 1,000 replies are read; `moreRelated` says when there are more.

### Facts the model read once

- **A fact said once can now be seen.** When an extraction model reads a fact in one user
  message and nothing repeats it, Memongo used to drop it. It is now kept on that message as
  unconfirmed. Search never returns it as a fact, and it never supports another fact.
- **New: `POST /v1/lifecycle/list`** lists an owner's stored facts, or with
  `state: "unconfirmed"` these ones. The client has `listFacts` and `listUnconfirmedFacts`, the
  MCP server `memongo_lifecycle_list` among its admin tools.
- **To answer one, send it to `POST /v1/write-structured` as the `entry`:** as it is to confirm
  it, with another `value` to correct it, or with `state: "invalidated"` to reject it. A client
  pinned to a user leaves out `agentId`; a pinned MCP server also leaves out `scope` and
  `scopeRef`. Keep a rejected entry if you may want it back: neither list shows it, and sending
  it again without `state` restores it.
- **A stored fact does not prove that a person approved it.** Any caller that can write facts can
  confirm one, an agent included. Text that a user pasted into a message can be listed too, so
  show an entry to the user before you confirm it.
- **A correction or a rejection stays.** Automatic extraction and consolidation no longer replace
  a stored value with a different one under the same key, or bring back a rejected fact. Before,
  the next message with the old statement could do that. The user can still do it by saying
  "Remember that ...". The optional merge of similar facts by a model, off by default, can still
  reword a corrected fact, and a newer fact that contradicts it, or says nearly the same, can end it.
- **Risk: a fact that becomes true again is not updated by itself.** If a user corrected "lives in
  Berlin" to "lives in Bern" and later moves back, the same old wording is neither stored nor
  listed. Write the fact again, or let the user say "Remember that I live in Berlin".
- **Limits.** Only messages extracted after the upgrade have unconfirmed facts, at most 10 each.
  The list reads the newest 1,000 such messages, so it can be empty while older ones have
  entries. Answered entries leave the list: after you answer a page, ask again from `offset` 0.
  A paraphrase is a separate entry. A confirmed fact that starts in the future is in neither
  list until then. When you forget the message, its entries go too; when you forget only the
  fact, its message can list it again.
- **One new index** on messages, `idx_events_unconfirmed_facts`, is built at startup.

### Delete one user

- **New: `POST /v1/admin/erase-user` deletes everything an agent holds for one user**, while
  the agent's other users keep their data and keep working. It needs `agentId`, `userId` and
  `confirm: "erase-user"`, and the admin token. The client has `eraseUser`, the MCP server
  `memongo_erase_user` among its admin tools. A client or server pinned to a user refuses it.
- **Stop the user's writes, retries and imports first.** An import that is still running from a
  file is not stopped and can store more after the erase. An erase keeps no record of old keys,
  so a call with a `requestId` that your app sends again is stored again, even if its message
  was forgotten before.
- **It deletes what is stored under `user:<id>`.** Text the person wrote in session, agent,
  workspace, tenant or global memory does not say who wrote it, so it stays. So do files on
  disk, backups, copies at model providers, search diagnostics until they expire,
  documents that another agent holds for the same user, and errors stored on two kinds of
  jobs: a consolidation without a user, which can name the user id, and a failed extraction
  that a release before 4.7 retried without a scope, which can quote the user. The answer lists this in
  `notReached`.
- **`status: "partial"` or an error means: call it again.** Some rows can be deleted already. If
  `access_events` is still an old time-series collection, every call answers `partial` until you
  migrate it; the receipt says how.
- **Risk for the agent's other users, at the moment the erase finishes:**
  - A request in flight can get one 409 `ERASURE_GATE_CONFLICT`. If the chat middleware was
    saving a turn, the turn or only its answer is lost, and only `onError` tells you.
  - A running conversation import from a file can lose the batch it is storing, up to 500 turns.
    It counts them as failed; import the file again.
  - A running consolidation or document import has to be started again.
  - An extraction job that is running loses one of its three attempts.
  - An approval or rejection in flight can answer 409 after the decision was stored, without its
    audit row, so read the entry's status first. An entry that stays `promoting` can be approved
    again after two minutes.
  - Access counts that other server processes have not saved yet are dropped.
- **With several server processes,** the others continue waiting jobs at their next write.
- **The audit row keeps a hash of the user id for 90 days.** Someone who can guess the id can
  check it against the hash. Audit rows of reviewed entries that expired before the upgrade
  also stay up to 90 days.
- **An extract call for a finished job answers `scheduled: false`.** After an erase it could
  answer 409.
- **`bumpTenantErasureEpoch` is gone** from the engine's internal export. Nothing used it.

### Very large documents

- **A very large document is stored in steps when one transaction is too large for the
  MongoDB cache.** Memongo still tries one transaction first. Steps are possible only when
  the new or the stored version has more than 500 chunks, or an earlier import of the
  document did not finish. Other documents are replaced all at once, as before.
- **While the steps run, a search can return old and new chunks of the document together.**
- **Risk: if an import in steps stops, the old version is gone.** Before, a re-import that
  failed kept it. The document stays marked as incomplete, and the next import of it, with
  the same text or another, makes it whole. Auto-refresh does this when it is on, for the
  paths it is set to import. If nobody imports the document again, a search keeps returning the part that was
  stored.
- **After a crash, the next import can take a minute or more longer.** MongoDB holds the
  transaction of the process that died for up to 60 seconds.
- **An approval that stops part way can be approved again.** It stays in the review queue as
  `promoting`; choose that status, or all statuses, to see it. If the process was killed,
  wait two minutes before you approve it again. If you reject it instead, the answer says
  that text may remain (`memoryMayRemain`), and a later import does not finish it. A
  rejection while the steps still run stops the approval at its next step.
- **Two imports of one document at the same time:** the one that finds the document changed
  since it started now ends with an error and writes no more. This also holds when the path is
  new and the document is small. Import again if you need its version.

## 4.6 changes

- **Near-copies of a long message give up their place in a search.** A message with 100 or
  more distinct words is a near-copy when it shares at least 70% of its words with a message
  that stays above it, counted over the distinct words of both together. It is compared only
  with messages that stay, not with other near-copies. The best messages that say something
  else take the places, and near-copies follow the other messages if there is room. A
  detailed search picks these replacements in its own order, which also counts trust and age.
- **Risk: a second version of a long text moves down.** If two versions of a report or a page
  are stored as messages, the one that ranks higher for the query stays, even if it is the
  older one. The other can drop out of a short list. Ask for more results to see both, or
  turn the rule off.
- **To turn it off,** set the environment variable `MEMONGO_SCORING_ABLATION=near-copies`
  and restart. It takes a list separated by commas. Search then returns the same results in
  the same order as 4.5.3. A misspelled name has no effect and gives no warning.
- **What stays the same:** scores and the number of results. Facts, procedures, documents
  and memory files keep the places they had, so a message with a low score can stand above
  one of them. When a search asks for recent messages, the first recent message in the
  results stays, near-copy or not. A detailed search with a time range,
  `needExactEvidence` or a `conversationScope.sessionKey` does not use the rule, because its
  filter could refuse the message that stays.
- **Messages that count fewer than 100 distinct words never move.** A word is a run of
  letters, digits and underscores. Chinese and Japanese put no spaces between words, so a
  whole phrase counts as one word there, and the rule skips most messages in these
  languages. In Thai and Hindi, some vowel and tone marks end a run, so the count differs
  from the real number of words, and a shorter message can reach 100.
- **A search reads more.** To find replacements it reads up to 80 hits from the message
  search, or as many as it returns if that is more. The `fast` recipe reads no more than
  before, but near-copies among its results still move behind the other messages.
- **One process can open more connections.** The pool limit is 50 for each server, not 10,
  so up to 150 for a three-member replica set. Atlas allows 500 per node on Free and Flex,
  and 1,500 on M10. With `MEMONGO_SHARED_CLIENT=0` the limit stays 10, and a value you set
  still wins. To go back, set `MEMONGO_MONGODB_MAX_POOL_SIZE=10`. See the
  [connection budget](docs/platform/self-host.md#configuration).
- **Records about a search can appear a little later.** After the answer, an agent writes
  its telemetry, recall trace, access counts and sampled relevance runs one at a time, and
  for a plain search also the embedding spend. Of a document search it records only a
  refusal, in the same order. Each record carries the time of its search, except
  access counts, which carry the time they are written, as before. When more than
  1,000 wait, new ones are dropped and counted in the log; telemetry of refused searches and
  shortened queries is dropped from 500, and access counts and embedding spend are kept
  while the agent is open. Exceptions, where records can still make each other retry:
  - Telemetry of a refused plain search, and of a search that follows the links of an entity
    (`graph-expansion`), is written immediately and has no limit.
  - Other calls, such as a context bundle or a conversation recall, write as before.
  - Two processes that serve the same agent, or two configurations of it in one process, each
    keep their own order.
- **Closing an agent takes up to 5 seconds longer** when such records still wait. What is
  left then is dropped and counted in the log.
- **A search skips a kind of memory you have none of.** Before it searches facts, procedures
  or documents, it reads one record to see if this agent, scope and scope reference have any.
  Results, their order and their scores do not change. Three other things do:
  - In `laneOutcomes`, a skipped kind has one row, `ok-empty` with reason `zero-hits`, and no
    rows for the steps inside it.
  - A search whose empty kind would have failed, for example when its embedding was
    refused, now reports `complete`. The check for exact procedure names, which runs only
    when nothing failed, may then run.
  - Fewer query embeddings are made and counted.

## 4.5.3 changes

- **Conversation import checks its scope.** An unknown scope, scope `user` without a
  `scopeRef` or `userId`, or scope `tenant` without a `scopeRef`, answers `400`. Before, an unknown scope was ignored and the import
  ran as if none was sent. Scope `session` needs no `scopeRef` here.
- **Three list tools answer an object.** `memongo_admin_list_traces`,
  `memongo_admin_access_trends` and `memongo_list_jobs` return `{ provenance, items }`, not a
  bare list. Read the list from `items`. In MCP this is the text result; the list was already
  under `items` in `structuredContent`.

## 4.5.2 changes

- **A scope is checked on five more routes:** `write-structured`, `write-procedure`,
  `extract`, `novelty-scan` and `consolidate`. An unknown scope, or scope `user` without a
  `scopeRef` or `userId`, answers `400`. Before, an unknown scope made the last three run
  over all scopes of the agent, unless a `scopeRef` was sent. A write that sent it beside
  `entry` was stored under scope `agent`: if such a call starts to fail, look there for
  what it wrote. Inside `entry` the write already failed.
- **Scope `session` with a `sessionId`** on these routes means that one session. Before,
  `consolidate` and `novelty-scan` covered every session.
- **Held writes and history** are `{ provenance, items }` in the text result of the MCP
  tools (`memongo_quarantine_list`, `memongo_lifecycle_history` and its alias). It was a bare
  list; `structuredContent.items` stays. `memongo_lifecycle_history` of `@memongo/tools`
  returns the same object instead of a list.
- **A query over 2,000 characters** keeps its first 500 and last 1,499 characters, not its
  first 2,000, so its results can change.
- **`embeddingStatus`** is no longer written on new documents. Stored ones keep theirs.

## 4.5 changes

Procedures, knowledge-base documents, messages and all text of a fact now pass the
same prompt-injection patterns. Before, a direct write was screened only in a fact's
key, value and context, and in the protected self-edit blocks.

- **Procedures wait for review.** A match in any text field holds the write.
  `POST /v1/write-procedure` answers `202` with `quarantined: true`, `id` (the row to
  review) and `matchedPatterns`; a client that reads `id` as a procedure must check
  `quarantined` first. An update by handle answers `202` too. The stored version stays
  until a reviewer approves the new one. Text the stored version already has is not
  screened again.
- **Knowledge-base documents wait for review.** The import does not count a held
  document as an error, and the older stored version stays in search. A document held
  under one path has one pending entry, which a newer matching text replaces. If the
  file goes back to the stored text, the entry stays until you reject it. After a
  rejection the same text stays out without a new entry; a changed file is a new
  decision. Documents that quote prompts, such as a chat log with a `[user]` line, match
  too, so check the queue after the first import.
- **Messages are kept and flagged.** A matching message is stored, searched and
  recalled as before, and gets the field `injectionPatterns`. No fact, episode or graph
  link is made from it. A scheduled consolidation puts its text in the review queue; if
  that text looks harmless, the match was in the message's metadata or channel, which an
  approval does not store. The write receipt does not mention the flag.
- **Facts** are also screened in tags, provenance, artifact and source agent. A quote in
  `provenance.derivedFrom` passes when a stored fact has that text already.
- **Review.** `GET /v1/admin/quarantine` returns `kind` and shows all text of the write in
  `content`. A document is cut to its first 2,000 characters, with `truncated: true`;
  pass its `quarantineId` to read all of it. Approving a procedure or document answers
  `409` when the stored version changed after the hold. A held entry whose text changes
  gets a new id. A decided document entry keeps its title, path and hash, not its text.
- **Forget** also deletes held entries that cite a forgotten message, held versions of a
  forgotten fact or procedure, and held inferences that quote a forgotten fact. Its
  report lists a held fact or procedure that only repeats the text, and does not delete
  it. It does not look inside held documents.
- **Not covered.** The patterns are a fixed list: a paraphrase, a hidden character or
  another language passes. Memory files and session transcripts that `sync` reads from
  disk are not screened. Messages stored before this release carry no flag.
- **Rolling back to 4.4.** 4.4 lists held procedures and documents with empty text and
  refuses to approve them. They keep, and expire after the usual 30 days.

## 4.4 changes

- `memory.mongodb.graph.entityExtraction.model` and `.timeoutMs` do nothing, and
  never did: entity extraction uses fixed patterns and calls no model. Memongo
  starts with them as before and logs one warning. The next major version will
  refuse them, so delete both.
- `POST /v1/import/conversations` answers `422 CONVERSATION_IMPORT_REJECTED`
  when no conversation in the dataset is valid (the message counts why) or the
  file is blank. It answered 500.
- `docker/quickstart.yml` reports the API healthy only when `/ready` answers 200,
  no longer when `/health` does.

## Upgrading to 4.0

These steps take a 3.0.2 installation to 4.0. Do them in order.

1. **Remove the setting that now fails the boot.** `memory.mongodb.queryRewriting.enabled: true` is `config-removed`, so delete `memory.mongodb.queryRewriting`. Other removed settings and options do nothing and raise no warning. Do not rely on them: see [removed retrieval modes](#retrieval-modes-that-only-the-benchmark-used-are-gone), [the temporal-coverage lane](#the-question-date-round-partners-and-the-temporal-coverage-lane-are-gone), `resolveContradictions` in [consolidation](#consolidation-takes-no-fact-from-a-message) and `allowHybridBackstop` in [search](#search-reads-four-kinds-and-orders-them-on-one-score).
2. **Check who reads with a `userId`.** 4.0 reads and writes that user's memory, so rows that 3.0.2 stored elsewhere drop out of those reads. See [who loses sight of which rows](#a-userid-means-that-users-memory). In the middleware, `userId: session.user?.id` for a visitor who is not logged in now sends nothing.
3. **Choose what gets stored from messages.** Without an extraction model, 4.0 stores a fact from a message only for a "remember" instruction. See [the rule](#without-an-llm-only-remember-instructions-are-stored).
4. **Upgrade the server and every client together.** A 3.x client drops `userId` before it sends, so a 4.0 server cannot refuse the call. The call then reads and writes shared memory.
5. **Stop every 3.0.2 process before the first forget.** 3.0.2 knows nothing about forget, and it brings a forgotten text back in two ways:
   - A client retries a write with the same idempotency key through 3.0.2, which stores the message and its fact again. 4.0 refuses that retry.
   - A 3.0.2 consolidation or episode build that is already running writes the forgotten text back.
6. **Retune a `minScore` that you set.** Search scores are on a new scale. See [score range and `minScore`](#search-reads-four-kinds-and-orders-them-on-one-score).
7. **Check status.** It reads `degraded` if the database already holds dead extraction jobs. To clear it, do this for each agent, with its `agentId` in both calls: list `GET /v1/jobs?status=failed&jobType=extraction` (`limit` raises the page size) and take the jobs that have `deadLetterAt`. Then send each `payload.eventId` to `POST /v1/extract`, with `payload.scope` and `payload.scopeRef`. Middleware that got only a `userId` used that id as the agent. See [status](#status-reads-the-extraction-jobs) for a job that keeps failing.
8. **Optional: drop the unused Search indexes** to free memory. See [indexes you can drop](#retrieval-modes-that-only-the-benchmark-used-are-gone).

If you roll back to 3.0.2, forget is not there, and a retry of a forgotten write stores the message again. Before the first forget after you upgrade again, stop every 3.0.2 process.

## Upgrading to M2

M2 is an intentional breaking change. There is no compatibility mode, and Memongo never serves weaker retrieval while indexes build. The deployment contract, the preflight command, the pinned local image and the rollback steps are in [docs/platform/self-host.md](docs/platform/self-host.md#deployment-contract). Per-entry-point failure behavior and its tests are in [docs/m2/FAILURE-MATRIX.md](docs/m2/FAILURE-MATRIX.md).

1. **Check the target first.** Run `bun run --filter @memongo/api preflight` with the service's environment. It writes nothing and exits 1 with one JSON entry per unmet requirement.
2. **Meet the contract.** MongoDB 8.3 or later, Search index management and the privileges to use it, Automated Embedding, and a replica set (writes run in transactions). The server refuses to start otherwise, with a typed boot code (T1).
3. **Expect index work on first boot.** Boot creates the indexes of the required-index manifest and updates changed definitions in place; it drops no Search index. `procedures_text`, `entity_autocomplete`, `episode_autocomplete` and `structured_mem_text` change definition, and `structured_mem_revisions_text` is new (T7, T8). A user without update privilege fails with `search-privileges-denied`. Boot waits up to 180 s and fails with `index-not-ready` if an index is still building; the build continues, so start again.
4. **Remove configuration that no longer exists.** These now fail boot, naming the setting: `legacySearchFallback`, `MEMONGO_STRICT_SEARCH_INDEX_READY`, `MEMONGO_REQUIRE_VECTOR`, `fusionMethod: "js-merge"`, every `reranking` key except `temporalProximityBoost`, `MEMONGO_RERANK_MIN_SCORE`, `reranking.enabled: true`, an out-of-range `numDimensions`, and the other rows of T1's table.
5. **Update callers.** `memongoBridgeSearch()` and `memongoBridgeSearchKB()` return `{ results, outcomes?, degradation? }` (T10). A search whose lanes failed is a non-2xx: 500 `SEARCH_LANES_FAILED`, 503 `SEARCH_LANES_UNAVAILABLE` or 503 `SEARCH_BUDGET_EXHAUSTED`, with `outcomes` in the body, and `Retry-After` when an admission denial carries a hint (T11). A refused `readFile` is 409 `ERASURE_IN_PROGRESS`. An invalid `timezone` is 400. Recall, `readFile`, chain-trace and the quarantine list now require `scope` and `scopeRef`; a reopened search result passes its own `scope` and `scopeRef`, and rows stored without them are no longer visible to these reads (T13).
6. **Expect different retrieval.** A healthy zero-hit answer is final: no second path runs after it. There is no `$regex`, `$text` or substring matching; lookups match whole analyzed terms. Search is eventually consistent, so a document written moments ago is not found until mongot has indexed it; the write barrier waits for visibility.
7. **Expect no reranking until M4.** Keyed deployments lose the default Voyage rerank (T5). Benchmark manifests from earlier runs do not verify and must not be pooled (T5, T11).
8. **Roll back by swapping the binary.** Nothing in M2 boot drops a Search index or a collection, so no data has to be restored. One index may have to be dropped first: see [Rolling back](docs/platform/self-host.md#rolling-back-to-the-prior-binary).
9. **Not changed.** Boot still drops a fixed list of retired standard (non-Search) indexes, as the 2.x releases did. That ruling is open (Decision needed 1 in the failure matrix).

## T1: startup contract (#110)

### Boot refuses instead of degrading

- Boot requires MongoDB 8.3 or later.
  - An older server fails boot with `server-version-unsupported`.
  - An unreadable `buildInfo` fails with `server-version-unreadable`.
  - Previously, an unknown version made boot probe the fusion stages, and a probe error counted as support.
- Boot requires Search index management.
  - A deployment without Search fails with `search-management-unavailable`.
  - Previously, a failed `$listSearchIndexes` probe skipped the Search bootstrap, and the server served with lanes off.
- Boot requires Search index management privileges, read through `connectionStatus`. A user without them fails with `search-privileges-denied` before boot creates or changes a Search index. Boot creates missing collections and applies their validators before this check, so on an empty database a user that may not create them fails on `create` instead.
- Boot builds a required-index manifest from the selected profile and the enabled surfaces. Every manifest index must meet these conditions within one total deadline (180 s by default):
  - It is READY with `queryable: true`.
  - It serves its manifest definition, including model, path, filter, token and analyzer mappings.
  - It serves the latest definition generation on every host that `statusDetail` lists.
  - A pending `latestDefinition` does not count.
- Failures are typed:
  - FAILED and STALE indexes fail fast, as `index-failed` and `index-stale`, before any repair write.
  - An index still building at the deadline fails with `index-not-ready`.
  - An index still absent after repair fails with `index-absent`.
  - A same-named index of the wrong type fails with `index-type-mismatch`; boot never drops it.
    - `$listSearchIndexes` documents no `type` field, and the server omits it. When it is absent, the definition decides: `mappings` means a search index and `fields` means a vectorSearch index.
    - Previously, a missing `type` counted as compatible with any type, so boot sent `updateSearchIndex` to a wrong-type index.
  - A definition without autoEmbed fails with `autoembed-unavailable`.
  - A create or update the deployment answers and refuses fails with `index-definition-rejected`. `search-management-unavailable` now means only that the listing failed, or that the Search Index Management service could not be reached.
  - Unknown or inconsistent metadata fails with `index-metadata-unknown`. This includes:
    - the undocumented `ACTIVE` status
    - a READY index without `queryable: true`
    - an index with neither a readable type nor a definition
- Previously, the engine warned and served when indexes were not queryable after the wait (`mongodb-manager.ts:718-826`). That warn-and-serve path is gone.
- Boot repair creates or updates manifest indexes. It never drops an index or a collection.
- Previously, all 17 index-create catches, the `ensureNamedSearchIndex` swallow paths and the capability-probe catches logged and continued. They now fail as `MemongoBootError`.
- `waitForSearchCapabilities` now throws `index-not-ready` on timeout. Previously, it returned its last result.
- A failed bitemporal prefilter readiness probe now propagates, both at boot and at the request-time refresh. Previously, it disabled the prefilter silently.
- `listSearchIndexes` no longer retries a failed `$listSearchIndexes` aggregate through the driver helper.

### Removed

- The boot-time storedSource probe is removed. It was a `$vectorSearch` with `query.text`, which embeds a query: a paid call at every boot.
  - storedSource now comes from the serving index definition plus the version gate.
- Boot no longer creates the `$text` indexes `idx_chunks_text`, `idx_kbchunks_text`, `idx_entities_text` or `idx_episodes_text`.
  - Existing ones are left in place; nothing drops them.
  - The `textFallbackIndexes` option and `shouldEnsureTextFallbackIndexes` are removed.
- `MEMONGO_STRICT_SEARCH_INDEX_READY` and `MEMONGO_REQUIRE_VECTOR` are removed. Strict readiness is the only mode, and setting either fails boot with `config-removed`, naming the setting.
- `isSearchIndexManagementAvailable` is removed. Search management is part of the boot contract.

### Config that now fails boot

Each of these settings now fails boot with `config-invalid`, naming the setting:

| Setting                                                                       | Rejected value                                      | Previous behavior                                                             |
| ----------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `memory.mongodb.deploymentProfile`                                            | `community-mongot` or any unknown profile           | `community-mongot` was rewritten to `atlas-local-preview`                     |
| `fusionMethod`, from config, a config file or `MEMONGO_MONGODB_FUSION_METHOD` | `js-merge` or any unknown value                     | The env silently fell back to the config value; the env wins when it is valid |
| `memory.mongodb.ttl.sessionDays`                                              | not a positive number                               | Fell back to 30 days with a warning                                           |
| `memory.mongodb.memoryTtlDays`                                                | not a non-negative number                           | Became 0                                                                      |
| `MEMONGO_RERANKING_ENABLED` (any env boolean)                                 | an unrecognized value                               | Used the default                                                              |
| `memory.mongodb.numDimensions`                                                | differs from the autoEmbed model's dimension (1024) | Logged an error and was ignored                                               |
| `memory.mongodb.graph.entityExtraction.method`                                | `llm`                                               | The regex extractor ran silently, because no provider exists                  |
| `MEMONGO_SEARCH_INDEX_READINESS_TIMEOUT_MS` / `_POLL_MS`                      | not a positive integer                              | Fell back to the default; the default is now 180 s for every profile          |

### API

- `memongo-api` refuses to serve on any boot failure. It logs `memongo-api refused to start: boot failure <code>: <reason>` and exits 1 before binding the port (X-06).
  - The search-lane table no longer has a classic `$text` lane.
- `/ready` adds a `manifest` lane. It runs a read-only pass over the required-index manifest and returns 503, naming each unmet `<code> <index>` (X-08).
- `memongoBridgeGetManager` rethrows the engine's `MemongoBootError` with its code, index and requirement. It is no longer flattened into a bare `Error` (X-04).
- New `bun run --filter @memongo/api preflight`. It reports every unmet boot requirement as redacted JSON, exits 1 when any is unmet, and writes nothing.

### Deployment

- The `mongodb-atlas-local` image is pinned to `9.0.9@sha256:db2837cf73c51510939b832edd4a6a78e0fec7c2395a08e10f2b3aa0b90ebab6` in CI, the nightly workflow and Docker Compose. The `8.2.6` local override is replaced, because boot requires 8.3. `publish.yml` pins the same digest for its MongoDB service.

### Review fixes (F1, F3, F5, F6 of review 1232)

- **The 180 s deadline bounds the work, not only the polling (F1).**
  - Previously, the deadline was tested between polls. `buildInfo`, the privilege read, the metadata reads, `beforeRepair`, creates and updates ran with no limit, so a stalled call never reached the test, and a metadata command that completed after the deadline with every index READY booted.
  - Now one deadline covers every contract operation. An operation starts only while time remains, and a repair is not started after the deadline.
  - The reads (`buildInfo`, `connectionStatus`, `$listSearchIndexes`) receive the remaining time as the driver `timeoutMS`, which the driver also sends to the server as `maxTimeMS` where the command takes one. It is never 0, because the driver reads 0 as no timeout.
  - `createSearchIndex`, `updateSearchIndex` and `beforeRepair` accept no timeout option (mongodb 7.7), so each is raced against the deadline. A timed-out call stops being awaited and may still finish on the server; the factory closes an owned client after the failed boot, and a shared client is released to its registry instead.
  - An operation that completes after the deadline fails, even when every index is then READY.
  - Expiry is the new typed failure `boot-deadline-exceeded`, naming the operation that was running. An index still BUILDING at the last poll still fails as `index-not-ready`, also when the deadline cuts off a later readiness poll: the failure then names the indexes the last completed poll saw unmet.
  - The last poll sleep now leaves time for one more read (`now + poll >= deadline` stops), so the final read is never started after the deadline.
  - Preflight and `/ready` use the same machinery with the same 180 s default. They report the expiry once, as an unmet entry, and run no further check.
- **Partial host metadata no longer authorizes serving (F3).**
  - Previously, a READY host `mainIndex` with neither `definitionVersion` nor `definition`, beside `latestDefinitionVersion`, passed on the requested `latestDefinition` alone.
  - Now, once `statusDetail` is present, each host must report its serving `definition`, or a `definitionVersion` that can be compared with `latestDefinitionVersion`. Otherwise the index fails as `index-metadata-unknown`. A `statusDetail` that is not a list fails the same way.
  - Complete absence of `statusDetail` (atlas-local today) is unchanged.
  - Diagnostics name a host by its position (`host 2`), never by its reported hostname.
- **No URI, host, database or secret in boot or preflight output (F5).**
  - Previously, `describeDriverError` forwarded the driver message after masking passwords only, so `connection to mongodb://private-host.example/tenant-db failed` reached the typed message, the preflight JSON and the API refusal line.
  - Now a driver error is rendered as its server code name or error class and numeric code only (`HostUnreachable (code 6)`). The driver's message text is no longer printed, with one exception: when the server refuses a definition (`index-definition-rejected`, or an unavailable autoEmbed), its wording is shown as a scrubbed excerpt (URI, host, address and database tokens replaced, secret shapes redacted, 200 characters at most) because that wording is the operator's remedy. The typed code, collection, index and requirement name the failure.
  - Every `MemongoBootError` message and field, every preflight entry and the API refusal line go through `safeBootText`. It replaces whole URI tokens (any scheme, `mongodb://` and `mongodb+srv://` included, credentialed or not), host:port and IP tokens, and `ENOTFOUND` hosts, then redacts known secret shapes. It is exported from `@memongo/memory-engine` and `@memongo/memory-bridge`.
  - Provider-reported index statuses, types and `queryable` values are echoed only when they are short plain tokens.
  - Config rejections no longer repeat the rejected value (`deploymentProfile`, `fusionMethod`, `ttl.sessionDays`, `memoryTtlDays`, `numDimensions`, boolean env values and the readiness timeout and poll settings). They still name the setting.
  - `bun run --filter @memongo/api preflight` renders every string in its JSON through `safeBootText`, and prints a safe one-line failure if the preflight itself throws.
- **Preflight reports every unmet requirement across collections (F6).**
  - Previously, one collection whose `$listSearchIndexes` failed made preflight skip every index assessment.
  - Now preflight keeps one error per failed collection (one unmet entry each) and still assesses every collection it could read. Boot stays fail-fast on the first failed collection.

## T2: per-request index health (#111)

Index health is read per request (#111, decision 8). Every public search entry opens a request-local snapshot of the manifest indexes its planned operations use, reads each collection's `$listSearchIndexes` at most once, and shares the result with its nested passes. The claim is "never runs against an index observed unhealthy at admission". It does not cover a transition after the check or read-after-write freshness; the M1 write-token barrier stays the visibility witness.

### Removed

- **The boot snapshot is no longer live capability.** `status().custom.capabilities` and `status().custom.searchModes` are gone, and the manager has no `capabilities` field. `status().custom.deploymentFacts` now reports only deployment facts (`scoreFusion`, `rankFusion`, `storedSource`, `vectorIndexMethod`, `capabilityGates`); the fusion-stage and storedSource facts still come from boot, because they describe the server, not an index.
- **`noteSearchLaneFailure` and its re-poll are removed**, with `searchLaneHealth`, `lastSearchLaneFailure` and the re-poll guard. A failed lane no longer triggers a throttled background probe whose result a later status call might show. Each request reads its own health, and a later request recovers on a healthy read.
- **`getDetailedStatus().searchLanes.lastFailure` is removed.**
- **`probeSearchLaneReadiness` is removed** from `mongodb-schema-capabilities.ts`. Nothing else called it.
- **`searchV2` no longer assumes every capability is present when a caller omits `capabilities`.** The omitted view now comes from the request's snapshot. Outside any request scope it throws a typed `SearchLaneError` (stage `request`, reason `internal-error`) instead of assuming healthy indexes. Direct callers pass the view they want or run inside `runWithIndexHealth`.
- **The `searchV2` `onPathFailure` hook is removed.** A lane failure is its outcome row. The manager no longer passes `onLaneFailure` to conversation recall, and the recall core's own `onLaneFailure` parameter now has no caller in the manager (T11 removes the parameter).
- **`refreshNativeBitemporalVectorPrefilter` no longer checks the boot vector capability.** It asks the events vector index itself.

### Changed

- **Two new typed reasons and one stage.** A lane that planned to use an index observed non-READY, not queryable, drifted from its manifest definition, or with a failed metadata read fails before it runs, with stage `index-health` and reason `index-stale` (STALE, a drifted definition, or a definition still being applied) or `index-unavailable` (absent, BUILDING or otherwise not queryable, FAILED, unknown metadata, or a metadata read that failed). A failed read is `index-unavailable` and is remembered for the rest of that request, so no later lane reads it as healthy.
- **Lane gate.** Each lane checks only the indexes it uses (for example `structured` checks `structured_mem` and `chunks`; `kb` checks `kb_chunks`). A failed gate is that lane's failed row, so sibling lanes stand and the request is `partial`; a request whose only lane failed is `failed` (R3 keeps its meaning). Direct `searchKB` fails with a typed `SearchLaneError` and the failed `kb` row; `raw-window` checks `events` (T11 dropped its `chunks` entry). A recall with a query fails typed (lane `recall`, stage `index-health`) before the recall core runs, over the `events` indexes; a recall without a query is a plain find, reads no Search index and is not gated.
- **A stale text or vector index no longer degrades a hybrid lane.** The lane fails typed. Previously its capability flag turned false and the search fell to a weaker tier. (T3 removes the ladder itself.)
- **HTTP.** Both reasons are retryable unavailability: `503 SEARCH_LANES_UNAVAILABLE` when every required lane failed with them, with `outcomes` in the body. `/v1/recall-conversation` now maps typed search failures through the same table; previously every recall failure was a generic `500 RECALL_CONVERSATION_FAILED`. An untyped failure keeps that envelope. OpenAPI enumerates both reasons and the `index-health` stage, and documents the 500/503 bodies on recall.
- **SDK and silent mode.** `MemongoSearchLaneOutcome` and its reason union carry both reasons. A silent client keeps `code` and `outcomes` on the degradation marker, for `recallConversation` as well as the search calls.
- **MCP.** A tool call that fails with an API error carrying `outcomes` returns a tool error with `error`, `status`, `code` and the rows, so an agent reads `status: 503` as retryable for both new reasons.
- **Metadata checks are reported apart from retrieval work.** The request ledger snapshot (`metadata.budget`) gains `indexHealth: { metadataReads, failedMetadataReads, indexesChecked }`. Metadata reads spend none of `maxAggregations`, `maxEmbeds` or a lane reservation, so a budget that fit before still fits.
- **`getDetailedStatus().searchLanes` is read live for the call.** The shape is `{ vectorSearch, textSearch, probedAt, indexes }`. `probedAt` is always set (it was absent until the first probe), and `indexes` lists every required index with `healthy` and, when not, `reason` and `cause`. A failed metadata read is reported per index as `index-unavailable` / `metadata-read-failed`; it never reads as a healthy lane.
- **`probeVectorAvailability` and `probeEmbeddingAvailability` answer from the same snapshot reader.** A serving index now means READY, queryable and serving its manifest definition, which is stricter than the old queryable check. A failed metadata read throws the typed `index-unavailable` instead of a transport error.
- **`memongoBridgeCapabilities` is live.** It returns the manager's per-call view (`requestCapabilities()`), where it used to return the value stored at boot.
- **Benchmark scenario identity.** `vectorSearch` and `textSearch` in the run identity come from the boot contract's manifest, and the convergence gates read a live request view.

### Not covered, and unchanged

- Only the search entries open a snapshot: `search`, `searchDetailed`, `searchKB`, `relevanceExplain`, `buildContextBundle` and `recallConversation`. The novelty scan, consolidation, memory jobs, the active slate, discovery projections, context expansion and the write paths do not check index health here: their Search reads still fail typed when an index is absent, but a STALE index serves out-of-date matches. The seam they can adopt is `runIndexHealthRequest` plus `assertCollectionIndexesHealthy`; discovery's single read is `searchDiscoveryCandidates`.
- A post-commit barrier failure still reports the committed state: `awaitSearchBarrier` returns `committed: true`, `status: "not-yet-searchable"`, `reason: "probe-failed"` when its probe cannot run. The barrier's own pre-write target check and its probe are unchanged, and writes open no health scope.
- A lane that is optional by mode (session or memory-evidence chunks) can still record `capability-absent` when the chunk indexes are unhealthy; the always-planned `hybrid:chunks` lane carries the typed `index-health` row in the same request.

## T3: chunk and planner lanes on native fusion (#112)

Ticket #112: chunk and planner hybrid lanes on native fusion. Rule: no
fallback; a failure is a typed row, never an empty success.

### Removed

- **Tier ladder in `mongoSearch`.** The chain native fusion, then the other
  fusion, then vector-only, keyword-only, JS merge and `$text` no longer
  exists. `mongoSearch` runs the one configured `fusionMethod` (`scoreFusion`
  by default, `rankFusion`) as one aggregate. A failure throws a
  `SearchLaneError` at that fusion stage.
- **`hybridSearchJSFallback`, `keywordSearch` and `classicTextSearch`.** The JS
  merge of a vector pass and a text pass, the keyword-only `$search` pass and
  the `$text` pass are deleted. A request with `fusionMethod: "js-merge"` is
  refused by `mongoSearch` with a typed `SearchLaneError` (stage `request`,
  reason `query-error`) instead of running a JS merge.
- **Vector-only and keyword-only downgrades.** When the fusion aggregate
  errors, the lane no longer retries a single-signal search and no longer
  reports that result as success.
- **Vector-denial to keyword.** A budget denial of the fused aggregate no
  longer runs a keyword search. The denial is a typed
  `budget-denied` throw and a `budget-denied` lane row.
- **`legacySearch` and the legacy re-run.** The manager no longer re-runs a
  second retrieval after the v2 planner returns empty or errors. A healthy
  zero-hit v2 answer is final. The `legacy` lane row and the `legacy` entry in
  `pathsExecuted` are no longer produced.
- **`legacySearchFallback` option.** `search`, `searchDetailed` and the
  manager no longer read it. A stale `true` value changes nothing. (Boot-time
  rejection and the config type belong to T1.)
- **`searchConfig.lexicalPrefilter`.** The engine throws a typed
  `SearchLaneError` (stage `request`, reason `query-error`) when the key is
  present. The API returns 400 `VALIDATION_ERROR` naming `lexicalPrefilter`.
  The key is gone from the SDK types, the MCP search tool schema, the bridge
  options and the OpenAPI search paths.
- **`SearchTraceEvent` and the `onTrace` option of `mongoSearch`.** The tier
  ladder is gone, so no tier trace is emitted. Tier outcomes still reach
  `onTierOutcome` as one row per lane.
- **`detectSearchMethod` and `resolveObservedSearchMethod`.** The manager no
  longer infers a search method from a trace.
- **Legacy search isolation e2e suite**
  (`mongodb-legacy-search-isolation.e2e.test.ts`) and its `--require-suite`
  lines in `ci.yml`, `publish.yml` and the memory-engine tier-a script. The
  code it covered no longer exists.

### Changed

- **Split JS RRF of conversation and bridge chunk lanes is one native
  aggregate.** The planner no longer runs `hybrid:chunks` and `hybrid:bridge`
  as two lanes whose results are merged in JS. When the two filters cannot be
  merged into one (`fuseChunkLaneFilters` returns nothing), the bridge filter
  rides in the same aggregate as a second input pair, each pair with its own
  filter. The `hybrid:bridge` lane row no longer exists; its work reports
  under `hybrid:chunks`.
- **Combination semantics of the two sub-lanes.** Output is capped once at
  `maxResults + bridgeMaxResults` rather than per sub-lane. A document found
  by both sub-lanes is combined by the server (`scoreFusion` `avg` with
  sigmoid normalization, or `rankFusion`) rather than by `mergeRankedResultSets`
  in JS. Weights are unchanged: 0.7 vector, 0.3 text. They are applied per
  input pipeline.
- **`hybridMode: "vector-only"` with a sibling filter** is one `$vectorSearch`
  whose filter is the `$or` of both sub-lane filters, not two vector lanes.
  Without a sibling it stays one `$vectorSearch` per lane.
- **Cross-collection RRF** (`mergeRankedResultSets` across chunks, procedures,
  sessions and other collections) stays, as declared composition.
- **Throttled search is visible.** A throttled `search` or `searchDetailed`
  call returns `laneOutcomes` with one `budget-denied` row
  (lane `search`, stage `request`, reason `budget-embeds`) and
  `outcomeStatus: "failed"` instead of a bare empty list. Over HTTP, a failed
  status with only budget-denied rows is a 503 `SEARCH_BUDGET_EXHAUSTED`
  where the call used to be a 200 with a throttle marker. That 503 body
  carries `outcomes`; T11 adds `Retry-After` to that 503 when the denial
  carries a retry hint (see T11).
- **Ledger.** The default stays 12 aggregations and 5 embeds. One fused
  aggregate costs one aggregation plus one embed per embedded vector input
  (a fused sibling pair is 1 aggregation and 2 embeds, taken atomically
  before the call; an automated-embedding retry charges the same shape).
  `nativeFusionCost` replaces `mongoSearchTierCost`. A planner `hybrid`
  reservation now includes its embed. The equivalence key of `hybrid:chunks`
  carries both sub-lane filters and `bridgeMaxResults`; there is no
  `hybrid:bridge` key.
- **Outcome status for an empty plan.** `outcomes` always come from the v2
  metadata; there is no longer a branch that replaces them after a legacy
  re-run.

### Left to other tickets, since done

- KB search still used `mergeHybridResultsMongoDB`, keyword and `$text` paths
  (T4 removed them; T11 deleted the function).
- Event-lane JS RRF (T6), rerank block of `mongodb-search-v2.ts` (T5),
  procedural-exact backstop (T7), capabilities defaults (T2), and
  `backend-config.ts` including `legacySearchFallback` boot handling (T11 made
  the key fail boot).
- The `js-merge` value in `fusionMethod` types and in the API schema stayed
  until T1 and T10 removed it; the chunk path refuses it at runtime.

## T4: KB search on native fusion (#113)

KB search (`searchKB`, the `kb` lane of `searchV2`, `/v1/search-kb`) now runs one native fusion over `kb_chunks`. The fusion is `$scoreFusion` (minMaxScaler, `avg`, MongoDB 8.3+) by default or `$rankFusion`, chosen by configuration before the query runs. Nothing runs after it.

- **Healthy zero hits are final.** A fusion that returns no rows used to fall to vector-only, then keyword-only, then `$text`. It now returns `[]` with an `ok-empty` row (`zero-hits`) and runs one aggregation and one embed.
- **No capability downgrades.** The KB lane no longer reads the detected deployment capabilities (`vectorSearch`, `textSearch`, `scoreFusion`, `rankFusion`). A missing capability no longer picks a weaker tier; the fusion runs and the server's error comes back as a typed `SearchLaneError` at stage `score-fusion` or `rank-fusion`. The `capabilities`, `skipVectorLane` and `strict` options of `searchKB` are gone.
- **KB JavaScript merge and survivor-stands are removed.** `fusionMethod: "js-merge"` is no longer a KB option, and a failed branch can no longer be hidden by the surviving one. The engine rejects any `fusionMethod` other than `scoreFusion` or `rankFusion` with a typed `SearchLaneError` (stage `plan`, reason `query-error`) before touching the database.
- **The `$text` last-resort tier is removed.** KB search on a deployment without Atlas Search and a query embedding now fails typed instead of returning `$text` matches. As a consequence the keyless CI tier cannot execute a real KB search, so `mongodb-kb-isolation.e2e.test.ts` now captures the tenant predicate that `searchKB` hands to `$vectorSearch` and applies it to the stored chunks. `kb-scope-community.e2e.test.ts` (which asserted the `$text` pipeline and `js-merge`) is deleted, and its `--require-suite` line is removed from `.github/workflows/e2e-nightly.yml`; its partition-selection cases live on in `kb-request-scope-resolution.test.ts`.
- **Admission denial no longer degrades to text-only.** When the process-level admission bucket refuses the embed spend, the direct `searchKB` route used to drop the vector lane and answer from `$text` while marking `kb:throttled`. It now throws a typed `SearchBudgetDeniedError` (lane `kb`, stage `request`, reason `budget-embeds`), still marks `kb:throttled`, and emits the throttled telemetry event. The `retryAfterMs` hint is no longer surfaced on a degradation event, because KB search no longer produces one. T11 removes the `onDegradation` option from `searchKB` and carries the hint on the error, so `/v1/search-kb` answers with 503 `SEARCH_BUDGET_EXHAUSTED` and a `Retry-After` header.
- **Budget denial is typed.** A refused aggregation or embed inside a request ledger makes `searchKB` throw a `SearchBudgetDeniedError` (`budget-aggregations`, `budget-embeds`) at the fusion stage, which `searchV2` reports as a `budget-denied` lane row. Nothing executes off the ledger.
- **A fusion error is typed and final.** A failure of the fusion is a `failed` row with the typed reason (`query-error`, `index-missing`, `query-timeout`, and so on). No weaker tier runs and no row claims success.
- **Filters never widen.** A requested `tags`, `category` or `source` filter used to be dropped, with a warning, when the document collection was unavailable, so the search covered the whole scope. It now fails typed at stage `filter` (reason `internal-error` when `kbDocs` is missing, `dependency-unavailable` or `query-error` when the document read fails). A filter that matches no document is a successful empty with an `ok-empty` row at stage `filter`.
- **Empty query.** An empty query runs nothing and reports a `not-applicable` row (`empty-query`) at the fusion stage.
- **Reservation cost.** The KB lane reserves one aggregation and one embed up front (previously up to three aggregations and two embeds, depending on capabilities). A request budget of exactly one aggregation and one embed now runs the lane. `kbLaneCost` takes only `{ embeddingMode }`.
- **Explain.** Only the `fusionExplain` artifact is produced for KB search; the vector, keyword and `$text` explain artifacts are gone with their tiers.
- **`/v1/search-kb` validates `fusionMethod`.** An unknown value used to be silently ignored. `js-merge`, any other string, `null` and non-string values now return `400 VALIDATION_ERROR` ("fusionMethod must be scoreFusion or rankFusion") and the engine is not called. Omitting the field keeps the configured fusion.

## T5: HTTP reranker removed (#114)

There is no reranker in M2. The client-side Voyage cross-encoder is gone. Native `$rerank` (Atlas only) arrives in M4.

### Default change

- Reranking was on by default whenever a Voyage key was present (model `rerank-3`, top 20). After M2 it is off and cannot be enabled.
- Keyed deployments lose that rerank until M4. Their result order is now the fused retrieval order plus the heuristic reranker, MMR and the trust ordering, which stay.
- A missing key, a provider error or an exhausted budget used to return the input order silently. No code calls the rerank endpoint any more, so there is no such failure to hide.

### Fails boot, or fails the request

- `memory.mongodb.reranking.enabled: true` and `MEMONGO_RERANKING_ENABLED=true` fail boot with `rerank-unsupported`. `enabled: false`, absent, and `MEMONGO_RERANKING_ENABLED=false` stay valid. A non-boolean `enabled` fails with `config-invalid`.
- The keys `model`, `topN`, `minScore`, `voyageApiKey`, `instruction`, `recencyBoost`, `accessBoost` and the env `MEMONGO_RERANK_MIN_SCORE` fail boot with `config-removed`, naming the setting. The message never echoes the value, because `voyageApiKey` was a secret.
- `reranking.temporalProximityBoost` stays. It belongs to the raw-window lane, and `0` is still its off-switch.
- A per-request demand is new: `searchConfig.rerank: true`.
  - The engine throws a `SearchLaneError` with reason `rerank-unsupported` at stage `request`, before any retrieval work.
  - The API answers `400 RERANK_UNSUPPORTED`. `rerank: false` is accepted, and a non-boolean value is a `400 VALIDATION_ERROR`.
  - `searchConfig.rerank` is added to the OpenAPI schema, the SDK `SearchConfig` and the MCP `memongo_search_detailed` schema.
  - In silent SDK mode the refused demand returns the empty answer with a `degradation` marker that carries the status and the code.

### Status and metadata

- `status().custom.rerank` reports `nativeRerank: { engineSupport: false, serverSupport: "unknown" }` and a `lane` of `not-applicable` with reason `capability-absent`. The OpenAPI status response, the SDK `MemongoStatusResponse` type and the API capability table describe the same state.
- `metadata.reranked` stays on the wire and is always `false`.
- The `rerank` provider operation in the cost ledger and the `rerankModel`, `rerankLatencyMs` and `rerankSkipped` telemetry fields stay as deprecated, so historical rows still read. Nothing writes them.

### Removed

- `crossEncoderRerank`, its module and tests, and `http-rerank-config.ts` (`DEFAULT_HTTP_RERANK_MODEL`, `resolveEffectiveRerankTopN`). Both rerank URLs are gone: `https://api.voyageai.com/v1/rerank` and the Atlas proxy `https://ai.mongodb.com/v1/rerank`.
- The post-cross-encoder boosts: recency, access and preference-evidence (`applyRecencyAccessBoostAfterRerank`, `applyPreferenceEvidenceBoostAfterRerank`).
- RET-08 partition ordering and the B10 rule that skipped the per-session cap after the reranker. `applyLaneAwareResultControls` always sorts by score and always applies the cap.
- The searchV2 latency phases `phase:lane-controls-pre-rerank`, `phase:rerank-input`, `phase:rerank` and `phase:lane-controls-post-rerank`. One `phase:lane-controls` replaces them.
- `RERANK_TIMEOUT_MS` and `SEARCH_TAIL_COMPOSITION_BUDGET_MS`. The documented worst-case tail is the 10 s `maxTimeMS` alone (it was 10 s + 2 s).
- The unwired JEV reranker (`mongodb-jev-reranker.ts`, `mongodb-jev-protocol.ts`) and its tests. `reranking.minScore` no longer feeds the search or benchmark default; both use `0.01`, the value it had by default.

### Benchmark harness

- The run manifest's `reranker` is always `{ model: "none", version: null, stage: "none" }`, and the run configuration records `rerankerEnabled: false`, `rerankerModel: "none"`, `rerankerTopN: 0` and null for the other reranker fields. Run-configuration hashes therefore differ from pre-T5 runs: do not pool them.
- The B7 refusal ("reranking enabled but no reranker key") and the B12 boost overrides are removed, because neither state can exist.
- `--no-rerank` had no effect once reranking could not be enabled. T11 makes `scripts/run-benchmark.ts` fail on it with a removal message.

## T6: recall, event lanes and raw-window on Search (#115)

M2 ticket #115: recall, raw-window and temporal expansion run through Search, and the JS-fused event lanes run as native fusion.

### Recall (`recallConversation`, `POST /v1/recall-conversation`)

- **Recall with a query is one hybrid lane.** It runs one `$rankFusion` aggregate (vector and text inputs) on events. A healthy zero is final.
- **The semantic tier is removed.** A failed or empty fusion used to retry as a `$vectorSearch`-only "semantic" recall. That retry is gone.
- **The regex tier is removed.** The last resort was a case-insensitive `$regex` substring scan of `body`. It is gone, and the no-query listing no longer carries any body filter.
- **Capabilities no longer pick the tier.** Recall used to read `capabilities` and, when they were absent (the default was false), skip straight to the regex scan. The `capabilities` parameter is removed, and the fusion always runs.
- **The "falling back" catches are removed.** A fusion failure used to log "falling back" and try the next tier. It now throws a typed `SearchLaneError` (lane `recall`, stage `rank-fusion`) (T11 removes the `onLaneFailure` option; the thrown error is the only signal). The API maps a retryable reason to 503 `SEARCH_LANES_UNAVAILABLE` and a `query-error` or `internal-error` to 500 `SEARCH_LANES_FAILED`, with the outcome row. Before, these returned 500 `RECALL_CONVERSATION_FAILED` only when the regex tier also failed, and otherwise returned 200.
- **An admission denial is a typed budget error.** When the process-level admission bucket refused a recall, it used to degrade to the regex listing and return `metadata.throttled`. It now throws `SearchBudgetDeniedError` (lane `recall`, stage `request`, reason `budget-embeds`), and the API returns 503 `SEARCH_BUDGET_EXHAUSTED`. A request-ledger denial of the fused aggregate is typed the same way and runs nothing.
- **An invalid timezone is a 400.** An unknown `timezone` used to log a warning and fall back to UTC. It now rejects with `invalid timezone`, and the API returns 400 `VALIDATION_ERROR`. The value is not echoed.
- **The response contract narrows.** `metadata.searchMethod` is `"standard"` (no query) or `"hybrid"`. `matchType` is `"filter"` or `"hybrid"`, and `"semantic"` is gone from both. `metadata.throttled` is removed. The engine types, the client types and the OpenAPI schema all match, and the OpenAPI now documents the 400 and the search failure responses.
- **The fused aggregate is charged.** Recall's aggregate and its embed are counted in the request ledger, as one aggregation and one embed.
- **The no-query listing is unchanged.** It is still a chronological `find` (`searchMethod: "standard"`).

### Event lanes (turn-precision and conversation-evidence)

- **The lanes use native `$rankFusion`.** Each lane used to run a `$vectorSearch` aggregate and a `$search` aggregate, then merge them in JS with reciprocal-rank fusion. Each is now one `$rankFusion` aggregate with weights `{ vector: 1, text: 1 }`. Those weights and the server's fixed rank constant 60 reproduce the former JS RRF. Both inputs re-check identity and lifecycle after their Search stage.
- **Survivor-stands is removed.** When one branch failed or was budget-denied, the surviving branch used to stand alone. Now a fusion failure fails the lane typed (stage `rank-fusion`), and a denial is a typed `SearchBudgetDeniedError` that runs nothing.
- **The lanes need vector, text and `rankFusion`.** Before, either capability alone ran its single branch. Now, without all three (or without automated embedding), the lane reports `not-applicable` (`capability-absent`, stage `rank-fusion`) and runs nothing.
- **The cost is one aggregation and one embed.** The conversation-evidence reservation was up to two aggregations and one embed. It is now one aggregation and one embed, and nothing when the lane cannot run.
- **The result provenance lane changes.** Fused results carry provenance lane `turn-fusion` instead of `turn-vector` or `turn-text`.

### Raw-window lane (`searchV2` `raw-window`)

- **Raw-window selects through `$search`.** It used to `find` the 50 earliest events in the window and score them in JS. It now runs one `$search` on `events_text`. Identity and the window are a `range` on `timestamp` in `compound.filter`, and the query terms are a `must` text clause on `body`. The candidates are the top 50 Search hits. The existing term scoring, the temporal-proximity boost and the ordering stay as composition over them.
- **A window with no term match returns zero.** Before, it returned the window's earliest events scored near zero. A query with no extractable terms is `not-applicable` (`query-shape`, stage `atlas-search`).
- **Validity is checked at the reference clock.** After the Search stage, each candidate is re-checked for identity, the window, and the lifecycle clause at the reference clock. Before, only expiry was checked, so a retracted or not-yet-valid event could appear.
- **The order is deterministic.** Equal score, proximity and timestamp now break ties by `eventId`.
- **A failure is typed.** A Search failure is a typed failed row (stage `atlas-search`), never an empty success. The lane no longer reads the `textSearch` capability flag (T11): it reads `events_text`, so only the `events` index health gates it.
- **The lane is charged.** Raw-window now reserves and counts one aggregation. The find it replaced was not counted.

## T7: store lanes on Search (#116)

Procedure exact match, entity exact-name and prefix lookup, episode search and the derived-memory supporting-event lookup now run on `$search`. The `$regex` tiers and the global `textSearch` capability gate are gone from these lanes. Each lane is one operation: a Search failure, a missing index or a budget denial is a typed failure (`SearchLaneError` or `SearchBudgetDeniedError`), never a different lookup and never an empty result.

A Search stage only proposes candidates. Each lane applies owner, scope and lifecycle again on the hydrated document, before its limit, so a document that changed after it was indexed cannot return. Search is eventually consistent: a document written moments ago is not found until mongot has indexed it. The regex tiers read the collection and saw it at once. The opt-in write barrier (`searchWriteToken`) is unchanged and is the way to wait for visibility.

### Procedure exact match

- `findExactProcedureMatches` runs `$search` `equals` on `name` and `triggerQueries` (`should`, `minimumShouldMatch: 1`), with owner, scope, state and `intentTags` in `compound.filter` where expressible. The whole filter, including the validity window, is applied again with `$match` after the Search stage. It keeps the previous `updatedAt` ordering, the limit and the score of 1.
  - Previously it ran an anchored, case-insensitive `$regex` find (`^value$`, flag `i`) on the same two fields. The match is still the whole value in any case; only the matcher changed.
- `textIndexName` is now a required option. `searchV2` passes `<prefix>procedures_text`.
- The backstop now needs `procedures_text` to be queryable. A missing or unready index fails the `backstop:procedural-exact` lane typed (stage `exact-match`) and the answer is `partial`. Previously the find needed no index.
- The backstop now counts one aggregation against the request's search budget. Previously the find was uncounted. A denial is a `budget-denied` lane row, not zero hits.
- **Declared, unverified difference: case folding of non-ASCII names.** The `lowercase` normalizer on a `token` field is documented only as "lowercase"; the documentation does not say which characters it maps. The old matcher was PCRE caseless matching. They agree for ASCII. For a few characters they can disagree, for example the Greek final sigma (`ς` versus `Σ`) and the Turkish dotted capital `İ`. This was not checked against a live cluster, and the unit tests use a stand-in for the normalizer.
- Token values longer than 8181 characters are truncated by the index, so a name or trigger query that long cannot match.

### Entity lookups

- `findEntitiesByName` now matches the whole name or alias: `$search` `equals` on the lowercase `name` and `aliases` tokens, owner and scope in `compound.filter` and again in `$match`, newest first, limit 50 by default.
  - Previously it ran an unanchored, case-insensitive substring `$regex`. A query of `github.com` matched a URL entity named `https://github.com/...`, and `rom` matched `romiluz`. Neither matches now. Callers that want partial names use `searchEntitiesAutocomplete`.
  - A blank query returns `[]` without a database call. A failure is a typed `SearchLaneError` at stage `entity-lookup`.
- `searchEntitiesAutocomplete` no longer takes `textSearchAvailable`. Previously a deployment without the `textSearch` capability ran the substring `$regex` of `findEntitiesByName` instead. It is now always `$search` `autocomplete` (edgeGram) on `name` and `aliases`, and a blank query returns `[]`.
- The previous entity and episode `autocomplete` pipelines put `should` clauses next to a `filter`. In that shape Search treats `should` as optional (`minimumShouldMatch` defaults to 0), so a lookup could return tenant documents that matched neither field. `searchEntitiesAutocomplete` and the new `equals` lookups set `minimumShouldMatch: 1`, and episode search puts its `text` clause in `must`.
- The graph lane of `searchV2` no longer reads `capabilities.textSearch`. A deployment without Search, or without a queryable `entity_autocomplete` index, now fails that lane typed. Previously it fell to the regex.

### Episode search

- `searchEpisodes` runs one `$search` `text` query over `title` and `summary`, with owner and scope in `compound.filter`. Status (`deleted` excluded) and the time window are applied again with `$match` before the limit (50 by default).
  - Previously, with `textSearch`, it ran `autocomplete` on both fields. Otherwise it ran a keyword regex: terms of three or more characters, query stopwords removed, joined with `|`, as an unanchored substring match, newest first.
- Matching is now on whole analyzed terms, any one of them. Results are ordered by relevance.
  - A partial word no longer matches: `pipe` does not find `pipeline`. Typing a prefix no longer finds the episode either, as the `autocomplete` tier used to.
  - Query stopwords are no longer removed. A summary-style query such as `what happened in the pipeline` also matches episodes that contain `the` or `in`. The limit keeps the most relevant.
- A blank query still returns `[]` with an `episode-search` `not-applicable` row. Hits and healthy zero hits report as stage `atlas-search` (`ok`, `ok-empty`). A failure is a typed `SearchLaneError` at stage `atlas-search`. The stage `episode-search` no longer reports a failure.
- The episodic lane of `searchV2` no longer reads `capabilities.textSearch`.
- `buildEpisodeSearchRegex` and `EPISODE_QUERY_STOPWORDS` are removed.

### Derived-memory supporting events

- A full LLM claim is a `$search` `phrase` over `events.body`, with the two forms the verifier accepts (`My ...` and `The user's ...`) as the query. Any other value is a `text` query with `matchCriteria: "all"`. Tenant (`agentId`, `scope`, `scopeRef`) is in `compound.filter`.
  - Previously it was an unanchored case-insensitive `$regex` find on `body`, ordered newest first, limit 3.
- Unchanged: the verifier runs on every hit (the anchored full-claim pattern, or the literal value). A Search hit alone never counts as corroboration. The event being promoted is still excluded, and at most 3 events are kept, newest first.
- Tenant and lifecycle are revalidated with `$match` after the Search stage (bitemporal validity and expiry on the hydrated event, plus the exclusion of the current event). They are not in `compound.filter`: the events text index does not map `validAt`, `invalidAt` or `expiresAt`, and the Search documentation does not say how a missing date field behaves in a filter. This differs from the ticket text; see the Return.
- The lookup reads a window of 25 Search candidates, then keeps the 3 newest that pass the verifier. Previously the scan saw every matching event. If more than 25 events match, the 3 newest are chosen within the 25 best by relevance.
- A value now has to share every analyzed term with an event, and still appear literally. A value that is only a fragment of a longer word no longer corroborates.
- A supporting event that mongot has not yet indexed does not corroborate. The candidate stays unpromoted and a later repeat can promote it.
- A Search failure now throws a typed `SearchLaneError` (stage `atlas-search`) out of `resolveStructuredCandidatesForPromotion` and `prepareDerivedMemoryPromotion`. It is never read as "no supporting events".

### Index definitions

Three manifest definitions changed. Boot reads each as drift and updates it in place; it never drops. The first boot after the upgrade rebuilds these three indexes, and a user without update privilege fails with `search-privileges-denied`.

| Index                     | Field              | Before         | Now                                        |
| ------------------------- | ------------------ | -------------- | ------------------------------------------ |
| `<prefix>procedures_text` | `name`             | `string`       | `string` and lowercase `token`             |
| `<prefix>procedures_text` | `triggerQueries`   | not mapped     | lowercase `token`                          |
| `entity_autocomplete`     | `name`, `aliases`  | `autocomplete` | `autocomplete` and lowercase `token`       |
| `episode_autocomplete`    | `title`, `summary` | `autocomplete` | `string` with the configured text analyzer |

The two graph index names stay unprefixed and `episode_autocomplete` keeps its name although it no longer holds an `autocomplete` mapping; a rename would build a new index. The LongMemEval index profile builds neither graph index, so the entity and episode lanes report `not-applicable` (`capability-absent`, stage `plan`) there (T11) instead of using the regex or failing on an index that is not declared.

### Removed

- The `$regex` tiers of `findEntitiesByName`, `searchEntitiesAutocomplete`, `searchEpisodes`, `findExactProcedureMatches` and `findSupportingEventIds`.
- The `textSearchAvailable` option of `searchEntitiesAutocomplete` and `searchEpisodes`, and the two `textSearch` reads in `searchV2`.
- `procedure-exact-search-timeout.test.ts`; the lane test `mongodb-procedures-exact-search.test.ts` covers the same processing limit.

## T8: discovery projections and context bundle through Search (#117)

Discovery briefs and the context bundle's episode summary now select content with `$search` `text`, not with a regular expression, and a failed section is a typed row instead of an empty one.

### Content matching

- **Substring matching is removed.** Entity, structured memory, episode, procedure, revision and event lookups used to build a case-insensitive `RegExp` from up to 8 distinct query words and match it as a substring. They now run one `$search` `text` over the analyzed fields, with the tenant (`agentId`, `scope`, `scopeRef`) and the state or date window in `compound.filter`. A query word now matches whole analyzed terms, any word suffices, and case and punctuation do not matter. `redi` no longer finds `Redis`, `80` no longer finds `8080`, and `reds` finds nothing. The 8-word cap is gone; the query is clamped to the existing search query length (2000 characters).
- **Search hits are candidates, not proof.** Every hit goes through a canonical `$match` (tenant, state, window, expiry, lifecycle) before it can reach a brief, so a record that was deleted, superseded, expired or moved out of the window after it was indexed is dropped. The pool is the first 100 re-checked hits in relevance order, which are then ordered by recency (the previous ordering) and limited to the brief size. Recency now orders only within that pool.
- **Eventual consistency.** A record written after the last index snapshot is invisible to a brief until it is indexed. Briefs used to read their own writes immediately.
- **Fields that match.**
  - Entities match on name and aliases.
  - Structured memory matches on key, value, context and tags.
  - Episodes match on title, summary, tags and topics. The context bundle's episode summary matches on title, summary and topics; it no longer matches the short, medium and long term summary fields.
  - Procedures match on name and `searchText`, which already embeds the steps, intent tags and trigger queries.
  - Events match on body. Revisions match on key, value, context and tags.
- **Relation briefs search entities first.** A relation brief matches entities (name, aliases, type) through Search and then reads relations by the matched entity ids. A query that only names a relation type, such as `related_to`, no longer finds relations.
- **No query keeps the canonical listing.** `what-changed` and `contradiction-report` without a query, and the bundle's episode summary without a query, read the newest records and run no Search. A whitespace-only query counts as no query.
- **`what-changed` events gain their lifecycle clause.** The events window used to return expired, invalidated and not-yet-valid events. It now applies the same lifecycle clause as the event search lanes, with or without a query.
- **`key` and `tags` text matching under dual keyword mapping.** Where the structured memory index maps `key` for folding strategies, `key` matches as a whole value.

### Typed section failures

- **A failed section is a row, never `null`.** `metadata.failures` on the active slate, discovery projections and the context bundle lists one row per failed section: `{ section, stage, outcome: "failed" | "budget-denied", reason }`. Rows carry enum values only, with no query, document text or driver message. `metadata.partial` stays and is true exactly when `failures` is not empty. Nested rows are named `parent:child` (`active-slate:procedures`, `discovery-projection:episodes`, `query-evidence:context-expansion`).
- **Total failure throws.** When every planned section of a brief, slate or bundle fails, the call throws the representative typed error (a defect first, then unavailability, then a budget denial) instead of returning an empty 200. `/v1/hydrate-active-slate`, `/v1/discovery-projection` and `/v1/context-bundle` map it with the search failure table: 500 `SEARCH_LANES_FAILED`, 503 `SEARCH_LANES_UNAVAILABLE` or 503 `SEARCH_BUDGET_EXHAUSTED`, with the bounded `outcomes` row. Any other error keeps the route's internal error code. A healthy sibling still returns a 200 with the failed section as a row.
- **Context expansion reports failures.** A session whose raw-window read fails no longer vanishes; one deduplicated `context-expansion` row is reported under `query-evidence`. Expansion stays optional enrichment and never throws.
- **Query evidence keeps its lane outcomes (X-09).** `metadata.laneOutcomes`, `metadata.outcomeStatus` and `metadata.throttled` from the bundle's search now reach the bundle response. A throttled query-evidence search is a `budget-denied` row (stage `request`, reason `budget-reservation`); a failed lane row is a `failed` row.
- **The projection run record is declared best-effort.** `recordReadProjectionRun`'s silent `.catch(() => {})` is replaced by a counted warning (`discovery-projection-run`). The brief is still returned when the run record cannot be written, and the loss is logged and counted instead of swallowed.

### Index manifest

- New `{prefix}structured_mem_revisions_text` Search index on `structured_mem_revisions` (full profile only), serving revision lookups in `what-changed`.
- `structured_mem_text` maps `key` and `tags` as analyzed strings as well as tokens, so they can be matched as text without losing their token filters.
- `entity_autocomplete` maps `name`, `aliases` as `[autocomplete, string]` and `type` as a string. `episode_autocomplete` maps `title`, `summary` as `[autocomplete, string]`, `topics` and `tags` as strings, and `status` as a token.
- A changed definition is drift, so boot updates the existing index in place. No index or collection is dropped.

### API and SDK

- The three routes above can return the typed non-2xx described above. OpenAPI adds `failures` to the three metadata objects, `laneOutcomes`, `outcomeStatus` and `throttled` to the bundle metadata, and the 500 and 503 responses.
- `@memongo/client` adds the optional `failures` (and, on the bundle, `laneOutcomes`, `outcomeStatus`, `throttled`) to the slate, projection and bundle response types, and exports `MemongoSectionFailure`.

## T9: write decisions, jobs, transactions and the change stream (#118)

Write decisions, LLM extraction, background jobs, transactions and the change stream (#118).

### Write decisions never default

- Consolidator similarity probes: a failed `$vectorSearch` probe used to read as "nothing similar". It now throws a typed `SearchLaneError` and the run fails.
- Contradiction detection (`detectContradictions`, `invalidateContradictedFacts`): a provider failure, malformed JSON or a response with no `contradictions` list used to return "no conflict" (`[]` / `0`). It now throws the provider's typed error or `EnrichmentParseError`. An empty list is a verdict only when the model returned one.
- Conflicted-candidate adjudication: with no admission token, failures used to log and return "unresolved" (the old skip). They now throw with or without admission.
- Dedup adjudication: a provider failure, malformed JSON, an unknown verdict or a MERGE without union text used to become `NO_MERGE`. Each now throws `EnrichmentParseError` or the provider error. `NO_MERGE` is a verdict only when the model said so.
- Consolidation reasoning: a provider or parse failure used to return an empty list. It now throws.
- Novelty scan (`scanNovelty`): a failed scan used to return `{ events: [], error: "mongot_unavailable" }`. It now throws a typed `SearchLaneError`. `NoveltyReport.error` is deprecated and never set. Events outside a successful scan's cap still carry the `UNSCORED_NOVELTY` value (0.5); that value means "not scanned", not "scan failed".
- Provider resolution: a configured provider (API key set) that cannot resolve used to become `null`, which read as the no-provider mode. It now throws `EnrichmentConfigError`. No API key stays the declared deterministic-only mode and returns `null`.
- The affected unit is marked failed with retry state and the run row is failed; phase failures in prune, dedup and reasoning leave their events unacknowledged and rethrow instead of being swallowed.

### LLM extraction failures are typed

- Derived-memory extraction: a configured provider whose call fails used to fall back to regex-only candidates. The derivation now fails and the job is retried. Deterministic-only extraction remains when no provider is configured.
- Temporal extraction: a provider failure, a wrong response shape or an unparseable date used to return the event-timestamp baseline. They now throw. The event timestamp is used only when the model answers `validFrom: null` (the text states no date). Both `validFrom` and `validTo` keys are required in the response.
- Relation extraction: a response with no `relations` list used to return `[]`. It now throws `EnrichmentParseError`.
- Entity extraction (`LLMEntityExtractor`): the regex fallback on LLM failure is gone; a failure throws.
- Session enrichment: `extractSessionEnrichment` no longer takes a `strict` option. It always throws parse errors (`strictJson` is removed with it; one argument deleted in `scripts/benchmark/mongodb-manager-benchmark.ts`).

### Consolidator entity filter

- `entitySet` used to scan a batch and regex-filter it afterwards. It now selects the batch with one Atlas Search `$search` `text` query on the events index, with the batch window (`agentId`, `scope`, `scopeRef`, `timestamp` range) in `compound.filter`. The text query is analyzed per term and ORed, so it matches a word, not a regex substring. T11 narrows it to one `phrase` clause per entity name, so a multi-word entity matches as a whole. A failed `$search` throws a typed `SearchLaneError`; it is never an empty batch.

### One ledger per job

- A consolidation run now opens one search ledger and records its snapshot on the `consolidation_runs` row. Inside a background job it joins the job's ledger instead of opening a second one. The exported `consolidationSearchBudgetLimits(maxEvents)` sizes it. Work past the limit throws `SearchBudgetDeniedError`.

### Transactions are required

- Every "transaction unsupported, write without one" fallback is deleted (structured memory, procedures, graph, KB, sync). A deployment that cannot run a transaction now throws `TransactionUnsupportedError` (`code: "TRANSACTION_UNSUPPORTED"`) from `typedTransactionError`. The `TransactionTooLargeForCache` split-and-retry stays; it is a retry, not a downgrade.

### Background jobs are durable

- A job with no event id or a corrupt admission epoch is dead-lettered instead of left `running`.
- A failure in a job's preamble (provider resolution, epoch read, prefetch) or completion write now marks the row `failed` with `error`, `retryAt`, and `deadLetterAt` after the attempt cap. The row used to stay `running` until its lease expired.
- A session-batched prefetch failure fails every job in that session group with the typed error. It no longer runs those jobs one event at a time.
- A failure to write the failure record itself is logged and counted, and the row falls back to lease-expiry reclaim.
- The tenant epoch read before claiming a consolidation job now throws instead of defaulting.
- The auto-episode trigger records a failed `episodes` projection run row when it fails.
- `countPendingMemoryJobs` throws on a failed read instead of returning zero.

### Declared best-effort bookkeeping

- Worker sweeps (chunk projection repair, idempotency fingerprint prune, expired-lease dead-letter), the backlog gauge and auto-consolidation staging are declared best-effort through `best-effort.ts`: a failure logs a line and increments a per-label counter (`getBestEffortFailureCounts()`), and the round continues. An erasure-gate conflict still aborts the sweep.
- Audit and telemetry writes (entity, relation, structured-memory and procedure audit rows; projection-run rows; consolidation cache invalidation; coverage telemetry) use the same helper. None of them sits on a retrieval or write-decision path.

### Change stream

- `MongoDBChangeStreamWatcher.start()` no longer returns `false` and falls back to a "file watcher only" mode. It throws `ChangeStreamUnavailableError`, and the manager factory surfaces it. The "retry from latest after a failed resume" branch is removed because it skipped events without a re-scan. T11 also makes a failed read of the stored resume token reject, where it used to start the stream from now.

## T10: bridge and API silent empties (#119)

M2 ticket #119: bridge and API silent empties and swallowed errors. Each entry names what used to happen, what happens now and the inventory row.

- **Bridge search returns an envelope and throws on a failed call (X-01, X-02).** `memongoBridgeSearch()` and `memongoBridgeSearchKB()` returned a bare array, so a failed or throttled search read as `[]`. They now return `{ results, outcomes?, degradation? }`. When every lane failed they throw the engine's typed `SearchLaneError` (or `SearchBudgetDeniedError` for a pure budget denial) with the rows on `error.outcomes`. A partial call returns its results plus the rows. A throttled call is a failed call: `memongoBridgeSearch()` throws, and the `WithDegradation` envelope carries the failed rows beside the throttle marker. Callers that used the array must read `.results`.
- **`getState` reports failed sections as typed rows (X-03).** A rejected section used to become `{}` or `null` with a boolean `partial`. The bridge now omits the section and lists `{ section, reason }` in `failures` with `partial: true`; `reason` is the engine's value-free failure enum or `erasure-in-progress`. All three sections failing still rejects. `GET /v1/state`, its OpenAPI schema and `MemongoStateResponse` carry the same fields; `profile` and `blocks` are now absent, not empty, when their read failed.
- **`/novelty-scan` maps an engine failure to a typed non-2xx (X-10).** A failed scan answered 200 with an `error` field. A typed engine failure now returns 500 `SEARCH_LANES_FAILED` or 503 `SEARCH_LANES_UNAVAILABLE` with its outcome row; the report's `error` field (until T9 makes the engine throw) is served as 503 `SEARCH_LANES_UNAVAILABLE`; an untyped failure stays 500 `NOVELTY_SCAN_FAILED`. `/v1/novelty-scan` documents 500 and 503.
- **Relevance explain no longer scores a failed lane as health (X-11).** With failed or partial lanes the engine now reports health `insufficient-data` and records no signal. A run whose write failed returns `persistFailure: { reason }` instead of a silent missing `runId`. `POST /v1/admin/relevance/explain` serves an all-lanes-failed explain as the typed search failure (500 or 503, no health verdict) and returns `outcomes` on a partial one.
- **Reasoning chain rejects a non-allowlisted collection (G2-51).** The engine returned an empty `chainComplete: true` chain. It now throws `ReasoningChainCollectionError` (code `CHAIN_TRACE_COLLECTION_INVALID`).
- **`readFile` rejects while an erasure is in progress (G2-69).** An erasure-gated read used to return an empty miss shape. The engine now rejects with `ErasureGateConflictError`; `POST /v1/read-file` returns 409 `ERASURE_IN_PROGRESS` (contract, OpenAPI and MCP tool error carry it; the client's silent mode keeps the code on `degradation`).
- **`/stats` no longer runs a vector coverage probe (G3-75).** `getMemoryStats` embedded a `coverage probe` text query four times per request through `$vectorSearch`, outside the cost ledger. The probe is removed. Automated-embedding coverage under the per-agent tenant filter is now `unknown` (`coveragePercent: null`, `basis: "search-index"`) instead of a probe-derived number; the stored-vector (client) basis is unchanged.
- **`js-merge` and unknown `fusionMethod` are rejected (X-05, G4-86).** `POST /v1/search-detailed` `searchConfig.fusionMethod` returns 400 `VALIDATION_ERROR` for anything but `scoreFusion` or `rankFusion`; its OpenAPI enum matches. The MCP tools (`memongo_search_detailed` `searchConfig`, `memongo_search_kb`) reject it with a typed `VALIDATION_ERROR` tool error and no longer list it in their schemas. The client types (`SearchConfig`, `searchKB` input, resolved config) no longer offer it. `/v1/search-kb` is left to T4.
- **MCP tool errors carry the typed reason.** A failed tool call used to return only `{ error: message }`. When the client raised `MemongoClientError` the payload (and `structuredContent`) now also carries `status`, `code` and, for a failed search, `outcomes`.

## T11: source check, failure matrix, dead code and docs (#121)

Ticket #121 keeps the fallbacks out and finishes what T1 to T10 left. It adds a CI source check, maps every REBUILD and TYPED inventory row to a test, removes dead code, and ends each builder leftover typed or removed.

### CI source check

- **`bun run check-no-fallbacks` runs in the `quality` job before Typecheck.** It parses the production sources of `packages`, `apps`, `scripts` and `benchmarks`, plus the YAML and shell under `.github` and `docker`, and fails on:
  - a BSON `$regex` or `$options` operator;
  - a `RegExp` value used as a query property or built at run time from a non-literal pattern;
  - the `$text` operator or any string that names it;
  - a removed configuration key, alias or environment name (`MEMONGO_STRICT_SEARCH_INDEX_READY`, `MEMONGO_REQUIRE_VECTOR`, `MEMONGO_RERANK_MIN_SCORE`, `community-mongot`, `js-merge`, `legacySearchFallback`, `lexicalPrefilter` and the removed `reranking.*` keys);
  - a JavaScript fusion or rerank entry point (`hybridSearchJSFallback`, `mergeHybridResultsMongoDB`, `classicTextSearch`, `crossEncoderRerank`).
- **Exceptions are explicit.** `ALLOWLIST` in `scripts/ci/check-no-fallbacks.ts` names each file, the rules it may break and the reason. An allowlisted file that no longer exists fails the check, and an entry that suppresses nothing is reported as a note.
- **It fails on the base and passes here.** On commit `5280803` it reports violations; on this branch it exits 0. `scripts/ci/check-no-fallbacks.test.ts` pins each rule.

### Failure matrix

- `docs/m2/FAILURE-MATRIX.md` reconciles all 108 REBUILD and TYPED rows of the call-path inventory to tests, with error, denial, absent and healthy-zero controls. Of the 34 rows whose read-scope, lifecycle or erasure clause T13 owned, 14 name T13's merged tests and 20 read `no test:` because T13 changed nothing at their layer; each of those points to the engine row that pins the clause. Ten open rulings and limits are listed under Decision needed.
- New tests close the gaps the reconciliation found: `memongo-bridge-failure-propagation.test.ts`, `tool-failure-matrix.test.ts`, `route-failure-matrix.test.ts`, `search-fusion-validation.test.ts`, `mongodb-manager-sync-ops.test.ts`, `mongodb-manager-extraction-forwarding.test.ts`, and additions to the write-state, factory-unwind and analytics suites.

### Retry hints and degradation markers

- **A budget 503 carries `Retry-After` when the denial has a hint.** `SearchBudgetDeniedError` has a new `retryAfterMs`, set by an admission-bucket denial in recall and KB search. The route sends `Retry-After: max(1, ceil(retryAfterMs / 1000))` for `SEARCH_BUDGET_EXHAUSTED` when the value is a finite positive number. A per-request ledger denial has no hint and sends no header, and a lane failure never sends one. OpenAPI documents the header on the 503.
- **`/v1/search` answers an admission denial with a 503.** The engine reports a denied admission as a failed `budget-denied` outcome row, and the route maps failed outcomes before its 200 branch, so the answer is 503 `SEARCH_BUDGET_EXHAUSTED`, not a 200 with the `degradation` marker. Since the final review (1237 ruling 4) the 503 also carries the admission's `Retry-After`, on `/v1/search-detailed` as well.
- **`degradation.scope` has one value, `denied`.** `legacy-fallback-skipped` and `vector-lane-skipped` are gone from `MemorySearchDegradation` and from the OpenAPI enum, because nothing emits them. `/v1/search-kb` responses never carry `degradation`; the OpenAPI schema and the bridge envelope drop it.
- **`searchKB` no longer takes `onDegradation`**, and `recallConversation` no longer takes `onLaneFailure`. A failure or a denial is the thrown error.
- **Four `SearchStage` values are removed:** `rerun`, `classic-text`, `keyword` and `js-merge`. No code produces them.
- **`NoveltyReport.error` and `MemongoNoveltyResponse.error` are removed.** T9 stopped setting them. The novelty route's branch that turned that field into a 503 is deleted.

### Configuration

- **`memory.mongodb.legacySearchFallback` fails boot** with `config-removed`. It was read nowhere after T3, so a stale `true` changed nothing; now it is refused.
- **`embeddingMode` and `queryRewriting.method` rejections are typed.** They were a bare `Error` that echoed the value. They are now `config-invalid`, name the setting and print no value.
- **Benchmark manifests change.** The run configuration drops four environment keys that can no longer vary: `MEMONGO_RERANKING_ENABLED`, `MEMONGO_RERANK_MIN_SCORE`, `MEMONGO_RERANK_STRICT` and `MEMONGO_STRICT_SEARCH_INDEX_READY`. The hash-bound coverage marker is `b02-keyed-v4`, so a manifest from `b02-keyed-v3` does not verify.
- **`scripts/run-benchmark.ts --no-rerank` fails** with "--no-rerank was removed", instead of setting an environment variable that has no other valid value.

### Search lanes

- **`raw-window` no longer reads the `textSearch` capability flag.** It queries `events_text`, so the flag guarded the wrong index. Its health gate checks `events` only, and its lane cost is one aggregation.
- **`graph` and `episodic` report `not-applicable`** (`capability-absent`, stage `plan`) when the request's manifest declares indexes but none for their collections. The LongMemEval profile builds neither. An empty manifest declares nothing and gates nothing, so it never marks a lane `not-applicable`.
- **Consolidator entity batches match whole phrases.** `searchEntityBatch` sent one `text` query over all entity names, so a multi-word entity matched on any one of its words. It now sends one `phrase` clause per entity in `compound.should` with `minimumShouldMatch: 1`.
- **Structured and procedure vector tiers no longer test for a query vector.** That test belonged to client-side embeddings, which boot no longer allows; the tier now depends on the capability flag alone.
- **`canUseLegacyFallback` is removed** from the search executor. `requestHasHardConstraints` states the constraint list itself.

### Boot and connection

- **An unreachable server is `server-unreachable`.** A failed connect or ping used to throw a bare `Error` carrying a redacted URI and the driver message. It is now a `MemongoBootError` that names no URI, host or database. `redactMongoURI` and the URI log lines are removed: connection logs no longer print the URI or the database name.
- **The orphan check uses a key range.** `checkChunkEventOrphans` read chunks with a `^events/` regular expression. It now uses `path` in `[events/, events0)`, the same prefix, with no pattern run against stored content.

### Failures that used to read as success

- **`measureEmbeddingCoverage` rejects on a failed read.** It returned zero totals for a failed stored-vector aggregation and `unknown` for a failed index read. A failed read now rejects, so a stats call reports the failure instead of coverage of zero.
- **`runSync` no longer reports a delta as the total.** When the tenant count query failed, it set the file and chunk totals to the numbers this one run processed. The count failure now fails the sync, and the dirty flag stays set.
- **A failed read of the change stream resume token rejects.** It returned `null`, which started the stream from now and skipped the events in between. A missing token is still `null`.
- **Declared best-effort bookkeeping grows by three sites,** each counted by label through `best-effort.ts` and logged with the numeric driver code only: the resume token write (`change-stream-resume-token`), the startup sync and the startup projection repair (`startup-sync`, `startup-projection-repair`), and the projection-run record of an event write (`projection-run-record`, single and batch). The startup and run-record sites used to log the message or swallow with an empty catch.
- **`recordBestEffortFailure` logs the label and the numeric code, never the message.** A driver message can carry a query, a value or a host. The duplicate helper `noteBestEffortFailure` in `section-failures.ts` is removed; the discovery projection run record uses `best-effort.ts` too.
- **The manager forwarded two of three arguments** of `runClaimedBackgroundExtractionJob`, dropping the prefetched effects. It forwards all three.

### Dead code removed

- Engine functions with no caller: `cosineSimilarity`, `getStructuredMemoryByType`, `findExistingEventIds`, `reconcileEmbeddingStatus`, `mergeHybridResultsMongoDB`, `waitForSearchCapabilities`, `assertIndexBudget` (with `mongodb-schema-budget.ts` and `MongoIndexBudgetCheck`), `clearPersistedChangeStreamResumeToken` and `canUseLegacyFallback`.
- `mongodb-tiered-summary.ts` and its test (`buildTieredSummaryPrompt`, `parseTieredSummaryResponse`, `withTieredSummaries`), and `LLMEntityExtractor` with its prompt builders and `LLMFunction` type. T9 had already made the extractor throw instead of falling back; nothing constructed it.
- The query-decomposition imports `decomposeQuery` and `mergeMultiQueryResults` in the manager.
- Their tests: the `mongodb-hybrid.test.ts` merge cases, the entity-extractor LLM cases, and the structured-memory case for `getStructuredMemoryByType`.

### Docs

- The deployment contract, preflight, the local image digest and rollback are in `docs/platform/self-host.md`. The capability table, with the index each lane needs, what each does when an index is unhealthy and the planned follow-ups after a healthy zero, is in `docs/platform/capability-matrix.md`.
- README, the engine README, the Docker README and the docs site no longer describe a retrieval fallback, a `js-merge` choice, a `$text` tier or a reranker. The engine README's "HTTP reranking" section is replaced by a statement that this release cannot rerank.
- This file is one ordered document: the upgrade section, then T1 to T11.

## T13: tenant and lifecycle gaps (#120)

A tenant is `(agentId, scope, scopeRef)`. The reads below used to filter by `agentId` alone, accept `scope` and `scopeRef` as optional narrowing, or skip the store's lifecycle clause. They now require the full identity and fail typed without it. Nothing widens to the agent, and no failure is relabeled as an empty success. No index or collection is dropped.

### Typed failure for a missing tenant identity

- **New error.** `TenantIdentityRequiredError` (`code: "TENANT_IDENTITY_REQUIRED"`, with `operation` and the `missing` parts) is thrown before any collection is read, any admission token is captured or any health snapshot is taken. `scope` counts as missing when it is not one of `session|user|agent|workspace|tenant|global`; a whitespace-only `scopeRef` counts as missing, and a present `scopeRef` is trimmed.
- **HTTP.** A route that can see the omission answers `400 VALIDATION_ERROR` ("scope and scopeRef are required"). The error itself, raised below a route, answers `400 TENANT_IDENTITY_REQUIRED` instead of a 500 and is not logged as a server fault.

### Reads that now require `scope` and `scopeRef`

- **Conversation recall.** `POST /v1/recall-conversation`, `recallConversation` in the client, `memongo_recall_conversation`, `memongo_recall_messages` and the AI SDK tool of the same name require `scope` and `scopeRef`. They used to recall every scope of the agent when the caller sent neither. The chronological listing and both hybrid lanes (vector filter, text filter and both hydrated re-checks) carry the tenant. A caller that sent only `scope: "session"` and a `sessionId` must now also send `scopeRef` (`session:<id>`); the route no longer derives it. The identity check runs before the index-health gate, so a recall without a tenant is a 400 even when an index is STALE.
- **`readFile` locators.** `structured:`, `entity:`, `procedure:`, `event:`, `episode:` (also `?expand=events`), `relation:`, `conversation:`, `events/…` and `sessions/…` locators must carry `?scope=<scope>&scopeRef=<scopeRef>`. Without both, `readFile` throws `TenantIdentityRequiredError` before the erasure gate is touched, and `POST /v1/read-file` answers `400 TENANT_IDENTITY_REQUIRED`. A locator that names another tenant's document reads as a miss. `kb:` and bridge paths are not tenant locators and are unchanged. A path returned by search carries no identity; the caller appends the result's own `scope` and `scopeRef` (`scripts/real-capability-stress.ts` does this).
- **Reasoning chain.** `POST /v1/chain-trace`, `traceChain`, `memongo_chain_trace` and the AI SDK tool require `scope` and `scopeRef`; the trace follows a fact and its premises only inside that tenant, and its leaf events honor expiry.
- **Quarantine list.** `GET /v1/admin/quarantine` (and the client's `listQuarantined`, `memongo_quarantine_list` and the web console) takes `scope` and `scopeRef` and lists only that tenant's review queue. Quarantine rows written without a scope belong to no tenant and are no longer listed.
- **Engine reads and deletes** (no HTTP route of their own) throw the typed error without the full identity: graph reads and `deleteEntity` / `deleteEntityConservative`, entity lookup by name, event reads (`getEventsBySession`, `getEventsByTimeRange`, `getSessionEventsWithBound`, `getUnconsolidatedEvents`), episode reads and status writes (`getEpisodesByIds`, `getEpisodesByTimeRange`, `getEpisodesByType`, `searchEpisodes`, `updateEpisodeStatus`, `hasRecentEpisodeWrite`, `materializeEpisode`) and the session-evidence expiry lookup. The consolidator's best-effort `traceReasoningChain` call, whose result nothing reads, now runs only for a candidate event that carries its own scope and scopeRef; it used to trace by `agentId` alone.

### Lifecycle clauses added

- **Events.** Novelty candidates and their k-NN neighbors, the consolidator batch, the `extractEvent` ownership check and the profile activity window now exclude expired, invalidated and not-yet-valid events. `extractEvent` now runs its ownership check for every caller, so an event that is expired or invalidated is `EventNotInScopeError` even when the caller named no scope.
- **Relations.** Profile relation counts and the discovery what-changed procedure and relation lanes count live, currently valid rows only (a superseded, invalidated or expired edge is history, not a relation of the entity today).

### KB expiry and erasure

- **Expired chunks are excluded.** Both KB fusion branches (`$scoreFusion` and `$rankFusion`) and the hydrated re-check drop a `kb_chunks` row whose `expiresAt` is past. `expiresAt` is not an indexed filter field, so the check runs on the hydrated document after Search; an expired chunk can occupy a candidate slot, so a result may hold fewer rows than `limit`. The documented scopeRef-shared global and tenant KB semantics are unchanged, with no `agentId` restriction added.
- **Erasure closes during Search.** Direct `searchKB` re-checks the erasure gate against its admission token at the return boundary. An erasure that began during the aggregate yields the typed `ErasureGateConflictError`, and the search routes answer `409 ERASURE_IN_PROGRESS` (the read paths already did), with no results and no outcome summary.

### Index health on the T8 reads

- **Discovery.** Each discovery content read checks the section's `*_text` Search index through the request-local snapshot and fails typed `index-stale` or `index-unavailable` (a section failure row per T8; a total failure throws). `hydrateActiveSlate` and `buildDiscoveryProjection` open a request scope. The check names the Search index type, so a text-only read is not refused for an unrelated vector index.
- **Slate and context expansion are not gated.** They read plain `find`s and no Search index, so there is no index to be stale; this is pinned by tests. The brief expected them to read through Search.

## Review fixes R3, R4, R6-R9 (1237)

Fixes for the blocking findings of the final M2 review (ticket #122). R1, R2 and R5 are a separate section.

### R3: conversation recall honors the erasure gate

- **Refused while an erasure runs.** `POST /v1/recall-conversation`, `recallConversation` in the client, `memongo_recall_conversation`, `memongo_recall_messages` and the AI SDK tool of the same name take the erasure admission before they read, as `readFile` and KB search do. While an erasure is in progress for the agent the recall is `409 ERASURE_IN_PROGRESS` (the engine's `ErasureGateConflictError`), for a query recall and for a chronological listing alike. It used to answer with the events the sweep had not reached yet. The refusal comes after the tenant identity check and before the index-health check.
- **Closed during the read.** The recall re-checks the gate against its admission at the return boundary. An erasure that began while the recall ran is the same 409, and the events it read are not returned.
- **Cost.** Each recall now writes the gate's admission (a majority-acknowledged upsert) and runs the fence transaction once, as `readFile` and KB search already do.

### R4: each host proves its own serving definition

- **Index assessment.** Boot, preflight and the per-request index health judge each `statusDetail` host on that host's own proof: the `mainIndex.definition` it reports or, for a host whose comparable generation equals `latestDefinitionVersion`, the listing's `latestDefinition`. A previous host's definition is never reused for another host. A host that proves only a generation, beside a drifted `latestDefinition`, is `drift` (boot repairs it; a request sees `index-stale`) even when another host reports the intended definition. It used to be judged serving on that other host's definition. A host that proves a current generation when the listing carries no `latestDefinition` is `index-metadata-unknown`.
- **Generations must be finite numbers.** A `latestDefinitionVersion.version` or a host `definitionVersion.version` that is NaN, an infinity or any non-number (it used to count as "not comparable" and fall back to a definition) is `index-metadata-unknown`. An absent generation is still "no generation reported".

### R6: configuration refusals no longer echo the rejected value

- **Messages name the setting, not the value.** The refusals for `MEMONGO_QUERY_EMBEDDING_MODEL` / `memory.mongodb.queryEmbeddingModel`, `MEMONGO_CONVERSATION_EVIDENCE_MODE`, `memory.backend`, `MEMONGO_SEARCH_DEFAULT_SCOPE`, `MEMONGO_DEFAULT_SCOPE` and the embedding-pipeline contract check used to repeat the rejected value in the error (for example `memory.mongodb.queryEmbeddingModel "<value>" is not supported`). A value that was a connection string reached the error, the `memory backend resolution failed` log line and the `error` of `getMemorySearchManager`. The messages now say which setting is wrong and what is accepted. The `MEMONGO_DEFAULT_SCOPE` conflict warning no longer prints the legacy `MEMONGO_SEARCH_DEFAULT_SCOPE` value.
- **The manager scrubs what is left.** `getMemorySearchManager` passes a configuration refusal through the boot-safe renderer before it logs it or returns it as `error`, so a URI, host or address in any resolver message becomes `<uri>` or `<host>`. `cause` still holds the original error object.

### R7: a failed KB auto-refresh is a typed failure

- **`sync` rejects.** The KB auto-refresh that runs at the end of `sync` (and so at startup, on a watch event and on `POST /v1/sync`) used to log a rejected import and resolve, and to write the success marker after an import that resolved with `errors`. It now throws `KBRefreshError` (`code: "KB_REFRESH_FAILED"`, `reason` of `import-rejected`, `import-errors` or `marker-write-failed`) carrying the import's `documentsProcessed`, `chunksCreated` and `skipped` counts, a bounded scrubbed sample of its `errors` and the original `cause`. The file sync and the tenant totals are already committed when it throws.
- **The marker never advances on a failure.** The `kb_last_auto_refresh` marker is written only after an import with no errors, so the next cycle re-attempts the whole refresh. A refresh that is due is retried on every sync until it succeeds, where an import with errors used to suppress it for `autoRefreshHours`.
- **Erasure deferral is unchanged.** An erasure conflict at admission or at the marker fence still defers the refresh with a warn line and no error.
- **Startup.** The startup sync's failure is recorded under the `startup-sync` best-effort counter, which now also counts a failed KB refresh. A path `ingestFilesToKB` cannot scan or a file it cannot read is still logged and skipped; it is not an import error. Review fix D2 changed that: it is now an import error.

### R8: typed Search failures reach the routes that run Search underneath

- **`POST /v1/consolidate` and `GET /v1/probes/vector`.** A typed Search failure from the engine (a lane failure, `index-unavailable`, `index-stale`, `index-not-ready` or a budget denial) used to surface as the generic 500 `CONSOLIDATE_FAILED` or `PROBE_VECTOR_FAILED`, which hid a retryable 503 from a client. It now goes through the same outcome and status mapper as the search routes: 503 `SEARCH_LANES_UNAVAILABLE`, 503 `SEARCH_BUDGET_EXHAUSTED` (with `Retry-After` when the denial carries a retry hint) or 500 `SEARCH_LANES_FAILED`, with the bounded `outcomes` row in the body. The client SDK and the MCP tools already read `outcomes` from any error body, so they need no change. The OpenAPI document lists the new 500 and 503 responses on both routes.
- **Unexpected errors stay generic.** An error that is not one of the typed Search errors (by class name and enum reason) keeps the route's own code (`CONSOLIDATE_FAILED`, `PROBE_VECTOR_FAILED`) with a request id and no engine text.
- **`POST /v1/sync`.** A failed KB auto-refresh (R7) is `500 KB_REFRESH_FAILED`. The message names the reason (`import-rejected`, `import-errors` or `marker-write-failed`) and the documents and chunks the import had already committed, and says the refresh marker was not advanced so the next sync retries. It carries no engine message, cause or import error text. Before this fix the same call answered 200 `{ ok: true }` after logging the failure. The file sync and the tenant totals are already committed when it fails. A client that treated every `/v1/sync` 200 as a complete refresh now sees the failure.
- **Audited and unchanged.** The other non-search routes (`/v1/chain-trace`, `/v1/extract`, `/v1/profile`, `/v1/state`, `/v1/status`, `/v1/status/detailed`, `/v1/stats`, the write, lifecycle and admin routes) do not reach a Search runner, so no typed Search failure can arrive there; their route-coded errors are unchanged.

### R9: reasoning chain leaves follow the event lifecycle

- **Leaf events.** `POST /v1/chain-trace`, `traceChain`, `memongo_chain_trace` and the AI SDK tool hydrate each leaf event under the store's full event lifecycle at one clock taken when the trace starts: retained (`expiresAt`), already valid (`validAt`) and not retracted (`invalidAt`). The read used to apply expiry only, so a leaf whose `invalidAt` had passed, or whose `validAt` was still in the future, came back with its body. Such a leaf is now a `gap` node (reason `deleted`, the same row an expired leaf already produced) and `chainComplete` is `false`. The starting fact and its premises are unchanged and now use the same clock.

## Review fixes D2, D3 (1242)

Review 1242 found two gaps left by the R7 and R8 fixes: a configured KB source the refresh could not read was still skipped silently, and a failure after work had committed said nothing about that work. Ticket #122. Rom's rule applies to both: no fallback, fail loudly.

### D2: a configured source the KB refresh cannot read fails the refresh

- **Scan and read failures are import errors.** `ingestFilesToKB` used to log a path it could not scan or a file it could not read and carry on, so a refresh over a missing path, an unreadable directory or an unreadable file completed and wrote the success marker. It now records each one in the import's `errors` (`<path>: KB file scan failed: <message>`, `<path>: KB file read failed: <message>`) and returns the real counts of the documents that did ingest. A source that fails is never a clean empty import.
- **The refresh fails typed.** Those errors take the existing `import-errors` path from R7: `maybeAutoRefreshKB` throws `KBRefreshError`, `sync` rethrows it, `POST /v1/sync` answers 500 `KB_REFRESH_FAILED`, and the `kb_last_auto_refresh` marker does not advance, so the next sync retries the whole refresh. The R7 bullet above that said such a path "is still logged and skipped" no longer holds.
- **Intentional skips stay skips.** An unsupported extension, a symlink and unchanged content are still skipped and are not errors, so a refresh whose only skips are those completes and writes the marker.
- **A missing configured path now fails every sync.** There is no optional-path setting. An operator whose configured KB path is gone sees `KB_REFRESH_FAILED` on each sync until the path returns or the configuration changes (Decision needed 6 in the failure matrix).

### D3: a typed failure after committed work reports what committed

- **One state, three meanings.** An engine failure that comes after a write committed now carries `commitState`: `none` (no data write committed and none is uncertain; a consolidation run's own run-record row is bookkeeping and is not counted, and `commit.runId` names it), `committed` (known committed effects) or `unknown` (at least one write's commit outcome is uncertain, so neither a commit nor a rollback is claimed). `committed` and `unknown` come with a `commit` detail of the work known to be committed. The error keeps its class, name, message, code, status and outcome rows; the report is added to the same error object. An error that already states its own `commitState` keeps it. An error with no `commitState` makes no claim, which is not the same as `none`.
- **Consolidation.** A consolidation run that fails after it claimed the gate (a typed Search failure after an earlier duplicate was pruned, for example) carries `commit: { operation: "consolidate", runId, eventsProcessed, factsPromoted, factsInferred, factsMerged, factsPruned }`: the run identity and the work the run acknowledged before it failed. The state comes from every committed write of the run, graph and quarantine rows included, so `none` is never inferred from zero counters.
- **Sync.** A failed KB refresh runs after the file sync committed. The `KBRefreshError` (and any other error the refresh throws) now carries `commitState: "committed"`, or `"unknown"` when the refresh failed on a write whose commit outcome is uncertain (a marker or import transaction with an unknown commit result), and `commit: { operation: "sync", fileSync: { filesFailed, enumerationComplete }, kbImport?: { documentsProcessed, chunksCreated, skipped } }`. `kbImport` is present only when the import produced those counts; a rejected import has none, and absent means not known, never zero. A failure of the file sync itself carries no state.
- **`POST /v1/sync` and `POST /v1/consolidate`.** Status, code, `outcomes` rows and `Retry-After` are unchanged: `KB_REFRESH_FAILED` stays 500, and the typed Search failures stay 503 `SEARCH_LANES_UNAVAILABLE`, 503 `SEARCH_BUDGET_EXHAUSTED` or 500 `SEARCH_LANES_FAILED`. The body adds `error.commitState` and `error.commit`. The `KB_REFRESH_FAILED` message also says "the file sync committed" when the engine reported it. Both fields are rebuilt at the route from the documented fields only: an unrecognized state is dropped, a malformed or extended detail is dropped or cut to the documented fields, and no message, cause or driver text is forwarded. The generic `SYNC_FAILED`, `CONSOLIDATE_FAILED` and other route-coded 500 and 503 bodies carry the state the same way when the error states one; this also replaces the earlier handling that carried only `commitState: "unknown"`.
- **SDK, MCP and OpenAPI.** `MemongoClientError` gains `commitState` and `commit` (types `MemongoCommitState`, `MemongoSyncCommit`, `MemongoConsolidateCommit` and `MemongoCommitDetail`), parsed strictly and dropped when malformed. The MCP tool error payload and `structuredContent` carry both for `memongo_sync` and `memongo_consolidate`. The shared `ApiError` OpenAPI schema declares `commitState` and a `commit` union by `operation`, and the `/v1/sync` 500 and `/v1/consolidate` 500 and 503 descriptions say so.

### Not changed

- **Residues.** A consolidation run by the background job scheduler has no response to carry the report; the job record keeps the failure text and not the commit report. (Fixed by the lead at merge: a consolidation that completes and then fails on the query-cache invalidation now carries `commitState: "committed"` and the run's counts, and a `marker-write-failed` message says the marker write's outcome is not known instead of claiming it was not advanced.) `committed` can hold with every count zero (the file sync committed, or a consolidation committed a graph, quarantine or spend row that no counter reports). `kbImport` counts are acknowledged work only. An error object that cannot take properties (frozen) cannot carry a report; that is logged. No real MongoDB or Atlas test covers these paths: the tests use the stateful in-memory fake.

## T11 follow-up: failure-matrix test gaps (#121)

Test gaps in the failure matrix (#121). This work adds tests only; no production behavior changed.

### Changed in the failure matrix

- **Decision needed 10 is removed.** `buildContextBundle` now has tests for its episode-summary health gate: an episodes Search index that is STALE or missing is a typed `index-stale` or `index-unavailable` row on the `episode-summary` section, the index is never queried, and the healthy sections survive. The consolidator's reasoning-chain trace is now tested: it carries the candidate event's own `agentId`, `scope` and `scopeRef`, and a candidate without a full tenant is promoted but not traced (E-37, E-41).
- **Decision needed 9 loses H-07 and H-08.** `POST /v1/discovery-projection` and `POST /v1/context-bundle` now have tests that map an `index-stale` and an `index-unavailable` failure to 503 `SEARCH_LANES_UNAVAILABLE` with the failure row in the body. Eighteen rows still read `no test:`.

## M2 final review fixes (review 1237)

### Retry hint on a denied `/v1/search`

- `POST /v1/search` and `POST /v1/search-detailed` now send `Retry-After` on the 503 `SEARCH_BUDGET_EXHAUSTED` that a denied admission produces, computed from the admission's `retryAfterMs`. The status and body are unchanged. The tests that pinned a 200 `degradation` marker for a throttled search used an envelope the engine never emits; they now use the engine's real shape, a failed `budget-denied` row beside the marker.

### No-fallback source guard

- `bun run check-no-fallbacks` follows a RegExp through aliases, later assignments and conditional or `??`/`||` picks, in any declaration order, before it judges a filter value. `const alias = pattern; collection.find({ body: alias })` is now rejected as `regexp-in-query`.

### Test-only cleanup

- `waitForSearchIndexesQueryable` moved out of the engine's production source into `packages/memory-engine/src/test-helpers/search-index-wait.ts`. Only e2e tests call it, and the engine no longer exports it.
- The e2e suite no longer expects the retired `idx_chunks_text` text index or a `$text` search. It now asserts that the chunks collection has no text index.

## Review fixes R1, R2, R5 (1237)

Fixes for the reviewer's blocking findings on #122. No index or collection is dropped, and no failure is relabeled as an empty success.

### R1: one request ledger at every retrieval boundary

- **Discovery, the context bundle and novelty.** `buildDiscoveryProjection`, `buildContextBundle` and `scanNovelty` each run on one request ledger with the configured `searchBudget` limits (12 aggregations and 5 embeds by default). Sibling sections and a nested search share it; the nested search still takes its admission token. A caller that already holds a ledger joins it. Previously each section, and each nested search, charged a ledger of its own or none.
- **An exhausted ledger is typed.** In discovery and the bundle, a section the ledger cannot pay for is a `budget-denied` failure row, as T8 defines. Novelty throws `SearchBudgetDeniedError`, and `POST /v1/novelty-scan` answers 503 `SEARCH_BUDGET_EXHAUSTED` with the row in the body and no `Retry-After`.
- **Novelty reserves every probe first.** Each candidate's k-NN probe is one aggregation and one embed, and the scan reserves all of them before the first one runs. At the default limits, a scan with more than 5 candidates is refused with `budget-reservation`, and no probe runs. Raise `searchBudget.maxEmbeds` (and `maxAggregations`) to scan more candidates in one request; an explicitly lower configured limit is honored.
- **Graph and episode Search are charged.** The graph lane's entity lookups and the episodic lane's episode Search run through the charged executor. Each attempt is one aggregation. Both lanes now retry an index warmup error, and a warmup that never ends is a typed `index-not-ready`; previously the driver error surfaced. The graph lane looks up at most 4 candidate entities and reserves that many aggregations; the episodic lane reserves 1. A multi-pass search whose ledger cannot also fit the graph reservation gets a typed reservation denial on the graph lane. The graph traversal (`$graphLookup`) is not a Search operation and is not charged.

### R2: index health for jobs and write decisions

- **One snapshot per request or job.** Public `scanNovelty` and `consolidate`, each background extraction job and each consolidation job take one request-local index-health snapshot. A job's search-budget row on the job now includes the health checks it made.
- **Every native probe checks its index.** Each check happens before the probe runs, against the snapshot:
  - novelty's k-NN probes check the events vector index;
  - the consolidator's similarity, dedup and prune probes check the structured-memory vector index;
  - its entity Search checks the events text index;
  - the supporting-event Search of a promotion decision checks the events text index.
- **What a failed check does.** An index that is STALE, missing or unreadable fails typed `index-stale` or `index-unavailable` at the `index-health` stage, and no probe runs. A job fails with retry state and keeps its events unacknowledged. A later request or job reads health again and recovers once the index is healthy.

### R5: the health metadata read is bounded

- **Bounded at the client.** The `$listSearchIndexes` read behind a health snapshot carries the driver's `timeoutMS` (5 s) and a local deadline of the same length, so a read that never settles cannot hang the request.
- **Expiry is typed.** A read that misses its bound is `index-unavailable` (`metadata-read-failed`), like any other failed metadata read. Previously the read carried only a server `maxTimeMS`, which does not bound a client that never gets a reply.

### Lead follow-ups at merge

- **Manager creation errors are scrubbed.** A driver or boot error raised while `getMemorySearchManager` creates a manager, and a failure while it closes one, is logged and returned with any URI, host or database removed, as configuration refusals already were.

## Facts are placed by date

- **A late, older statement no longer wins.** A fact extracted from a conversation takes the date of that message. When an older message is processed after a newer one, its value goes to history and the current value stays. Before, the value written last was always current.
- **Direct writes.** The current value is replaced by a later write that has no `validFrom`, or that starts after it. When the current value has a stated start, a write with an earlier start goes to history, also when you meant it as a correction. When the current value has no stated start, a later direct write replaces it, whatever its start, unless the new value has already ended.
- **The approval receipt says so.** Promoting a held statement that is older than the current value returns `historyOnly: true`; `status` is still `promoted`.
- **Limits.** Only one start date is stored per value, so three statements that arrive in an unusual order can leave a middle one current. Two writers without a transaction can store overlapping periods. A read as of a date before the current value started returns nothing, although history holds the older value.

## Fewer facts are stored from conversations

- The built-in patterns, which need no LLM, take facts, preferences, project notes and decisions only from the user's messages. Procedures still come from assistant messages. With an LLM configured, its fact extractor still reads messages of every role.
- A statement stored by the patterns is at most 700 characters. One message can give one statement of each kind, such as a fact and a preference.
- A "remember", "note" or "keep in mind" instruction must open the message, optionally after "please". "Note" and "keep in mind" also need "that", "this" or a colon.
- "Remember to buy milk", "Remember when we met?" and "Do you remember my name?" store nothing.
- A statement ends at a line break (unless the line ends in a colon), at "?", and at "!" when no capital follows.
- "." or "!" also ends it before a capital, or before any letter in a script without capitals. It does not after a title or abbreviation such as "Dr." or "St.", an initial, or a list number. After another capitalized word of up to five letters, such as "Gen." or "Oslo.", only a common sentence opener such as "The" or "I" ends it.
- A stored statement can therefore run past one sentence, or stop short at an abbreviation that is not on the list, such as "ofc.".
- Words such as "war", "crisis", "emergency", "evacuation", "attack", "shelter", "danger", "outage", "incident" or "blocker" no longer store a message as a critical fact.
- Statements stored by an earlier version stay stored. The old critical-word rows no longer appear in the Active Slate or the active-critical search lane; other searches can still return them.

## Startup and indexes

- An index drop that fails for any reason other than a missing index now fails boot.
- A database whose `idx_memory_quarantine_ttl_pending` index has the older filter gets `idx_memory_quarantine_ttl_pending_v2` instead. Rolling back then needs one step: see [Rolling back](docs/platform/self-host.md#rolling-back-to-the-prior-binary).
- On a volume from an older local image, search indexes are rebuilt once after the image upgrade, and the feature compatibility version stays at 8.3 until you raise it.

## The context bundle delivers the evidence search found

A bundle with a query changes. A wake-up bundle is unchanged, at 250 tokens. A bundle without a query keeps the 450 default and its section rules.

- **Budget.** The default for a query is 4,000 estimated tokens (was 450), so a caller that sets no budget now injects up to about nine times more text. The cap for any explicit budget is 16,000 (was 4,000).
- **Evidence is admitted first.** The other sections together keep at most a quarter of the budget when evidence needs the room, and take whatever evidence leaves. Before, the Active Slate was admitted first and could use the whole budget.
- **Question-and-answer pairs, in every scope.** A conversation hit comes with the reply that follows a user turn, or the user turn before an assistant turn. Before, only session scope added neighbors, one on each side.
- **A new section title.** Conversation turns are in `Conversation Evidence` (kind `query-evidence`), in full and oldest first. `Direct Evidence` and `Derived Insights` hold the other evidence. Evidence text is no longer cut at 700 characters.
- **No turn twice.** A turn shown as evidence is not repeated by another section, and a section left with nothing is omitted. `recent-events` can therefore be absent from `sectionsIncluded`.
- **No heading without items.** A query bundle omits a section none of whose items fit.
- **A single item larger than the budget is skipped**, not cut.
- **Small budgets.** Pairs are complete, so a budget near 2,000 tokens holds only a few turns and can miss evidence that 8 shortened items held. The default is 4,000.
- **More is searched than before.** A query bundle searches 50 candidates (4 before 4.0, 20 up to 4.1.0) and shows as many as the budget holds.
- **`maxEvidenceItems`** caps the search hits shown, at most 50 (was 8); 50 are searched whatever it is. A hit's partner does not count against it.
- **Trust summary and hit totals** count hits, not their partners.
- **Middleware.** `withMemongo` and `createOpenAIMiddleware` accept `tokenBudget`.

## 4.0 changes

Every section from here to the end of the file is new in 4.0. The sections from "Upgrading to M2" down to here describe 3.0.

## Without an LLM, only "remember" instructions are stored

- Automatic extraction without an LLM stores one thing: the statement of a "remember", "note" or "keep in mind" instruction in a user message, as a fact. This replaces what "Fewer facts are stored from conversations" says about patterns and procedures.
- "I prefer tea", "We decided to use Bun" and "Project: Memongo" no longer store anything. The preference, project and decision patterns are removed.
- Assistant lists no longer become procedures. Write procedures with `writeProcedure`, `/v1/write-procedure` or `memongo_write_procedure`.
- Unchanged: facts and procedures written through the API or the tools, the optional LLM fact extraction, and rows already stored.
- Consolidation follows the same rule: see the next section.
- Extraction job metadata no longer carries `proceduresCreated`, and the `procedures` projection in status records no new runs.
- **Limit.** Only the removed extraction marked an agent as having procedures. For a new agent, the follow-up procedure search after a sparse result no longer runs. The exact name or trigger match still does.

## Consolidation takes no fact from a message

- Consolidation (`POST /v1/consolidate`, and by default every 6 hours) stores no fact from a message, with or without a language model. The eight patterns that turned "I like ...", "should ..." or "we decided ..." into facts are removed. The extraction job behind each saved message is the one that asks the model for facts, and it stores a model fact only when it is repeated.
- Without that step, consolidation no longer resolves contradictions, compares a new statement with stored ones, or filters statements. The extraction job checks contradictions for the facts it stores.
- Unchanged: injection screening and quarantine, event acknowledgement, inference from stored facts, deduplication, pruning, expiry and the profile.
- **Removed setting.** `resolveContradictions` is gone from `POST /v1/consolidate`, `memongo_consolidate`, the client, the bridge and the engine options. The HTTP API and the MCP server ignore it if it is still sent.
- **Kept for the contract.** `factsPromoted` and `conflictsResolved` stay in the response and are always 0. `candidates` still lists the scored events, and `minCombinedScore` now decides only which events are screened.
- **Cost.** Consolidation makes no extraction call and no similarity probe for messages.
- **No second entity extraction.** Consolidation writes no entity or relation, and no projection run for them: the extraction job behind each saved message does. `mentionCount` was raised twice only for an entity with more than 200 newer source events, and no longer is. The `entity-extraction` telemetry operation now comes from the sync repair pass only. If a job failed, run it again with `POST /v1/extract` and the `eventId` (`memongo_extract`); consolidation no longer fills the gap, nor the graph of events that got no job. Status shows a late or dead job (see "Status reads the extraction jobs").
- **Not covered.** A message saved while no model was configured, or with `MEMONGO_EXTRACTION_LLM=off`, is not read by a model later. Events that `backfillEventsFromChunks` (`@memongo/memory-engine/internal`) creates get no extraction job.
- Promoting a quarantined text that has no stored entry writes the text verbatim as a `fact`. Before, it needed a pattern match and failed without one.
- **Existing installations.** Facts already stored stay, including those the patterns created. Remove the ones you do not want with the usual delete or invalidate calls.

## Facts and procedures show when they became true

- The date shown for a fact or procedure is `validFrom` when it has one, else the write date as before: `timestamp` in search results, and the dates in the context bundle, the Active Slate and discovery projections.
- Profile items also return `validFrom`. Their `updatedAt` is unchanged.
- Ordering, ranking, trust and time-range filtering still use the write date. A time-range search can therefore return a fact whose shown date is outside the range.
## Conversation evidence is packed hits first, on compact lines

A query bundle changes how it fills the budget with conversation turns, and every bundle changes how it writes a turn. The default budget and the share of the other sections are unchanged.

- **A larger budget only adds.** Turns are packed in one order that does not depend on the budget, up to the first that does not fit. Each turn takes the earlier of two places: its place in search order, or its place by rank times length. So a long answer ranked high still comes in, and many short turns are not pushed out by it. For the same search result, a turn shown in full stays in full at every budget at least a third larger, and at every larger one when nothing but evidence is in the bundle. Before, a long hit that did not fit a small budget could fit a larger one and displace several short hits.
- **The room left is filled.** After the first turn that does not fit, the remaining hits fill the room, cut to 400 characters. These are not promised at a larger budget.
- **Hits before replies.** The reply to a user hit ranks after all hits. A reply that does not fit is left out and its user turn stays. Before, each hit brought its reply before the next hit was considered.
- **`maxEvidenceItems` counts search positions.** It takes the first that many hits. Before, it counted the hits that fitted.
- **No reply without its question.** An assistant hit is shown only together with the user turn it answers: the nearest user turn before it in the session, so a second or third assistant message comes with that turn too. It was shown alone when the two did not fit; now both are left out.
- **No reply under another question.** The question is looked for among the 8 turns before the reply. A reply is shown alone when none of those is a user turn, when the nearest user turn is expired, invalid or not yet valid, when a user turn from another write shares the timestamp of either, when it has no session, or when the read fails (`metadata.failures` reports it). A user hit takes its reply from the 8 turns after it, never past another user turn, hidden or not, and not when their timestamps leave the order open.
- **Turns that share a time keep the order they were sent in.** This holds for the messages of one `POST /v1/write-events` or import call, with or without timestamps, in evidence, neighbors, recent events, the Active Slate, consolidation and the forget report. A batch write stores `batch: { id, at }` on each event for it; the timestamp stays as sent. Question and reply from one batch are paired although their times are equal. In an import, put a whole conversation in one record: turns in different records are not paired. Rows from 3.0.2 are shown in the order they were stored, but are not paired when their times are equal. A turn missing from inside a batch leaves its reply alone; so does a batch resent after a partial failure. A turn written on its own, or last in its batch, leaves no trace when it is deleted: a later reply can then appear under the question before it. Before, turns of one time were ordered by their random event id, so an imported conversation came back shuffled.
- **A long question is cut, not its reply.** A question over 400 characters comes in cut to its first 400 characters, with its reply in full, when the reply takes no more room than the cut saves. When the question is itself a hit, its full text comes directly after its exchange; otherwise after everything else. A cut line carries `{cut}` and its item `metadata.cut: true`.
- **One compact line per turn** in `Conversation Evidence`, and for the turns in the Active Slate and recent events, wake-up and query-less bundles included:

  ```text
  - [user] [2026-03-02 09:00] "User: I live in Haifa and work as a nurse." ("events/<event id>")
  ```

  The event path is the only id (the `event:<id>`, `"user event"` and `"user anchor"` titles are gone). The time is UTC to the minute. `{trust:medium}` or `{trust:low}` appears before the id; `{trust:high}` is no longer written for a turn. `sections[]` still carries each item's title, full timestamp and trust. An Active Slate anchor now carries its `role`, so its line says `[user]` or `[agent]` where it said `[unattributed]`. Lines that are not turns, turns with no recorded author and discovery projection lines are unchanged.

## Search reads four kinds and orders them on one score

- **All four, every time.** A search reads conversation turns, facts, procedures and documents in parallel, within the caller's scope and source filters. The keyword planner no longer chooses among them, and no longer narrows facts by type or documents by source or category. `structuredScope` and `referenceScope` still apply.
- **One score.** Turns and documents score `v + 0.25 × (1 − v) × t / (t + m)`, where `v` is the raw vector similarity (0.5 when only text found the item), `t` the text score and `m` the text score three unique words would earn: `m = 3 × ln(1 + (N − 0.5) / 1.5) / 2.2` for the `N` documents of the collection, all tenants counted, so about 5.7 for 100, 9.8 for 2,000 and 12.3 for 12,000. Up to 4.1.0 `m` was 2, so common words earned almost the whole bonus. Facts and procedures keep their raw vector similarity; when only text search found them they score `0.5 + 0.125 × t / (t + m)`. Rank fusion across lanes, the heuristic re-rank, the keyword, date, entity and quote boosts, and the second read for high-salience facts are gone.
- **Turns keep their places.** At most 3 of the top 10 results are not conversation turns. The others follow, so a request for one kind, or a memory with few turns, is still filled. Because of this the list is not always in score order.
- **`searchDetailed` still re-orders.** Its duplicate and trust re-rank runs after this order, and the cap is applied again afterward. A hit found by two passes keeps its higher score.
- **Graph and episodes only when named.** A request reads them when it lists `graph` or `episodic` in `sourcePreference`, or uses a recipe that does (`temporal`), and a follow-up pass does not add them on its own. Plain `search()` and `/v1/search` take no source preference, so they no longer return them.
- **Hits with no similarity score.** Recent-event, graph, episode and conversation-evidence hits are scaled to at most 0.5, so they follow the measured hits.
- **What you ask for appears.** You ask for such a lane by naming graph or episodes in `sourcePreference` (or using a recipe that does), by a time range, stated or read from the query (recent events), or by `needExactEvidence` (any of them that ran, and conversation evidence). When none of its hits is in the results, its best hit takes a place: one lane at a time, then second and third hits while places are left, up to 3, a third of `maxResults` when that is smaller and at least one, but never the only place. The results are cut from the end to make room, keeping the first result and then a served hit of each lane already there; the added hits come last and do not count against the cap of 3 non-turns. A search that asks for none of this is unchanged.
- **Score range and `minScore`.** Merged scores are now mostly between 0.5 and 1. Before, a search over several lanes returned rank scores near 0.02 to 0.05, so the relevance report called it degraded (top score under 0.2); it no longer does. The defaults (0.01 for `search()`, 0.1 for `searchDetailed`) filtered nothing before and filter nothing now. A `minScore` you set now applies to the new scale for turns; retune it. It applies to scored kinds, not to a hit with no similarity score that the request asked for.
- **`rankFusion` is unchanged.** With `fusionMethod: "rankFusion"`, turns and documents keep rank-based scores, which do not compare with the similarity of facts and procedures.
- **Backstops.** `backstop:hybrid` and `backstop:procedural` are gone. `backstop:procedural-exact` stays. `allowHybridBackstop` left `SearchConfig`, `resolvedSearchConfig` and the MCP tool schema; the HTTP API still accepts it and ignores it, so a request that sends it gets the same answer.
- **No constraint that chooses nothing.** A plan no longer carries `constraints.structured` or `constraints.kb`, so `planConstraints` in relevance explain and `metadata.plan.constraints` no longer list them. Their reasons in `reasoning` are now "structured-memory keywords detected" and "documentation keywords detected". The words still raise those path scores.
- **Unused search code is gone.** The engine no longer exports `rerankResults` or `RerankWeights`, the lane names `backstop:hybrid` and `backstop:procedural` left the `SearchLane` type, and `search()` and `searchDetailed()` no longer take an operation run context, which no search read. `buildMemorySearchRequestSignature`, left over from request coalescing, and its helper `sortObject` are gone from the internal entry point.
- **Cost.** A search makes four reads and four query embeddings, five with the conversation-evidence lane, against a limit of five per request (`memory.mongodb.searchBudget.maxEmbeds`).

## Retrieval modes that only the benchmark used are gone

No product path wrote the documents these modes read, or switched them on, unless one of the settings below was set.

- **Removed modes.** Session chunks (`hybrid:session_chunks`, the `session_chunks_text` and `session_chunks_vector` Search indexes), the evidence mirror (`hybrid:memory_evidence`, `memory_evidence_text` and `memory_evidence_vector`), user-fact and preference evidence documents, the LLM userfact and QA documents, query decomposition, query rewriting, session turn recall, the conversation-window projector and benchmark turn precision (`turn-precision`). Their `not-applicable` rows no longer appear in `metadata.laneOutcomes`.
- **Environment variables that no longer do anything.** `MEMONGO_SESSION_EVIDENCE_MODE`, `MEMONGO_EVIDENCE_MIRROR_MODE`, `MEMONGO_USERFACT_EVIDENCE_MODE`, `MEMONGO_PREFERENCE_EVIDENCE_MODE`, `MEMONGO_LLM_ENRICHMENT_MODE`, `MEMONGO_LLM_ENRICHMENT_STRICT`, `MEMONGO_ENRICHMENT_CONCURRENCY`, `MEMONGO_QUERY_DECOMPOSITION_MODE`, `MEMONGO_SESSION_TURN_RECALL` and `MEMONGO_BENCHMARK_TURN_PRECISION_MODE`. Nothing warns when one is still set.
- **Config that now fails boot.** `memory.mongodb.queryRewriting.enabled: true` is `config-removed`. `queryRewritten` stays in responses and is always `false`.
- **Engine API.** `search()` no longer takes `sessionTurnRecall`, and the internal entry point no longer exports the removed modules.
- **Your data stays.** Nothing drops a collection. Erasure and forget still sweep `session_chunks`, `memory_evidence` and `query_cache`.
- **Indexes you can drop.** An existing database keeps them and boot does not require them. Each costs memory until you drop it; with your collection prefix:

  ```js
  db.getCollection("<prefix>session_chunks").dropSearchIndex("<prefix>session_chunks_text")
  db.getCollection("<prefix>session_chunks").dropSearchIndex("<prefix>session_chunks_vector")
  db.getCollection("<prefix>memory_evidence").dropSearchIndex("<prefix>memory_evidence_text")
  db.getCollection("<prefix>memory_evidence").dropSearchIndex("<prefix>memory_evidence_vector")
  ```

- **`query_cache`.** Boot no longer creates the collection or its TTL index. Writes still delete rows an older release left, and an existing TTL index still expires them.
- **Migrating to a shared prefix.** The script refuses a collection with a TTL index, on the source or the target, and exits nonzero. 3.0.2 puts such an index on `events`, `chunks`, `structured_mem`, `memory_mutations`, `memory_jobs` and `memory_cost_ledger`. Follow the [shared-prefix migration guide](apps/docs/guides/mongodb-shared-prefix-migration.mdx): it pauses the TTL indexes, runs the script and restores them, so those collections move. 4.0 creates no shared `session_chunks`, `query_cache` or `memory_evidence` collection and does not search them. Drop the per-agent ones after your backup and before the dry run, because the guide stops on a missing target.
- **Benchmark.** One path: ordinary ingest, then the product's search or bundle. The `diagnostic` execution profile, the `raw-session` retrieval lane, fast ingest (`MEMONGO_BENCHMARK_FAST_INGEST`, `MEMONGO_BENCHMARK_FAST_INGEST_BATCH_SIZE`, `MEMONGO_BENCHMARK_RETRIEVAL_LANE`), the `+recall` arm modifier and the scoped `relevanceExplain` search of a case with `sourceScope` are gone. Manifests are now coverage `b02-keyed-v12`, so earlier runs do not resume. `MEMONGO_BENCHMARK_SEARCH_INDEX_PROFILE=raw-session` (or `raw_session`, `session`) is now ignored, so boot on such a database creates the full set of Search indexes.

## The question date, round partners and the temporal-coverage lane are gone

The HTTP API, MCP and the client could not send any of the three. Their searches return the same results from the same database queries. The one difference: `outcomes` and `metadata.laneOutcomes` no longer carry the `temporal-coverage` row, which was always `not-applicable` for them.

For people who embed `@memongo/memory-engine`:

- **`questionDate`** (option of `search()` and `relevanceExplain()`) ran a search as of that date. It set the clock for time presets, the raw window and validity, capped the conversation-evidence and round-partner events at that date, ranked evidence nearer to it higher, and let time-worded queries start the conversation-evidence and temporal-coverage lanes. Searches now run on the current time.
- **`includeRoundPartner`** (option of `search()`) added the other turn of a turn's round as `roundPartner`, or the reason as `roundPartnerMissing`. Both fields, the types `MemoryRoundPartner` and `MemoryRoundPartnerMissingReason` and the lane `round-partner` are gone.
- **`MEMONGO_TEMPORAL_COVERAGE_MODE`** (or `MEMONGO_BENCHMARK_TEMPORAL_COVERAGE_MODE`) set to `enabled` added a lane that, with a `questionDate`, returned more turns of the sessions it hit and a timeline of them. Nothing warns when it is still set.
- **Benchmark.** It searches with what an HTTP caller can send. A custom-v3 to custom-v5 reader unit is one turn or passage, not a round, so compare no numbers with earlier runs.

## A `userId` means that user's memory

A `userId` without an explicit scope or ref now means scope `user`, ref `user:<userId>`, through the HTTP API, `@memongo/client`, MCP, the tools and the middleware. A session id stays a label. Nothing is moved or merged.

- **HTTP API.** `userId` is read on every route that reads a scope, in batch items and in structured or procedure entries, and a key is checked against the address it means. It answers 400 when the id is blank, `null` or not an exact integer, when it contradicts the scope or ref (`containerTag` counts as a ref), when two ids differ, when a lifecycle handle belongs to another agent than the request's (or the server's default), or when the route has no scope (status, erasure, self edit, `read-file`, jobs and the other admin routes). One batch item that contradicts it, by its own `userId`, scope, ref or `containerTag`, rejects the whole batch and nothing is written.
- **A shared scope stays shared.** With an explicit `scope` of `session`, `agent`, `workspace`, `tenant` or `global`, the `userId` is only a label.
- **Client.** Scoped calls take `userId`. `new MemongoClient({ userId })` pins one user: a call naming another user, any agent, a shared scope or another ref is refused before it is sent, as are calls no scope can limit (self edit, erasure, sync, jobs, traces, quarantine promotion) and conversation import, which reads a shared workspace file. A `userId` key set to `undefined` throws. Lifecycle calls with a `userId` send it, so their handle must be of the server's default agent; an application with its own `agentId` leaves `userId` out of them. A refusal throws `UserIdentityError`, also with `silent`. `@memongo/lib` is now a runtime dependency. `scope` and `scopeRef` are optional in the recall, chain trace and quarantine list types.
- **MCP and tools.** `MEMONGO_USER_ID` and `createMemongoTools(client, { userId })` pin the user. A pinned model is offered no `agentId`, `scope` or `scopeRef`. A blank value fails at startup. An unpinned MCP server or tool set refuses a `userId` argument. The JSON schema a model is sent for the unpinned tools is unchanged, but their `inputSchema` is now a zod preprocess around the object or union, no longer a `ZodObject`: code that reads `.shape` or calls `.extend` or `.omit` on it breaks. Nothing else in this repository does (the Pi extension imports only `@memongo/tools/memory-context`, MCP declares its own schemas, and no guide or example reads it). Pinned tools keep `ZodObject`.
- **Middleware.** A `userId` without an `agentId` keeps its address (the user id is the agent id) and warns once. The user id `main` is refused there. A blank, `null` or unusable `userId` sends nothing, and so does a `userId` key set to `undefined`, in the options or in `providerOptions.memongo`; before, it meant no user. This is the usual `userId: session.user?.id` for a visitor who is not logged in: leave the key out (`...(id ? { userId: id } : {})`), which means no user and so the memory the other options name, or give the visitor an id of their own. Beside a `userId`, user scope takes only `user:<userId>`, and `user:<someone else>` is refused under any scope; before, an explicit ref won. Other refs under other scopes are kept. A refusal warns once per reason when there is no `onError`.
- **Mixed versions.** A 3.x client drops `userId` before sending, so a 4.0 server cannot refuse it: upgrade the client. A 3.x server does not check a handle's agent.

**Who loses sight of which rows**

- **A caller that sent `userId` over HTTP** had it ignored: the rows are in the agent's shared memory, or in `session:<id>`. Reads that keep sending `userId` no longer see them. Read them with the scope and ref they were written under and no `userId`. They were shared by every user, so decide yourself which belong to whom.
- **A structured or procedure entry with `userId` and no scope** was stored in agent scope. Writing the same key again creates a row in the user's scope and leaves the old one.
- **Shared rows other than documents.** A `userId` request does not see them. The agent's documents it can read when its key allows it (next section).
- **A pinned client, tool set or MCP server** changes only the memory of `user:<userId>`. It reads that memory, plus the agent's documents if its key allows them (next section). It reads no other memory outside `user:<userId>`, even what the same application wrote before it pinned.

## User and session searches find the agent's documents

- A search, detailed search, context bundle with a query, and document search (`/v1/search-kb`) in `user` or `session` scope read documents of the caller's ref and of the same agent's `agent:<agentId>` ref. Store a handbook once for the agent, not once per user.
- Over HTTP, the admin key and the explicitly unauthenticated server get this. A scoped key gets it only if its policy would let it ask for `agent:<agentId>` itself: the ref is in `scopeRefs`, and `agent` is in `scopes` when the policy lists scopes. A request that names no `agentId` means the server's default agent (`MEMONGO_AGENT_ID`, else `main`). A key limited to `user:dana` does not get it, and a key with `agentIds` must still name one.
- A direct engine or bridge caller passes `kbAgentRefAllowed: true`. Without it, only the caller's ref is read.
- A result from the agent's documents has `provenance.scope` and `provenance.scopeRef`; its context bundle item has `scope` and `scopeRef`. The agent's documents compete with the caller's own for the same `maxResults`.
- A text stored under both refs appears once, as the caller's own. Different texts at one path both appear.
- A detailed search with `conversationScope` returns no documents, in any scope.
- Turns, facts, procedures, episodes and graph are unchanged, as are the other scopes, a document search that names no `scope`, relevance explain, and writing, listing, updating and deleting documents.

## Forget and retract

Two new operations, in the bridge, over HTTP (`POST /v1/forget`, `POST /v1/retract`), in `@memongo/client`, MCP and `@memongo/tools`. Nothing changes until you call them.

- **Retract** marks a message, fact or procedure as no longer true. It stops being read and its history stays. Only the ids you name change: summaries and graph rows made from a retracted message stay.
- **Forget** deletes for good, in two calls. Without a token nothing is deleted and the answer is a preview. The same ids with the preview's token delete them and what the preview marked as going with them. If something changed in between, the call answers 409 and `error.ids` holds the ids to preview again (`ids` on the client's error).
- **What goes with a message.** Every fact, procedure, summary and pending entry built from it, whole and with its history, even when other messages support it too, and every fact inferred from one of those, and so on. The preview shows each one (without its text: a pending entry, which only reviewers may read, and a fact or procedure that had already ended), and those other messages stay. People and things in the graph that other messages also mention keep only their name, type and links.
- **Which to use.** `/v1/lifecycle/delete` ends one fact or procedure you hold a stable handle for, `/v1/retract` does the same by the ids search shows and also takes messages, and `/v1/forget` erases.
- **Ids.** Pass them as search results and context lines show them: `events/…`, `event:…`, `structured:type:key`, `procedure:…` (with or without `?scope=…`), and for forget also `quarantine:…` and `episode:…`. A write returns the bare event id: put `events/` in front of it. Documents (`kb:`), `conversation:` locators, graph ids (`relation:`, `entity:`), `session_chunks/`, `temporal-coverage/` and memory files are refused with a 400, and nothing in that call changes. At most 100 ids.
- **Owner.** A call acts in one scope and ref. Without a scope it uses `MEMONGO_DEFAULT_SCOPE`, else `agent`, and derives the ref as a write that names none does. A named session or workspace scope needs `scopeRef`, and user and tenant scope always do: without it the call answers 400. An id of another scope is listed as `missing`. A pinned client, tool set or MCP server reaches only its user's memory.
- **MCP** offers `memongo_retract` by default and `memongo_forget` only with `MEMONGO_MCP_ALLOW_FORGET=1`: one agent can make both calls, so a preview protects nobody from it. **Tools** have forget only with `allowForget: true`. MCP tools now carry annotations (read only, destructive, idempotent).
- **The middleware can refuse a repeated sentence.** This applied from 4.0 to 4.6, for calls without a `requestId`. It no longer does: see [4.7 changes](#47-changes).
- **Limits of forget.** A fact can come back while the message it came from stays, so forget the message too (see `related`). Documents and memory files are not checked; remove the text at its source. Backups and files on disk are not touched. Copies that could not be settled are listed in `unverified`. An inference stored by an earlier version can carry a citation that matches no fact, and then stays: such rows are in `structured_mem` with `provenance.origin: "llm-inference"`, their citations in `provenance.derivedFrom`. A value that revision retention and the audit TTL have both removed can no longer be matched, so an inference from it stays. An entity keeps its last 200 source messages, so an alias given by an older one can stay. `relevance_runs`, `relevance_artifacts` and `relevance_regressions` carry no scope and can hold query text in raw mode: forget does not cover them.

## A saved message commits in one transaction

`writeConversationEvent` commits the message, its search chunk, its extraction job and its run rows together. The batch write does the same for its events.

- **A write that fails leaves nothing behind.** Before, a failed chunk write left the message stored without its chunk, answered `chunkCreated: false`, and the repair pass added the chunk later. Now the write fails and nothing is stored. Retry it; with an idempotency key the retry stores it once.
- **A failed run row, lane count or indexing cost row fails the write too.** Before, the message stayed and the row was lost.
- **A batch with a failing chunk, job or run row** reports every event of that attempt as `WRITE_ERROR` and stores none of them. The ingest run is still recorded after the commit, and its failure does not fail the batch.
- **A new extraction job is claimable as soon as it is committed.** New writes set no `stagedAt` on the job and no `extractionJobPendingAt` on the event. The repair pass still releases what an older version staged. Status reads the jobs, not that marker.
- **Internal entry point.** `clearEventExtractionJobPendingBatch` is gone: writes no longer set the marker it cleared.
- **`projection_runs`.** A write records an `ok` chunks run only. `failed` chunks runs come from the repair pass.
- **Telemetry.** Nothing written in a transaction adds telemetry any more, so writes and discovery projections add no `projection-run` document to `memory_telemetry`: a retained time-series sink refuses writes inside a transaction. The `projection_runs` row holds the same figures.
- **A search barrier** can no longer report `projection-failed` for a new write, only for the replay of a message stored without its chunk.

## Extraction jobs run in groups

When no extraction model is configured (the default, or `MEMONGO_EXTRACTION_LLM=off`), the worker claims up to 20 due extraction jobs of one agent and commits their graph rows, derived memory and completion in one transaction. Stored rows match those of jobs run one by one in claim order, except where transactions are counted: a job's `effectFenceSerial` is 1 in a group and 3 alone, and the write gate's `serial` grows once per group.

- **One transaction takes at most 64 KiB of message text.** Twenty messages of 3 KB commit together; more text starts another transaction, in claim order, and a larger message runs alone.
- **A job that waits alone runs at once.** Nothing waits for a group to fill.
- **A group that fails stores nothing**, and its jobs then run one by one, so one bad message does not hold back the others. A job on its second or later attempt always runs alone.
- **One group of an agent at a time** in one process. Groups of different agents run side by side.
- **`MEMONGO_JOB_WORKER_CONCURRENCY`** (default 3) has no effect without a model. With a model configured, jobs run as before: each in its own transactions, that many side by side, because a job there reads what earlier jobs stored (duplicate facts, contradictions, typed relations).
- **A live write of the same agent** can wait until a group commits. A group makes its database calls one after another (about 230 for 20 short messages), so the wait grows with the distance to the database: about 2.3 s at 10 ms per call.
- **A stopped worker** starts no further group or job. Jobs it claimed and did not start go back to `pending`, claimable at once, with that attempt not counted. If handing them back fails, or the process dies instead, they are claimed again when their 60 s lease expires and the attempt counts.

## Status reads the extraction jobs

- **Lag.** For `entities`, `relations`, `structured-promotion` and `procedures` it is the age of the oldest extraction job not completed, counted from when the job was created, not from the date of the message. A message an older version saved that still waits for its job counts from when the job was owed.
- **Dead jobs.** One makes those four lanes `derived-product-unavailable` (overall `degraded`) at any age, until you run it again with `POST /v1/extract` or its message is forgotten, expired or invalidated. A message the model refuses fails again on every rerun: forget it, or rerun it with `MEMONGO_EXTRACTION_LLM=off`. An installation that already holds dead jobs reads `degraded` after the upgrade.
- **Run rows.** A `failed` row no longer decides these lanes, so one an older version left cannot hold an idle agent `degraded`.
- A consolidation job's `outputCount` counts the facts it inferred.
