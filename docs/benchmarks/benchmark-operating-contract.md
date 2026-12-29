# Memongo benchmark operating contract

Memongo benchmark work has one rule: **numbers are product claims only when the
run proves the product path being claimed**. Internal diagnostics are valuable,
but they must not be presented as official benchmark wins.

## Benchmark lanes

| Lane                           | Purpose                                                 | Required trigger                                                                          | Publishable?                                                                     |
| ------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Official retrieval             | LongMemEval / LoCoMo retrieval quality                  | release candidate, retrieval algorithm changes, benchmark corpus changes                  | Yes, when dataset, build, MongoDB topology, embeddings, and command are recorded |
| Diagnostic retrieval           | Fast regression signal over legacy or custom query sets | every retrieval/search/scoring change                                                     | No, unless labeled as non-comparable diagnostics                                 |
| Conversation recall regression | Protect user-visible recall behavior                    | conversation recall, event schema, session/time filter, citation, or recall-plane changes | No, regression gate only                                                         |
| Query governance               | Surface candidate MongoDB query-shape settings          | benchmark or operator-trace review                                                        | Advisory only                                                                    |
| Proof pack                     | Confirm build, tests, and live smoke readiness          | release candidate                                                                         | Yes, as release evidence                                                         |

## Required commands

Use the narrowest relevant lane while developing, then run the full gate before
release.

```bash
bun run check-types
bun run test
bun run build
```

Run `bun run build` after source edits and before starting a local API-backed
canary. The API loads workspace packages through their built `dist` entrypoints,
so a stale build can hide or invent benchmark behavior.

The benchmark's `executableDigest` binds tracked executable source at HEAD and
the workspace build bytes observed on disk at admission: the complete `dist`
tree and `package.json` of every `@memongo/*` package imported by name in the
benchmark's source graph (walked from `scripts/run-benchmark.ts` through
relative static and literal dynamic imports) or by those packages' `dist`
files. Files are parsed with the installed TypeScript compiler, not matched
by pattern, so comments and escapes cannot hide an import. Each import is resolved from its own file's directory with fresh
filesystem reads, so nested copies are covered separately. Every source file the
walk reaches is also inventoried under `build.sourceGraph` by repository-relative
path, content sha256 and Git status (`clean`, `modified` or `untracked`, which
includes ignored files) and bound into the digest, whether or not it lies under
the tracked executable pathspecs. Editing any reached file therefore refuses
resume. A reached file that is not `clean` marks the source dirty, so the
evidence-completeness gate refuses publication; a tracked, unmodified file
outside the pathspecs, such as one at the repository root, stays publishable
because HEAD and the inventory identify it. A reached file whose real path
differs from its walked path, through a file or directory link, refuses
identity. The report lists
each package under `build.workspaceBuild` with `relation: "not-verified"`. The
digest records which bytes were on disk when the run was admitted, after the
benchmark's modules had already loaded. It does not prove that those bytes
are the ones loaded or cached in memory, that they were built from the
tracked source, or that they stayed unchanged afterward. It also does not
cover third-party installed packages or the runtime binary. Identity is
refused, not degraded, when any of these hold:

- a walked source or `dist` file does not parse, imports or requires a
  computed name, or (under Bun) contains an import the runtime's own scanner
  finds but the parse does not;
- a relative source import does not resolve to repository source;
- a package does not resolve, or resolves outside the repository;
- under Bun, the running resolver answers differently, for example through
  tsconfig `paths` or a lookup cached before the layout changed;
- a package uses an export condition other than `types`/`default`, or has an
  entry outside `dist`;
- `dist` is missing or unreadable, or contains links, special files or
  `node_modules`.

Checkpoints written before this change carry a digest without build bytes. It
cannot match a current digest, so they are historical only and refused for
resume. A rebuild that produces byte-identical output keeps the digest.

For benchmark-specific work, include the focused engine/API tests that cover the
touched lane. At minimum:

```bash
bunx vitest run scripts/benchmark/mongodb-benchmark-runner.test.ts
bunx vitest run packages/memory-engine/src/mongodb-manager.test.ts
bunx vitest run scripts/benchmark/mongodb-conversation-recall-benchmark.test.ts
```

## Bundle mode (`--bundle`)

The reader gets exactly `rendered` from the default context-bundle call; a plain
vector search over the same turns is a second arm under the same token budget.
Each run loads through the normal run, keeping the data, then asks both arms:

```bash
bun run benchmark --bundle --questions benchmarks/data/longmemeval_b2_frozen50_dataset.json
```

- `--search-only` loads nothing and reuses kept data; a question whose data is
  missing or partial stops the run. The context-bundle call itself still records
  its recall trace and read telemetry.
- `--token-budget N` sets the bundle call's budget.
- Reader and judge use `MEMONGO_BENCHMARK_ANSWER_*` and
  `MEMONGO_BENCHMARK_JUDGE_*` (Gemini through its OpenAI-compatible URL).
- One row per question and arm (text, tokens, answer, judge reply) is saved as
  `*.bundle-<time>.jsonl` beside the checkpoint. Bundle runs are not
  official results; publish them only with their baselines, models and limits.

## Report envelope

Every standalone benchmark run through `bun run benchmark` includes a
`benchmarkReport` envelope with:

- `generatedAt`
- `build` identity from environment when available
- `corpus` identity and counts
- `metrics.internal`
- optional `metrics.official`
- `releaseGates`
- `warnings`
- `degradations`
- `scenarioCleanup` when the run used isolated scenario agents

### Latency denominators

Two latency figures are reported, each naming its denominator and sample count:

- `metrics.internal.p95LatencyMs` and `metrics.internal.scoredLatency` cover
  scored cases only (`denominator: "scored-cases"`).
- `latency` covers every attempted case of the gate pass, including failed
  ones (`denominator: "all-attempts"`).

Each case's latency is elapsed wall time for its search, including any
retries inside that call. Percentiles use nearest rank. Below 20 samples the
p95 is the sample maximum, so it is marked `p95Basis: "sample-maximum"` and
the CLI prints it as descriptive only. Seven samples can be reported, but they
do not support a stable p95 claim, and no basis claims one.

### Ingest completeness

The `execution-completeness` gate fails when any dataset line failed to parse,
the generic loader rejected any conversation or turn, or any turn failed
ingest, even if every case then executed. Those cases were scored against an
incomplete corpus, so the run is not complete QA evidence. Ingest counts are
checkpointed per scenario, so a resumed run keeps the failure.

