# Memongo Benchmark Evidence

Status: one full LongMemEval-S answer run against two baselines, and scoped
retrieval evidence, including a transparent non-reportable candidate run.

Last reviewed: 2027-01-01.

Memongo benchmark claims are intentionally narrow. Retrieval recall and judged
answer quality are different metrics and must not be presented as one
leaderboard.

## December 28 Answer Accuracy

All 500 LongMemEval-S questions, Memongo 4.5.3 (`f0d3f9d6e9`) with default
settings. The same model wrote every answer, and each answer was graded twice.

| Memory given to the model | Official grader | DeepSeek grader | Prompt tokens (mean) |
| ------------------------- | --------------: | --------------: | -------------------: |
| Whole chat history        |     460 (92.0%) |     467 (93.4%) |              104,949 |
| Memongo                   |     447 (89.4%) |     456 (91.2%) |                4,650 |
| Plain vector search       |     450 (90.0%) |     456 (91.2%) |                4,043 |

95% intervals, official grader: 89.3% to 94.1%, 86.4% to 91.8%, 87.1% to 92.3%.
DeepSeek grader: 90.9% to 95.3%, 88.4% to 93.4%, 88.4% to 93.4%.

- **Against plain vector search: a tie.** Official grader: 15 questions better,
  18 worse (exact McNemar test, p = 0.73); difference -0.6 points (95%: -2.9 to
  1.7). DeepSeek grader: 14 and 14, p = 1.00.
- **Against the whole history: worse.** Official grader: 6 better, 19 worse
  (p = 0.015). DeepSeek grader: 4 and 15 (p = 0.019).
- **Evidence delivered,** no answer model involved: every marked turn arrived for
  460 of the 479 questions that have one, against 457 for plain search. Also a tie
  (p = 0.58).
- **Setup.** MongoDB Atlas Local 9.0.9, `voyage-4-large` Automated Embedding, no
  model when writing, no reranker. Plain search is exact cosine search over the
  same turns with the same 4,000-token budget. The budget is an estimate, so
  Memongo got about 15% more real tokens.
- **Answer model.** DeepSeek V4.1 Flash. Numbers from a run with another answer
  model or token budget are not comparable with these.
- **Official grader.** `gpt-4o-2024-08-06` with LongMemEval's prompts
  (`scripts/benchmark/longmemeval-official-qa.ts`), one user message,
  temperature 0, 10 reply tokens, correct when the reply contains "yes", as in
  upstream `evaluate_qa.py`. Graded on 1 January 2027; OpenAI shuts this model
  down on 14 January 2027. An empty answer was graded as "I don't know"
  (102 of 1,500). The first run sent those empty and gave 460, 445 and 447 for
  history, Memongo and plain search; the verdicts were the same.
- **DeepSeek grader.** The same model that answered, with the same prompts. It is
  more lenient: on identical text, 23 verdicts are yes from DeepSeek and no from
  the official grader, and 1 the other way. Claude Opus regraded 217 answers
  without knowing which method wrote them and agreed on 213.
- **Limits.** One run, one dataset, one answer model. 172 of the questions were
  used while building in December, and an August run touched all 500; on the other
  328 the result is the same tie (official: Memongo 293, plain 294, history 302;
  DeepSeek: 299, 299, 306). The rules were written before any
  result. Four changes came before any scored answer but after the evidence result
  was known; one of them dropped the rule that the answer model differs from the
  judge. Loading the data has an embedding cost that the token column does not show.
  The full test was not repeated on 4.6, which changes search.