The generic JSON/JSONL loader counts a line as `failedLines` only when it is
not valid JSON. Valid JSON with an invalid shape becomes a typed rejection
with the same `{line, conversationIndex, turnIndex, reason}` coordinates and
reasons as the [conversation importer](../conversation-import.md); receipts
report `rejectedTurns` and `rejectedConversations`. A publication run refuses
any rejection. The LongMemEval and LoCoMo adapters do not yet report
rejections; malformed records in those formats can still be skipped.

The same failure labels the QA evidence. The official and custom-judge
summaries report `coverage: "partial"` and `accountingCompleteness:
"incomplete"` even when every declared question was judged, because a judged
question may lack its ingested evidence. Whole-workload accuracy is withheld
and `unavailableReason` names the failed line and turn counts. Per-type
accuracy, per-case verdicts and case counts are kept, and the export is a
sample. The legacy custom-v1 envelope keeps its per-case results and withholds
`accuracy` the same way. Whenever QA evidence is emitted, the
`e2e-answer-quality` gate fails with the failure counts, including runs that
declare no answer thresholds.

### Scenario cleanup

After each scenario, the runner deletes that scenario agent's rows from the
fixed registry of benchmark collections and records the outcome per scenario:
run id, scenario id, agent id, registry version and digest, and each
collection's result. The same outcome is stored in the checkpoint and restored on
resume. A failed delete keeps only a known MongoDB driver error class name
(any other name is recorded as `unknown`) and a numeric error code, never the
message. A restored or reported outcome counts only when it is consistent with
the current registry: an acknowledged scenario must list every registered
collection exactly once with a non-negative deleted count and an agent id.
Anything else reads as unknown. The gate derives its status from the scenario
outcomes, not from the summary label, so an empty or contradictory summary
cannot pass.

The `scenario-cleanup` release gate passes only when every scenario's
registered deletes were acknowledged. It fails when any delete was rejected
or unacknowledged; a rejected `deleteMany` may still have deleted some rows.
It stays `not-run`, and blocks publication, when rows were kept with
`MEMONGO_BENCHMARK_KEEP_SCENARIO_DATA=1`, cleanup was not attempted, or a
checkpoint or report has no readable cleanup outcome. A passing gate covers the
registered collections only: it does not prove the namespace is empty, that
unregistered collections were cleaned, or that later writes were fenced. It
also does not establish namespace ownership.

When a scenario, close or storage-measurement error is already ending the run,
a cleanup failure is appended to that error's message instead of replacing it.
When cleanup itself throws and nothing else failed, the run fails with a new
error that carries only that sanitized description.

Set at least one build identifier before release or public reporting:

```bash
export MEMONGO_BUILD_COMMIT="$(git rev-parse HEAD)"
export MEMONGO_BUILD_ID="local-$(date +%Y%m%d%H%M%S)"
export MEMONGO_BUILD_LABEL="0.0.0-dev"
```

CI providers may provide `GITHUB_SHA`, `GITHUB_RUN_ID`,
`VERCEL_GIT_COMMIT_SHA`, or `VERCEL_DEPLOYMENT_ID`; Memongo reads those as
fallbacks.

## QA protocols

`MEMONGO_BENCHMARK_QA_PROTOCOL` selects how answers are generated and judged.
Only these exact values are accepted; any other value fails before scenario or
provider work.

| Value                | Path                 | Answer request                                                                                                                            | Envelope                                                                                                              |
| -------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| unset or `custom-v1` | Legacy harness       | `QUESTION:` line, up to 20 passages as `[n] text` in rank order                                                                           | `judgeVersion: "v1"`                                                                                                  |
| `custom-v2`          | Legacy harness       | custom-v1 plus the question date and each passage's date(s) and role                                                                      | `judgeVersion: "v2"`                                                                                                  |
| `custom-v3`          | Legacy harness       | Reader units admitted under a 16,000 estimated-token budget, rendered as official dated sessions                                          | `judgeVersion: "v3"`, `readerBudget` per case, `readerBudgetCalibration`                                              |
| `custom-v4`          | Legacy harness       | custom-v3's reader content under the v4 reader contract (system prompt and return line)                                                   | `judgeVersion: "v4"` (judge request identical to custom-v1 to v3), `readerBudget` per case, `readerBudgetCalibration` |
| `custom-v5`          | Legacy harness       | custom-v4's answer requests; a chosen abstention (`empty-answer` attempt, no failure) is rendered as `I don't know` after the answer call | `judgeVersion: "v5"`, `readerBudget` per case, `readerBudgetCalibration`                                              |
| `official`           | Durable sidecar path | Dated, chronological chain-of-note prompt; pinned judge                                                                                   | `official` block                                                                                                      |
| `custom-judge`       | Durable sidecar path | As `official`, with a non-pinned judge                                                                                                    | `customJudge` block                                                                                                   |

`custom-v2` changes one thing: the answer user content uses the official
renderer's line format, in rank order. The system prompt, judge prompt and
judge flow, 20-passage cap, answer and judge token caps and `answerAttempt`
classification stay those of custom-v1. A passage keeps its own dates and role
through filtering and the cap; one with no date or role renders without that
prefix, and a passage that already starts with its role label is not labeled
twice. For example:

```text
QUESTION (asked on 2031/02/14 (Fri) 09:30): Where did the heron nest?
<context>
[1] [2031/01/20 (Mon) 10:00] User: The heron nested by Quillmarsh pond
[2] [2030/11/02 (Sat) 18:45; 2030/12/01 (Mon) 08:00] Assistant: The heron nested in Brindlewick reeds
[3] An undated note with no known speaker
</context>
Return only {"answer":"..."}.
```

### custom-v3: reader budget and session order

`custom-v3` changes what reaches the answerer and how it is laid out; the
system prompt, judge prompt and flow, answer and judge token caps and
`answerAttempt` classification stay those of custom-v1. There is no
20-passage cap: the token budget replaces it.

- **Retrieval.** The benchmark search sends only what an HTTP caller can send.
  Each result is one reader unit, a turn or a passage; a result returned twice
  is one unit. Each unit carries its best stage-1 rank, its benchmark session
  and that session's dates, and its turn index. A unit that resolves to no
  session is its own undated session.
- **Budget.** 16,000 estimated tokens of the whole serialized user content,
  session headers, question lines and return line included. Tokens are counted
  with `js-tiktoken` 1.0.21 `o200k_base`, which is not the answer provider's
  tokenizer, so every count is a labeled estimate (`estimatedContextTokens`).
- **Admission, by relevance, never by date.** Duplicates drop first (same unit
  id or same text SHA-256; the better-ranked copy stays). Then a breadth pass
  takes each session's best unit, sessions in the order of that unit's rank,
  and a depth pass takes the remaining units in rank order; ties break on unit
  id. A unit is admitted whole when the context with it still fits the budget,
  so a session header counts when its session's first unit is admitted. A unit
  that does not fit is skipped with its rank recorded, and admission continues
  with the next unit. The first unit is always admitted, and
  `budgetExceededByFirstUnit` records when it alone exceeds the budget. Nothing
  is cut after the chronological sort, so a well-ranked newest session cannot
  fall off the end the way a sort-then-truncate reader drops it.
- **Presentation.** Admitted sessions are numbered in this order: undated
  sessions first by relevance, with no `Session Date:` line, then dated
  sessions by date ascending, ties by session id. Units inside a session follow
  turn order, role-labeled once (B9-2). `Current Date:` is omitted when the
  question has no date. For example:

```text
History Chats:

### Session 1:
Session Content:
User: An undated note.

### Session 2:
Session Date: 2030/11/02 (Sat) 18:45
Session Content:
User: The ferry to Quillmarsh leaves at noon.

### Session 3:
Session Date: 2031/01/20 (Mon) 10:00
Session Content:
User: The mill sits on Brindle creek.
User: Did the miller fix the wheel?
Assistant: Yes, on Tuesday.

Current Date: 2031/02/14 (Fri) 09:30
Question: When was the wheel fixed?
Return only {"answer":"..."}.
```

Each custom-v3 case result carries `readerBudget`: the tokenizer and budget,
two estimates with that tokenizer (`estimatedContextTokens`, the serialized
user content the budget applies to, and `estimatedRequestTokens`, the system
prompt plus that user content), `budgetExceededByFirstUnit`, candidate, admitted,
deduplicated and skipped unit counts, the stage-1 ranks of skipped units, the
answer call's provider-reported input tokens (`null` with
`providerUsageReported: false` when usage is missing, never zero), and for each
gold turn present in the context its position as a percentile of the estimated
context tokens, measured at the start of the first admitted unit that holds
or maps to it. Context diagnostics describe the admitted units in presentation
order. The envelope's `readerBudgetCalibration` divides the summed provider
input tokens by the summed `estimatedRequestTokens` over answer calls that
reported usage, and is `complete: false` when any answer call lacked usage.
Both estimate sums are recorded. Because the request estimate counts the
system prompt too, the ratio measures tokenizer error plus the provider's chat
framing only, not the system prompt the budget leaves out. The envelope's
`readerPositionTerciles` reports accuracy by gold position (D-2.3): a case with
a gold turn in the context counts in the tercile of its earliest one (`start`
below 33⅓, `middle` below 66⅔, `end` up to 100, by position percentile);
a case whose gold was measured but is not in the context (an abstention case,
or every marked turn proven absent) counts in `noGoldTurnInContext`; a case
whose gold could not be placed (no diagnostics, a retrieval failure, or an
`unknown` sent status with none present) counts in `unmeasured`. Each bucket
has `cases`, `correct` and `accuracy` (`null` when empty), and the five buckets
add up to every case. It is computed from the judged case results after the
run and never feeds admission. A custom-v3 case without reader units is refused before
any provider call. Gold is read only by these diagnostics, after the request is
built; nothing selects by it.

### custom-v4: reader contract

A protocol's **reader contract** is its answer system prompt plus the return
line that ends its user content. custom-v1 to custom-v3 share one; `custom-v4`
keeps everything else of custom-v3 (retrieval, reader budget, admission,
presentation, `readerBudget`, calibration and terciles) and changes only the
contract. Its system prompt asks the reader to take dated notes on the
passages that bear on the question, reason over them, and answer in the form
the question asks for. Remembered statements come only from the context;
general knowledge only works with them (counting, adding, comparing or ordering
dates, applying what the user said to the request). The most recently dated
statement wins, relative time resolves against the session or current date,
and the answer is the empty string only when the context does not state a
fact the answer depends on; a value worked out from the context is not
missing. It asks for `{"notes":[...],"reasoning":"...","answer":"..."}` and
the user content ends with
`Return only {"notes":[...],"reasoning":"...","answer":"..."}.` The prompt is
the same for every question; nothing branches on question type, id or
wording. The exact text is `V4_SYSTEM_PROMPT` in
`scripts/mongodb-e2e-qa-calls.ts`.

- **Admission parity.** Units are admitted on custom-v3's serialization
  (custom-v3's return line), then the admitted set is rendered with the v4
  return line. For the same units, custom-v4 admits the same units as
  custom-v3, and its user content differs only in the last line.
  `estimatedContextTokens` records the content actually sent, so it can exceed
  the 16,000 budget by the return-line difference. The calibration's request
  estimate counts the v4 system prompt.
- **Parsing.** A response is accepted when it is a JSON object whose `answer`
  is a string. `notes` and `reasoning` are not required and never recorded,
  because they quote memory text; the case result keeps `candidateAnswer`, the
  content digest and the byte count. An empty `answer` is `empty-answer`; no
  `answer` key is `missing-answer`. The 8192 answer cap is unchanged, so a v4
  length stop or parse failure stays a case error (incorrect in accuracy,
  excluded from readerCut) and is a cost of the contract.
- **Judge.** custom-v4 reports `judgeVersion: "v4"`: the label follows the
  answer protocol, as it does for v1 to v3. The answer-judge and decoy-judge
  requests are identical to custom-v1 to custom-v3's for the same case and
  candidate (pinned by test).

Offline tests prove the request bytes and the parsing, not accuracy. Whether
the v4 contract changes accuracy or false abstentions is untested until a run
on unseen questions.

### custom-v5: abstention render

custom-v5 keeps everything of custom-v4 (retrieval, reader budget,
admission, presentation, contract and judge requests) and changes only
what the harness does after the answer call. When the answer attempt is
`empty-answer` and the case has no error (the model chose to abstain by
returning the empty string the v4 contract instructs), the harness writes
`I don't know` as the candidate answer before judging. The answer
requests stay byte-identical to custom-v4's, pinned in unit tests, and
the judge request template is the same; its candidate line carries the
rendered sentence exactly when a chosen abstention renders. Answers are
samplings, so no answer-byte identity is claimed across runs.
A failed answer keeps its empty string and its error and is never
rendered, and a model-written sentence passes through unchanged. A
rendered abstention is non-empty, so it counts in `phraseAbstentions`
while failed cases stay excluded from abstention validity. The judge
scores the rendered sentence, so an adapter reads an explicit hypothesis
rather than an empty one; a custom judge is still not the pinned
LongMemEval judge.