- **Data.** The delivered texts, answers and grades for every question are attached
  to the [4.6.0 release](https://github.com/romiluz13/Memongo/releases/tag/v4.6.0).
  The arm `bundle` is Memongo, `vector` plain search, `history` the whole history.
- **Code.** `scripts/answer-benchmark.ts` answers and grades the contexts that
  `scripts/run-benchmark.ts --bundle` saves.

A smaller development test used 150 questions about long web-agent histories
(LongMemEval-V2, Small). The search in 4.6 led to 94 correct answers, and plain
vector search over the same pages to 89 (p = 0.46, no proven difference). Memongo
was built on these questions. DeepSeek V4.1 Flash answered and judged; these are
not official scores.

## December 25 Evidence Delivery

This measures the context an agent receives, not the ranked list behind it: the
share of questions for which `rendered` contains **every** turn that LongMemEval
marks as evidence, each in full.

| Setting                                              | Build `3f36a8cec3` |                    3.0.0 | Better / worse |           Exact test |
| ---------------------------------------------------- | -----------------: | -----------------------: | -------------: | -------------------: |
| Default call                                         |  6.7% (432 tokens) | **83.3%** (3,962 tokens) |         23 / 0 |           p < 0.0001 |
| Old build at 4,000 tokens and 8 items, 3.0.0 default |      60.0% (2,452) |        **83.3%** (3,962) |          7 / 0 |            p = 0.016 |
| Same old setting, 3.0.0 at 2,000 tokens              |      60.0% (2,452) |            76.7% (1,978) |          7 / 2 | p = 0.18, not proven |
| Same old setting, 3.0.0 at 8,000 tokens              |      60.0% (2,452) |        **90.0%** (7,528) |          9 / 0 |            p = 0.004 |

Search on the same questions, 3.0.0 against the old build: evidence turns in the
top 10 went from 76.1% to 85.0% (4 better, 1 worse, p = 0.38, not proven), in the
top 50 from 78.3% to 96.7% (6 / 0, p = 0.03); evidence sessions in the top 10 from
97.2% to 96.7%.

- **Questions.** 30 of LongMemEval-S, five per question type, drawn with a fixed
  seed before any of them was run for this work, and run once per build. The
  August run below covered all 500 questions, so they are unseen by this work
  and not by the project's history.
- **Setup.** MongoDB Atlas Local 9.0.9, `voyage-4-large` Automated Embedding, no
  generative LLM, no reranker. Both builds loaded the data from scratch. After
  the 3.0.0 load, one sentence-splitting rule changed; at most 2 of 46 derived
  facts can differ, and no conversation turn does.
- **Limits.** Small sample. Token counts are estimates. This is not answer
  accuracy, and no other framework was run.
- **Development set.** On 48 other questions used while building, the default
  call went from 20.8% to 83.3%, and evidence turns in the top 10 from 73.3% to
  89.9%.

## Launch Claim Policy

Allowed:

- Memongo has scoped MemPalace P0 retrieval-lane evidence.
- The December 28 answer result may be quoted with its baselines, its answer and
  grading model, and the statement that Memongo ties with plain vector search.
- The December 25 evidence-delivery result may be quoted with its sample size,
  its unit (all evidence turns delivered in full) and the token counts.
- The August 14 full LongMemEval result may be described as non-reportable
  research evidence only when its metric unit and failed release gates are
  included.
- A row may be quoted only with its metric, dataset, retrieval unit, top-k,
  scorer, and LLM/rerank posture.

Not claimed:

- No Mem0 LongMemEval judged-answer win is claimed.
- No broad ecosystem leadership claim is made.
- No old `98.1%` README number is used.
- No retrieval-recall row is compared to a competitor's judged-answer accuracy
  row as if they were the same measurement.

The source tree includes an aggregate machine-readable summary and a sanitized
completion excerpt for the August 14 run. It does not include the 640,000-line
checkpoint, raw connection-bearing log, predictions, or a complete release
artifact bundle.

## August 14 LongMemEval Full Run

This was a complete 500-question retrieval run against the pinned
`LongMemEval_S` dataset. It used the canonical LongMemEval retrieval evaluator,
MongoDB-native `$scoreFusion`, Voyage 4 Large query embeddings, Voyage
`rerank-2.5`, parallel conversation evidence, and no generative LLM enrichment.

| Metric                | Unit         |            Result |
| --------------------- | ------------ | ----------------: |
| Execution success     | scenarios    |           500/500 |
| Official RecallAny@10 | session      |        **98.57%** |
| Official RecallAll@10 | session      |        **94.75%** |
| Official nDCGAny@10   | session      |        **87.63%** |
| Official RecallAny@10 | turn         |            46.30% |
| Internal hit rate     | scored case  |        **98.94%** |
| Internal R@5          | scored case  |        **93.15%** |
| Internal R@10         | scored case  |        **97.16%** |
| Internal nDCG@10      | scored case  |        **89.38%** |
| p50 / p95             | scored query | 792 ms / 1,244 ms |

The session and turn rows are deliberately shown together. Memongo retrieved
the relevant session very reliably, but exact turn targeting remains much
weaker and is an open quality problem.

### Release-contract result

The run passed official retrieval, internal retrieval, execution completeness,
and conversation-recall regression gates. It is **not reportable under
`longmemeval-release@1`**:

1. p95 was 1,244 ms, above the registered 1,000 ms threshold.
2. Build commit identity, monetary cost, and MongoDB Automated Embedding/vector
   operation accounting were incomplete.

This status is retained even when latency is not a product priority. It is part
of the pre-registered evidence contract and cannot be silently removed after a
run.

### Evidence

- [Aggregate result](../../benchmarks/results/final-2026-08-14/longmemeval-score-fusion-voyage-large-summary.json)
- [Sanitized completion excerpt](../../benchmarks/results/final-2026-08-14/longmemeval-score-fusion-voyage-large-sanitized-summary.log)
- Dataset SHA-256:
  `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`
- LongMemEval evaluator commit:
  `9e0b455f4ef0e2ab8f2e582289761153549043fc`

## Competitor Context

These public results answer different questions. A larger percentage does not
establish a win unless dataset, retrieval unit, top-k, answer model, judge, and
aggregation all match.

| System                                                                         |                                                  Public result | Measurement                                      | Directly comparable?                                          |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------: | ------------------------------------------------ | ------------------------------------------------------------- |
| Memongo                                                                        |                                                         98.57% | LongMemEval session RecallAny@10, retrieval only | Baseline                                                      |
| [Mem0](https://mem0.ai/research)                                               |                                                          94.4% | LongMemEval generated-answer accuracy            | No, answer generation and judging                             |
| [Zep / Graphiti](https://www.getzep.com/research/)                             |                                                          90.2% | LongMemEval answer accuracy                      | No, answer generation and judging                             |
| [Supermemory](https://supermemory.ai/research/longmembench/)                   |                                                            95% | LongMemEval overall Recall@15 with aggregation   | No, different top-k and aggregation                           |
| [Mastra Observational Memory](https://mastra.ai/research/observational-memory) |                                                            95% | LongMemEval end-to-end result                    | No, answer pipeline rather than retrieval-only session recall |
| [Letta Filesystem](https://www.letta.com/blog/benchmarking-ai-agent-memory/)   |                                                          74.0% | LoCoMo answer quality                            | No, different dataset and evaluator                           |
| [LangMem](https://github.com/langchain-ai/langmem)                             | No first-party LongMemEval result found in the August 16 audit | Framework documentation                          | No result to compare                                          |

Graphiti is the open-source graph framework behind Zep, so the Zep row is not
duplicated as a separate competitor score. Hindsight, Cognee, and Weaviate
Engram were also reviewed for public evidence, but no first-party result with a
matching Memongo retrieval protocol was found.

The defensible conclusion is narrow: **Memongo demonstrates excellent
session-level retrieval on this run.** The evidence does not establish that
Memongo is the world's best memory framework or that it beats generated-answer
systems.

## Selected MemPalace Retrieval Evidence

These rows are retrieval-lane comparisons against MemPalace committed artifacts.
They are not Mem0 claims and not judged-answer claims.

| Lane                                   | Metric         | Retrieval unit | Memongo | MemPalace | Status               |
| -------------------------------------- | -------------- | -------------- | ------: | --------: | -------------------- |
| LongMemEval raw session full 500       | RecallAny@5    | session        |  99.15% |    96.60% | Scoped retrieval win |
| LongMemEval held-out 450 hybrid no-LLM | RecallAny@5    | session        |  99.11% |    98.44% | Scoped retrieval win |
| LoCoMo raw session top-10              | average recall | session        |  91.71% |    60.29% | Scoped retrieval win |
| LoCoMo hybrid session top-10           | average recall | session        |  93.30% |    88.91% | Scoped retrieval win |
| ConvoMem raw message top-10            | average recall | message        | 100.00% |    92.87% | Scoped retrieval win |
| MemBench hybrid turn top-5             | hit@5          | turn           |  88.75% |    80.33% | Scoped retrieval win |

The previous LongMemEval full-500 hybrid no-LLM row is excluded from the launch
summary because it mixed MemPalace raw and rerank lanes in one line. It can be
reintroduced only as a separately worded Memongo-native retrieval row.

## Evidence Artifacts

Do not quote release-artifact hashes until raw predictions, scorer output, run
metadata, cost and operation accounting, build identity, and cleanup proof are
attached to a public GitHub Release.

## Operating Rules

See [Benchmark Operating Contract](benchmark-operating-contract.md).