In all custom protocols every answer, judge and decoy-judge call ends in one
fixed status, decided by the first layer that fails: transport, envelope, then
content. A token-budget stop (`length` shape, or finish reason `length` or
`max_tokens`) whose content does not parse is `truncated`, never
`invalid-json`. Finish reasons are lowercased and kept when allowlisted,
Gemini-native values such as `safety`, `recitation` and `other` included; any
other value is recorded as `unlisted`. The answer attempt also carries the
provider envelope's `responseId` and `responseModel` when they pass a bounded
charset check, and `droppedEnvelopeFields` names any that did not. Cost
accounting counts ended calls per operation in `statusCounts` and
`finishReasonCounts`. Logs and case errors carry only these fixed values, never
response or error text.

Each answer attempt also records its one provider call; the custom answer path
never retries. `latencyMs` is the call's wall time in whole milliseconds,
transport failures included. `usage` has three states: absent on a transport
failure; `null` when the transport succeeded but the provider reported no valid
usage (none at all, or a prompt or completion count missing or not finite,
which the engine cannot tell apart); otherwise `inputTokens`, `outputTokens`,
`reasoningTokens`, `totalTokens` and `hiddenOutputTokens`, each count `null`
when not reported or not derivable, with `hiddenOutputTokensUnavailable` naming
why. A missing count is never 0. This usage is a diagnostic copy; token totals
come only from the provider-call observer. A transport failure carries
`transportFailure`: `timeout` (the provider aborted the call), `network` (the
fetch rejected with a TypeError), `http-status` (the server answered non-2xx,
with the status in `httpStatus`) or `other` (DNS-guard, SSRF and redirect
refusals and any other error). The provider maps a timeout to 408 and a network
failure to 503 for its retry rules; those codes are never reported as
`httpStatus`. An injected test fetch that throws an `EnrichmentHttpError` is
recorded as `http-status` with that error's status; production fetch never
throws one. A token-budget stop whose message carried no content string has
`contentMissing: true`, so it is not mistaken for an empty string. Request
settings are not repeated per call: the run configuration pins the models,
token parameter, auth style, provider, timeout and answer temperature, and the
answer cap and `json_object` are source constants under `executableDigest`. Known gaps: in the OpenAI-compatible provider a timeout while
the body is read is recorded as `malformed-body`, not `timeout`, and only a
`latencyMs` near the configured timeout shows it; the Anthropic provider does
not set `contentMissing`; prompt-level block fields wait for the Gemini block
probe (B2), so block evidence today is the `refusal` and `content-filter` shapes
and the allowlisted finish reasons; judge calls and the official protocol carry
no per-call record; and the request content has no per-call digest.

The run configuration records the raw value as
`env.MEMONGO_BENCHMARK_QA_PROTOCOL`, so custom-v1, custom-v2, custom-v3,
custom-v4 and custom-v5 runs have different configuration hashes and never
resume each other's checkpoints. Accepting `custom-v2` added a known value,
not a covered key, so coverage stayed `b02-keyed-v5`; a reader built before
`custom-v2` refuses such a manifest. Accepting `custom-v4` likewise added a
known value and no key, so coverage stayed `b02-keyed-v9`, and custom-v3's
manifests and hashes were unchanged; accepting `custom-v5` likewise added a
known value and no key, so coverage stayed `b02-keyed-v10`, and the pinned
custom-v3 hashes were unchanged; resume already refuses a changed
`executableDigest`. The answer
temperature key later moved coverage to `b02-keyed-v10` (see Answer
temperature). custom-v3 also
records `readerBudgetEstimatedTokens` and
`readerBudgetTokenizer` in every run configuration (see the coverage marker
below). No custom protocol writes a prediction sidecar, so `b2-join.ts` cannot
compare them, and none is the official protocol: a full500 publishable run and
the durable sidecar path refuse all five by name.

### Answer temperature (custom-v1 to custom-v5)

`MEMONGO_BENCHMARK_ANSWER_TEMPERATURE` sets the temperature of every custom
answer call. Unset, no temperature is sent and the provider default applies, as
in every custom run before it. A set value is a plain decimal from 0 to 2; the
CLI refuses anything else, and refuses the knob with the official and
custom-judge protocols, which pin their own answer settings, before the run
starts. Judge and decoy-judge calls never carry it. The raw value is the covered
key `env.MEMONGO_BENCHMARK_ANSWER_TEMPERATURE`, so adding it moved coverage to
`b02-keyed-v10` and changed every configuration hash once. With the key unset
the request bytes are unchanged (the request snapshots still pass). A fixed
temperature pins the setting, not the output: a sampled answer can still differ
between runs.

### Answer and judge token caps (custom-v1 to custom-v5)

Every custom answer, judge and decoy-judge request sends `maxTokens` 8192
(`CUSTOM_QA_ANSWER_MAX_TOKENS` and `CUSTOM_QA_JUDGE_MAX_TOKENS` in
`scripts/mongodb-e2e-qa-calls.ts`). The caps are source constants, equal for
every arm, not settings. The answer model thinks, and its hidden thought
tokens count against the output limit. When a request hits the limit while the
model is still thinking, the response is truncated or empty, and those tokens
are still billed. A live probe with `max_tokens` 16 returned `finish_reason`
`length` and no content, with `prompt_tokens` 6, `completion_tokens` 0 and
`total_tokens` 18. The earlier 512 cap lost cases this way. The runs keep the
model's default thinking, with no thinking or reasoning-effort control. The
`official` and `custom-judge` protocols keep their own 4096 answer cap
(`OFFICIAL_ANSWER_MAX_TOKENS`). The run configuration records both custom caps
as `customQaAnswerMaxTokens` and `customQaJudgeMaxTokens`, so a 512-cap run or
arm and an 8192-cap run or arm have different hashes. Raising the caps changed
the custom request bytes only in `maxTokens`, and the per-protocol request
snapshots pin that.

The OpenAI-compatible transport keeps the provider's `total_tokens` as
`usage.totalTokens` next to the prompt and completion tokens. For each ended
answer, judge and decoy-judge call, `hiddenOutputTokens` is total minus
prompt minus completion. It is recorded only when all three counts are
reported and the result is at least 0. Otherwise the call has no figure and
is counted under one fixed reason: `usage-not-reported`,
`total-tokens-not-reported` (the Anthropic transport reports no total) or
`total-below-prompt-plus-completion`. A missing figure is never guessed or
read as zero. The run cost operations (`benchmarkReport.cost`) sum
`totalTokens` and `hiddenOutputTokens` per operation and count missing figures
in `hiddenOutputTokensUnavailableCounts`, next to `inputTokens` and
`outputTokens`. The `official` and `custom-judge` answer and judge calls are
counted the same way. Each paired arm reports the same totals, and also
`lengthFinishAnswers`: its answers whose finish reason is `length` or
`max_tokens`.

### Reader-cut metrics (custom-v1 to custom-v5)

A custom-protocol run adds `e2eQa.readerCut` (pooled and per question type) and
a `readerCut` block on each matching `questionTypeBreakdown` row. Gold-turn
recall is the share of marked gold turns whose sent status is `present` under
`containment-v2`, pooled over the cases whose gold diagnostics apply; `unknown`
counts as not present and is reported beside it. Abstention validity excludes
failed cases: correct abstentions over abstention cases, and answers the
harness's abstention rule classifies as abstaining over answerable cases. A
rate without a denominator is `null`. Both are computed from the case results
after the run and never feed retrieval or selection.

Three terms keep "abstention" apart:

- **Abstention question:** a case with `abstention: true` (LongMemEval `_abs`).
- **Abstaining answer:** `isAbstaining(answer)` is true: the empty string, or
  one of its fixed phrases ("i don't know", "not mentioned", "unknown" and the
  like). It grades abstention questions and counts false abstentions in every
  protocol; custom-v4 instructs the empty string and custom-v5 renders a
  chosen abstention as the fixed sentence, but the rule is unchanged.
- **Empty answer:** answer-attempt status `empty-answer`.

`abstention.phraseAbstentions` counts non-empty abstaining answers (a phrase,
not the empty string) over the same completed cases:
`{ abstentionCases, answerableCases }`, each at most `correctAbstentions` and
`falseAbstentions` respectively.

`abstention.falseAbstentionsByEvidence` splits `falseAbstentions` (completed
answerable cases with an abstaining answer) by the case's gold turns, so a
retrieval gap can be told from a reader abstention. The first matching rule
wins, and the four counts sum to `falseAbstentions`:

1. no gold diagnostics, gold not applicable, or zero marked turns: `goldUnknown`;
2. every marked turn `present`: `allGoldPresent`;
3. any marked turn `unknown`: `goldUnknown`;
4. at least one marked turn `present`: `someGoldPresent`;
5. otherwise, every marked turn `absent`: `noGoldPresent`.

`allGoldPresent` means the gold turn text was sent, not that the evidence
sufficed: custom-v1 sends no dates, `has_answer` marks can omit context an
answer needs, and a short turn can match by containment.

### Paired arms (`MEMONGO_BENCHMARK_ARMS`)

A paired run measures several query-time variants against one stored copy of
each question. Ingestion and enrichment are slow and nondeterministic, so
separate runs would compare different stores; paired arms compare the same one.

```text
MEMONGO_BENCHMARK_ARMS=v1=custom-v1,v2=custom-v2,v3=custom-v3,v4=custom-v4
```

Each comma-separated entry is `name=protocol`. The name matches
`[A-Za-z0-9][A-Za-z0-9_-]{0,31}`; the protocol is `custom-v1`, `custom-v2`,
`custom-v3`, `custom-v4` or `custom-v5`. The first arm is the baseline. Unset,
the run behaves exactly as before. The CLI refuses, before it reads the dataset: an
empty or blank value, a malformed entry, an invalid or duplicate name, an
unknown protocol, `official` or `custom-judge` (they score through
the durable sidecar path, which pairs nothing), fewer than two arms, a set
`MEMONGO_BENCHMARK_QA_PROTOCOL` (the arms fix it), and the publishable full500 run (use `--questions` or `--sample`). The
runner then refuses, before the first scenario: quality thresholds and a
dataset other than LongMemEval.

Per question, in this order: ingest and settle once; then for each arm in the
listed order, every measurement pass searches, builds that arm's reader input,
answers and judges; cleanup runs only after the last arm. Search access
bookkeeping does not enter ranking, so an earlier arm's searches do not change
a later arm's results. Because each question is judged as soon as its arms
finish, the decoy probe draws from a pool of every judgeable question in the
run, as the unpaired harness does after the run.

Each arm keeps its own case results, retrieval metrics (pass 0), miss ledger,
case diagnostics, reader-cut metrics, reader-budget calibration and terciles
(custom-v3 to custom-v5), and configuration identity: `benchmarkArmConfiguration` sets
`benchmarkArm` and `benchmarkArmQaProtocol` on
the run settings and hashes them, so no two arms share a hash. The run's
top-level result and `e2eQa` are the baseline arm's. A question is
checkpointed only when every arm has a verdict; resume restores a question
only when every arm is in its checkpoint entry, and re-ingests any other.

`result.pairedArms` is the paired report:

- `arms[]`: name, protocol, `configurationHash`,
  `questions`, `verdicts`, `correct`, `accuracy`, `parseFailures`,
  `missingVerdicts`, `lengthFinishAnswers`, and `tokens.answer` and
  `tokens.judge` (judge includes decoy calls), each `{inputTokens,
  outputTokens, callsWithoutUsage, totalTokens, hiddenOutputTokens,
  hiddenOutputTokensUnavailable}` from provider-reported usage (see answer and
  judge token caps above).
- `comparisons[]`, each arm against the baseline: `pairs`, `bothCorrect`,
  `baselineOnly`, `armOnly`, `bothWrong`, `unpaired`, both accuracies, and
  `mcnemar: {discordant, pTwoSided}`, the exact two-sided McNemar p over the
  discordant pairs.
- `perQuestion[]`: each case id with every arm's verdict.

The run's operation accounting (`benchmarkReport.cost`) pools every arm's
calls, so on a paired run it carries `pooledArms` with every arm's name: its
totals cover all arms, not the baseline arm. Each arm's own answer and judge
tokens are `pairedArms.arms[].tokens`.

A verdict is `correct`, `incorrect` or `missing`. An answer or judge call
that fails after transport (invalid or truncated JSON, for example) counts as
incorrect and also in `parseFailures`. A retrieval failure or a transport
failure is `missing`: it is not scored, its question is unpaired, and the
question is not checkpointed, so a resume retries it. The CLI prints one line per comparison and one per
arm after the run.

### Held-out LongMemEval 25

`scripts/benchmark/longmemeval-held25.ids.json` pins 25 LongMemEval_S
questions no earlier run has seen, for paired-arms measurement. They are
selected with new25's round-robin-by-type rule over the questions left after
excluding the five ids new25 excluded, the 25 new25 ids and the B2 frozen-50
ids (79 distinct ids), all read from their committed pins. The pin records the
parent dataset SHA-256, the subset SHA-256, the excluded ids and the 25 ids. To
materialize the gitignored subset file and rewrite the pin from the parent
dataset:

```bash
bun scripts/benchmark/longmemeval-held25.ts
MEMONGO_BENCHMARK_ARMS=v1=custom-v1,v2=custom-v2,v3=custom-v3,v4=custom-v4 \
  bun run benchmark --questions benchmarks/data/lme_s_held25.json
```

A regenerated pin that differs from the committed one means the parent dataset
or a committed exclusion pin changed.

## Private QA diagnostic capture

For a fresh official or custom-judge QA run, set
`MEMONGO_BENCHMARK_QA_CAPTURE=1` to retain provider requests and outcomes.
Omitted, empty or `0` leaves capture disabled; other values fail before provider
calls. Capture requires absent prediction and capture paths and no completed
resume scenarios. Default prediction privacy and resume behavior are unchanged.

Capture creates `<checkpoint>.predictions.json.capture` as a new private `0700`
directory. Each provider invocation writes an exclusive `0600` request file
before the call and a separate outcome file afterward, including preflight and
transport or judge-content retries. Files are synced and closed. Existing paths,
symlinks, directory replacement and changed directory permissions are refused.
A capture-write failure stops QA before another provider attempt; a request
without a completed outcome remains incomplete and may already have incurred a
provider charge. Filesystem checks cover the owned local POSIX path; they do not
establish power-loss directory durability or protection against concurrent
same-user path replacement.

Requests retain whitelisted model, messages and settings. Outcomes retain the
adapted completion, finish metadata and available usage, or a fixed failure
classification and HTTP status. Known configured API-key values are redacted.
The opt-in artifacts contain private context, gold answers and hypotheses; keep
them private. They do not capture HTTP headers, raw failed response bodies or
live wire traffic. Missing usage stays missing, and reasoning-token detail must
not be added again to output usage.

On the supported HTTP QA path, a fresh single case is bounded by three
preflight, three answer and six judge requests. Logical scoring counters count
answer and judge operations separately from those transport attempts. This
bound excludes ingestion, additional cases, resume and provider-internal
retries, and does not enforce a monetary or whole-run budget. Capture and
injected-request tests are diagnostic evidence, not benchmark-quality results.

### Per-question stage evidence

The same opt-in capture adds `questionId` to answer/judge request and outcome
records, including every retry. Preflight records have no question ID. Match
request and outcome by their provider `sequence`; the request's `messages`
contain the exact answerer context after configured-key redaction. Gold answers
are supplied only to the judge, never added to the answerer's messages.

Separately numbered `<sequence>.case.json` files join `questionId` and
`scenarioId` to a stage and status. The case sequence is independent of the
provider sequence; join by question ID within this capture directory, not by
matching the two sequence numbers. Cases can stop at `material`, `retrieval`,
or `eligibility` without an answer call. Answer/judge stages distinguish a
failed operation from an unreliable parsed completion; `result` records a
valid judged `correct` or `incorrect` verdict. Reused rows get a `resume`
record, not an invented new provider request. Case records contain no question
text, passages, gold answer or raw error message. A stage identifies where
execution stopped, not the underlying cause: correlate it with provider
outcomes and the prediction sidecar. A request without an outcome or a started
stage without a terminal record remains incomplete.

Case files use the same exclusive private writer and fail-closed behavior as
provider capture. Context can contain personal data not recognized as a
configured API key; this is sensitive opt-in evidence, not anonymized output.
Do not commit it or attach it to public issues/PRs. Disabling capture retains
the prior prompts, prediction sidecar, call accounting and scoring behavior.
This facility covers `official` and `custom-judge`, not `custom-v1`,
`custom-v2`, `custom-v3`, `custom-v4` or `custom-v5`.

Use this evidence to select an experiment before changing answer prompts or
retrieval. The current durable answer path already passes full retrieved text
when available, preserving dates and speaker roles, and asks for per-passage
notes. Capture alone neither establishes a preference failure's cause nor
measures an improvement. Any later prompt/context/query experiment needs its
own switch and run identity; compare exact question sets and report the judge
protocol, sample size and uncertainty. A custom judge is not the pinned
LongMemEval judge, and a subset is not full-set qualification.

## Checkpoint-sidecar comparison

The `b2-join.ts` reader refuses duplicate or inconsistent supplied scenario
IDs, unexpected completed scenarios, duplicate selected final-pass case IDs,
and prediction rows with a mismatched question ID or invalid stage/verdict.
Judged rows require `yes` or `no`; answered and unreliable rows require null.
For declared LongMemEval runs identified by selected LongMemEval metrics, each
scenario has one matching case and prediction IDs must belong to the declared
population. Generic scenarios can retain several distinct case IDs. Earlier
measurement passes are not treated as duplicate final-pass results.

The only comparison verdict is an exact two-sided McNemar test on one
declared endpoint: official judged QA correctness, or binary session R@10
under `--r-only`. It uses a fixed diagnostic alpha of 0.05, which is not a
release or practical-margin policy. The report records the endpoint, method,
complete denominator, B-only and A-only successes, p-value and direction.
Practical significance is reported as not assessed, and a non-significant
result is `inconclusive`, never evidence of equivalence. Net R/Q movement, the
double-baseline flip threshold and `retrievalRealAnswerNeutral` are
descriptive only; `noiseRule.real` mirrors the test for compatibility.

Inference is emitted only for eligible comparisons. Both runs need a version 2
checkpoint whose `datasetSha256`, `configurationHash` and `executableDigest`
are lowercase 64-character sha256 hex and whose `runId` is non-blank text
without surrounding whitespace. The default QA endpoint also needs a v2
prediction sidecar in each run, with every identity field valid (digests as
sha256 hex, other fields non-blank and unpadded) and `runId`, `datasetSha256`
and `configurationHash` equal to its own checkpoint. Under `--r-only` without
`--treatment`, both sidecars may be omitted; a sidecar that is supplied must
still be valid and bound to its checkpoint, and scalar sidecar fields are
compared whenever both runs supply one. `--treatment` always requires valid
sidecars in both runs. Rejections name the field, never its value.

Each checkpoint must also persist its run configuration, the exact
`OperationRunConfiguration` hashed into `configurationHash`, with the supported
`settings.configurationCoverage` marker. The manifest is accepted only with
that exact top-level shape, a hash equal to the checkpoint's and complete
coverage as defined in `benchmark-run-configuration-schema.ts`, which the
producer also builds from: exactly the covered settings keys; credential
fingerprints as 64-character hex or null, plus a non-null key id; env values as trimmed text or null; known values for the
QA protocol, judge auth style, judge token parameter and answer source; a
dedicated answer source only with a fingerprinted dedicated key; and a durable
QA protocol only with a judge model, key and endpoint. A self-consistent hash
over an incomplete or malformed manifest is refused, and schema validity says
nothing about whether the values are authentic. `-0` counts as `0`, as it
hashes. The marker sits inside the hash, so a manifest copied from an older
run cannot verify. Coverage (`b02-keyed-v12`) includes the judge model, auth
style, token parameter and QA protocol, keyed fingerprints of every supported
credential, the configured MongoDB connection inputs described below, the
extraction-job drain stall window (`MEMONGO_BENCHMARK_JOB_DRAIN_STALL_MS`, raw
and resolved; unset resolves to 1200000 ms, and a set value that is blank or not
a positive, finite number of milliseconds fails the run naming the variable and
the rule, without echoing the value), and the custom-v3 reader budget
(`readerBudgetEstimatedTokens`, `readerBudgetTokenizer`), and paired arms
(`MEMONGO_BENCHMARK_ARMS` raw, `benchmarkArm`, `benchmarkArmQaProtocol`), and
the custom QA answer and judge token caps (`customQaAnswerMaxTokens`,
`customQaJudgeMaxTokens`), and the custom answer temperature
(`MEMONGO_BENCHMARK_ANSWER_TEMPERATURE` raw). `b02-keyed-v12` dropped the
temporal-coverage keys and made each reader unit one turn or passage, so a
`b02-keyed-v11` manifest does not resume.
Checkpoints without a valid manifest, including every earlier run, every
`b02-keyed-v1` run without connection inputs and every `b02-judge-v1` run with
plain sha256 fingerprints, stay descriptive and are refused for resume: equal hashes alone once missed a
changed judge endpoint, so this is a deliberate compatibility change, not
retroactive certification.

Credentials never enter a manifest raw or as a plain digest, which anyone could
confirm by guessing. The enrichment, answer and judge API keys and base URLs
(`env.<KEY>.hmac`) are recorded as HMAC-SHA-256 under the operator's
`MEMONGO_BENCHMARK_FINGERPRINT_KEY`, over a fixed scheme label, the setting
name and the effective value, separated by NUL bytes. The effective value is
the env value trimmed as the provider resolvers trim it, and the Voyage key as
configured; URLs are not canonicalized, so two spellings of one endpoint can
refuse a resume but never merge. An absent credential is `null`.
`credentialFingerprintKeyId`, an HMAC of a fixed label under the same key,
names the key domain inside the hash; it is an equality tag, not provenance.

The key is 32 bytes written as exactly 64 hex characters. The operator owns
it and must create it as a fresh, cryptographically random value (RFC 2104
section 3 requires random keys), for example with `openssl rand -hex 32`. The
parser checks only the format, not randomness, so a patterned value or the
synthetic keys in tests and docs must never be used for a real run. The
benchmark never generates, persists, records or logs the key; it only reads it
from the environment for the run. Every `scripts/run-benchmark.ts` run requires
it and refuses a missing or malformed key right after the MongoDB URI check,
before the recall-test subprocess (which runs a mocked suite), manager
acquisition (the run's first database connection) or any provider call. The producer refuses too, which protects
direct callers of the benchmark ops only from that point on: a caller that
acquires its own manager has already connected by then. Rotating the key is a
deliberate operator act: the key id and every fingerprint change, so resume
refuses ("configuration hash does not match"), b2-join refuses inference
("credential fingerprint key differs between runs") and earlier runs remain
historical. A key changed mid-run fails the run as a configuration change. The
fingerprints hide guessable values only while the key stays secret, and runs
under one key still reveal which ones share a credential.

The configured MongoDB connection inputs are bound the same way.
`mongodbUriHmac` is the keyed fingerprint (setting name `mongodb.uri`) of the
exact URI the client is built from, never parsed, trimmed or normalized, and
always present; the URI, user, password and query values are never recorded.
Any byte change refuses resume and comparison, including a password rotation,
an option reorder or a case change that the driver would treat alike; a
password change can change connection success and the failures a run records,
and a second parser would risk merging URIs the driver reads differently. The
eleven client inputs the engine passes to `MongoClient` are recorded as typed
`configuredMongoClient.<name>` values (null only for optional ones left unset):
`serverSelectionTimeoutMs`, `connectTimeoutMs`, `maxPoolSize`, `minPoolSize`,
`maxConnecting`, `maxIdleTimeMs`, `networkFamily`, `socketTimeoutMs`,
`heartbeatFrequencyMs`, `serverMonitoringMode` and `waitQueueTimeoutMs`. This
binds configured inputs only. A run may borrow a shared client whose pool was
created with the first acquirer's options, and `mongodb+srv` hosts and TXT
options, server roles and server, index, model or data state are resolved at
runtime; none of these is proven by the manifest. `deploymentIdentitySha256`
is unchanged.

Provider failures are reported without provider or runtime payload, because a
provider error body can echo the key or request URL and runtime, DNS or SSRF
guard errors can quote a header value, the host or the response body. The
answer, judge and enrichment providers report `HTTP <status> (response body
withheld)` and never read the body. A runtime `TypeError`, such as a header
value the runtime rejects, becomes `transport failed (TypeError)` with status
503 and stays retryable. A DNS failure stays a plain `Error` and a guard
refusal stays an `SsrFBlockedError`, both under fixed text and, as before,
never retried. Two classes change: an Anthropic success body that is not JSON
now fails as a non-retryable `EnrichmentResponseError` with shape
`malformed-body` instead of a raw `SyntaxError`, and any other unrecognized
failure, including an `EnrichmentResponseError` thrown by an injected `fetch`,
becomes a plain non-retryable `Error`. An `EnrichmentHttpError` thrown by an
injected `fetch` keeps only its status, and so its retry decision. HTTP status
codes, the timeout 408 and the retry and capture classification of the default
`fetch` are otherwise unchanged. This covers configured credentials in these failure diagnostics; it
does not cover MongoDB driver errors, successful provider content or dataset
text.

The runs must be distinct and must share `datasetSha256` and
`executableDigest`; an opaque digest cannot show that a single setting
changed, so it is never a treatment and source treatments are deferred.
Configuration is compared field by field: every differing manifest field is
refused unless the declared `--treatment` owns it. `answerModel` owns
`MEMONGO_BENCHMARK_ANSWER_MODEL` and requires a dedicated answerer in both
runs, because the enrichment-fallback model also drives ingestion;
`judgeModel` owns `MEMONGO_BENCHMARK_JUDGE_MODEL`; `judgeProtocol` owns
`MEMONGO_BENCHMARK_QA_PROTOCOL` between `official` and `custom-judge`. The
owned field must actually change. Prompt versions, answer temperature and max
tokens are source constants and cannot be a treatment. Each sidecar's answer
model, judge model and judge protocol must equal the values its manifest makes
effective; a contradicting label is refused. Diagnostics name fields, never
their values.

Every declared scenario must be completed with exactly one final-pass entry
carrying a valid case ID (which may differ from the scenario ID), and both runs
must select the same case IDs. Each selected case needs a paired outcome in
both runs: a judged `yes`/`no` verdict for QA, or a session R@10 of exactly 0
or 1 under `--r-only` (fractional or missing recall is refused, never
rounded). `--min-judged`, when given, must be met. Question-level independence
is an assumption the caller declares with `--assume-independent-questions`;
the report records it as declared, not verified. Known clustered populations
(several cases per scenario) are refused even with that declaration.

Ineligible comparisons, including legacy artifacts without identity, partial
coverage and dataset inequality, still print the descriptive join and exit
non-zero with the reasons. Malformed artifacts and invalid flags remain errors
without a report. Paired intervals, power analysis and cluster-aware
estimators are not implemented.

Build environment labels do not attest the full loaded graph or effective
requests. Record actual entrypoints, loaded artifacts and intended-target
requests before qualification; different single-file compiler output alone
cannot establish a stale or behaviorally different build.

## QA summary population

The official and custom-judge QA summary validates its declared case IDs and
prediction rows before computing metrics or writing an export. Case IDs must
be nonblank and unique. Each row key must match its question ID and belong to
the declared case population. Judged verdicts require `yes` or `no`; answered
and unreliable rows require null. Inconsistent inputs raise the existing
sidecar error without including artifact values or rewriting stored rows.

Valid missing, answered and unreliable cases still withhold whole-workload
accuracy. Declared orphan rows retain incomplete-accounting disclosure; an
empty population stays unavailable, and generic scenarios may contain multiple
cases. This check rejects corrupt or foreign restored inputs at aggregation.
It does not provide admission before provider calls, complete-run coverage or
proof of a matched benchmark result.

## Publishable benchmark claims

A claim may be published only when all are true:

1. `benchmarkReport.releaseGates` contains a passing `official-retrieval` gate.
2. `officialMetrics` is present and matches the dataset being claimed.
3. `corpus.cases > 0` and `corpus.scoredCases === corpus.cases`; partial or
   missing scored-case coverage is a warning, not a publishable official win.
4. The commit/build id, dataset name/version, MongoDB topology, embedding model,
   and benchmark command are recorded.
5. `warnings` and `degradations` are reviewed and disclosed when material.
6. The conversation recall regression test is run for any recall-plane change.
7. The `scenario-cleanup` gate passed.
8. The `execution-completeness` gate passed, so no case failed and ingest was
   complete.

If `datasetKind` is `legacy-query` or `officialMetrics` is absent, the result is
an internal diagnostic, not a benchmark win.

## Query governance policy

Benchmark output may recommend query-shape governance candidates, but it must
not apply MongoDB query settings automatically.

MongoDB query settings are cluster-scoped and persistent. Treat any
`consider-setQuerySettings` candidate as an operator review item:

1. Inspect query stats and explain output.
2. Apply the setting manually in the intended environment.
3. Record the setting and rollback command.
4. Remove it with `removeQuerySettings` if it degrades behavior.

This is why `query-governance` remains `advisory-only` in `benchmarkReport`.

## PR and release delta recording

For every benchmark-affecting PR or release candidate, record:

- base commit and candidate commit
- commands run
- dataset and corpus version
- `benchmarkReport` JSON
- deltas for `hitRate`, `emptyRate`, `p95LatencyMs`, `rAt5`, `rAt10`,
  `ndcgAt10`
- any warnings, degradations, or skipped cases

Do not compare numbers from different corpora, embedding models, or MongoDB
topologies without labeling the comparison as non-equivalent.

## Benchmark timestamp treatment and resume

The benchmark loader validates explicit timestamps before normalization can
hide malformed values. Direct replay and fast ingest validate the selected
conversations before the first write. Missing timestamps retain the existing
write-time behavior; explicit null, empty strings, impossible calendar dates,
and unsupported grammars fail with value-free rejection coordinates.

`benchmark-timestamp-utc-fields-literal12h-v1` accepts the strict ISO/date-only
forms documented in [conversation import](../conversation-import.md), plus
these corpus forms:

- LongMemEval: `YYYY/MM/DD (Mon) HH:MM`, with any English weekday abbreviation.
  Numeric calendar fields determine the instant. The loader reports weekday
  disagreements in `timestampValidation.weekdayMismatches`.
- LoCoMo: `h:mm am on d Month, YYYY` or `pm`, using English month names.
  Twelve am is midnight; twelve pm is noon. The loader reports twelve-am labels
  in `timestampValidation.literalMidnightLabels`.

Nonzero interpretation counts also appear in the benchmark report warnings.

Both corpus grammars use UTC calendar fields. This is an explicit benchmark
policy, not evidence of the source conversations' real timezone. The pinned
[LoCoMo generator](https://github.com/snap-research/LoCoMo/blob/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/generative_agents/generate_conversations.py)
labels noon as am; that does not establish the intended instant of each
released record. The policy preserves the literal released labels. Original
strings remain available to QA prompts; replay and session-evidence writers
receive cloned ISO instants. Question-day cutoffs use the end of the same UTC
day. This avoids the host-local interpretation of naive date-times described
by [ECMA-262 Date.parse](https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.parse).

The policy version is bound into the run configuration and benchmark replay
idempotency keys. Resume rejects older or different policies, executable
identities, malformed ingest counters and a line-failure or rejection count
that disagrees with the loaded dataset. Start a fresh benchmark scope after a policy change.
The production conversation importer retains its own timestamp and key contract.

Comparison inference also requires `failedLines: 0`, `rejectedTurns: 0`,
`rejectedConversations: 0` and valid nonnegative integer scenario ingest
counters with `failedTurns: 0`. Unknown or failed
ingestion keeps a b2-join result descriptive and exits nonzero even when every
question has a verdict. Historical checkpoints without these fields cannot
establish complete ingestion.
