# Memongo

<p align="center">
  <img src="./docs/assets/README-hero.png" alt="Memongo - MongoDB-native long-term AI memory" width="100%">
</p>

<p align="center">
  <strong>Long-term memory for AI agents, in one MongoDB. No vector store, graph database or queue to run beside it.</strong>
</p>

<p align="center">
  <a href="https://github.com/romiluz13/memongo/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/romiluz13/memongo/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://www.npmjs.com/package/@memongo/client"><img alt="npm version" src="https://img.shields.io/npm/v/%40memongo%2Fclient?label=npm"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://glama.ai/mcp/servers/romiluz13/Memongo"><img alt="Memongo MCP server on Glama" src="https://glama.ai/mcp/servers/romiluz13/Memongo/badges/score.svg"></a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="./apps/docs/concepts/architecture.mdx">Architecture</a> ·
  <a href="./apps/docs/api/overview.mdx">API</a> ·
  <a href="./docs/benchmarks/BENCHMARKS.md">Benchmarks</a> ·
  <a href="./BEHAVIOR-CHANGES.md#upgrading-to-40">Upgrading to 4.0</a>
</p>

Agents forget everything between sessions. Memongo keeps every conversation turn, finds the ones that matter for the next question, and hands your model a dated, sourced context that fits a token budget.

```ts
import { MemongoClient } from "@memongo/client"

const memory = new MemongoClient({
	baseUrl: "http://127.0.0.1:3847",
	apiKey: "local-dev-secret",
	userId: "dana",
})

// March, April and June: three separate conversations.
await memory.writeEvent({
	sessionId: "march",
	role: "user",
	body: "I live in Haifa and work as a nurse.",
	timestamp: "2026-03-02T09:00:00Z",
})
await memory.writeEvent({
	sessionId: "april",
	role: "user",
	body: "I'm allergic to peanuts, so check every recipe.",
	timestamp: "2026-04-11T18:00:00Z",
})
await memory.writeEvent({
	sessionId: "june",
	role: "user",
	body: "Big news: I moved to Berlin last week and started at the Charité hospital.",
	timestamp: "2026-06-20T08:00:00Z",
})

const { rendered } = await memory.buildContextBundle({
	query: "Where does the user live now, and what must dinner avoid?",
})
```

`rendered` is text you put in the prompt. This is the real output a few seconds after saving, with the event ids shortened:

```text
## Conversation Evidence
"3 conversation turns, oldest first."
- [user] [2026-03-02 09:00] "User: I live in Haifa and work as a nurse." ("events/0bb2bb9b…")
- [user] [2026-04-11 18:00] "User: I'm allergic to peanuts, so check every recipe." ("events/dcc9a580…")
- [user] [2026-06-20 08:00] "User: Big news: I moved to Berlin last week and started at the Charité hospital." ("events/49dce552…")
```

The evidence arrives oldest first, so the model can see that Berlin replaced Haifa. No generative model was called to store or to find any of it.

## Quickstart

You need Docker and an [Atlas Model API key](https://www.mongodb.com/docs/voyageai/management/api-keys/) (it starts with `al-`).

```bash
curl -O https://raw.githubusercontent.com/romiluz13/memongo/main/docker/quickstart.yml
VOYAGE_API_KEY=al-your-key docker compose -f quickstart.yml up -d --wait
npm install @memongo/client
```

`--wait` returns once the API's `/ready` answers 200. If it fails, `docker compose -f quickstart.yml logs api` shows why; after an outage that has since ended, run it again. MongoDB and the Memongo API now run on `127.0.0.1:3847`, and the snippet above works as it stands. MongoDB embeds and indexes a new memory in the background, so give it a few seconds before you search for it (we saw 7 to 13 seconds on a busy laptop).

**Pass a `userId` to remember across conversations.** It makes one memory per user, over all of their sessions. A `sessionId` without a `userId` or `scope` keeps the memory inside that one session, so the next conversation does not find it.

**Vercel AI SDK**: give a model memory without changing your prompts. See [@memongo/tools](packages/tools/README.md).

```ts
import { withMemongo } from "@memongo/tools"
```

**Claude, Cursor and other MCP clients**: see [@memongo/mcp](apps/mcp/README.md).

```bash
MEMONGO_API_URL=http://127.0.0.1:3847 MEMONGO_API_KEY=local-dev-secret npx -y @memongo/mcp
```

To work from source, or to use your own MongoDB, follow the [full quickstart](apps/docs/quickstart.mdx).

## What makes it different

- **One database.** Turns, facts, procedures, knowledge-base chunks, episodes and graph links live in MongoDB with their text index, vector index, history and access scope. There is no second store to keep in sync, and writes are transactions.
- **Evidence before summaries.** Raw turns are kept, and search returns them with their date and source. Facts are an extra layer that can be traced to the turn it came from.
- **Facts have history.** Each fact carries the time it held. An older statement that is processed late goes to history and does not overwrite the current value. A fact the user said only once is listed as unconfirmed, for you to confirm, correct or reject.
- **No silent fallback.** A search that cannot run fails with a typed error. An empty answer means nothing matched. A [source check](scripts/ci/check-no-fallbacks.ts) enforces this in CI.
- **Built for many users.** Every memory has a scope: `session`, `user`, `agent`, `workspace`, `tenant` or `global`. A `userId` means that user's memory, and `forget` deletes a message with what was built from it. An operator can erase one user while the agent's other users keep working, and the answer lists what it could not reach. Erasing an agent's memory blocks the reads and writes that race with it.

## How it works

```mermaid
flowchart LR
  A["Your agent<br/>SDK · AI SDK · MCP · HTTP"] --> B["Memongo API"]
  B -->|"write turn"| C[("MongoDB")]
  C -->|"embeds and indexes"| C
  B -->|"vector + text search, fused in MongoDB"| C
  B -->|"dated evidence within a token budget"| A
```

## Measured, not claimed

We gave the same model three kinds of memory and asked it all 500 LongMemEval-S questions, with Memongo 4.5.3 at its default settings:

| Memory given to the model              | Official grader | DeepSeek grader | Prompt tokens per question |
| -------------------------------------- | --------------: | --------------: | -------------------------: |
| The whole chat history                 |     460 (92.0%) |     467 (93.4%) |                    104,949 |
| **Memongo**                            | **447 (89.4%)** | **456 (91.2%)** |                  **4,650** |
| Plain vector search over the same text |     450 (90.0%) |     456 (91.2%) |                      4,043 |

The counts are correct answers out of 500. What that shows, and what it does not:

- Memongo **loses to the whole history** (447 against 460 with the official grader, p = 0.015) and uses 4.4% of its prompt tokens. Embedding the history costs extra: with one question per history, as in this test, we estimate that Memongo costs more in total.
- Its search is **not more accurate than plain vector search** here: no difference was detected (447 against 450, p = 0.73).
- What Memongo adds to a vector index is the rest of a memory system: scopes, fact history, sources, forgetting, and typed errors, in one database.
- DeepSeek V4.1 Flash wrote the answers. The official grader is LongMemEval's own, `gpt-4o-2024-08-06`, and it is stricter here than DeepSeek grading the same answers. Do not compare these numbers with another product's unless the answer model and token budget match.
- No other memory framework was part of this test, so it shows no win over them.

Method, limits and other results: [Benchmark evidence](docs/benchmarks/BENCHMARKS.md).

## Requirements and status

**Active.** 4.0 is a breaking release: read [Behavior changes](BEHAVIOR-CHANGES.md) before upgrading.

- MongoDB 8.3 or later as a replica set or Atlas cluster, with Search and Automated Embedding. Memongo refuses to start on anything less and names what is missing. See the [deployment contract](docs/platform/self-host.md#deployment-contract).
- [MongoDB Automated Embedding](https://www.mongodb.com/docs/vector-search/crud-embeddings/automated-embedding/) is generally available on Atlas since August 2026. On self-managed MongoDB and Atlas Local it is still a Preview feature: use those for development and evaluation.
- Node.js 22.24 or later for the npm packages.

| Package                                                  | Use it for                                      |
| -------------------------------------------------------- | ----------------------------------------------- |
| [@memongo/client](packages/client/README.md)             | TypeScript client for the HTTP API              |
| [@memongo/tools](packages/tools/README.md)               | Vercel AI SDK and OpenAI middleware and tools   |
| [@memongo/mcp](apps/mcp/README.md)                       | MCP server                                      |
| [@memongo/pi-extension](packages/pi-extension/README.md) | Pi coding agent                                 |
| [@memongo/memory](packages/memongo-memory/README.md)     | The engine in your own process, without the API |

More: [Configuration](apps/docs/guides/memory-config.mdx) · [Self-hosting](docs/platform/self-host.md) · [Memory taxonomy](apps/docs/concepts/memory-taxonomy.mdx) · [Company Brain guide](apps/docs/guides/company-brain.mdx) · [Release gate](docs/platform/PRODUCTION-READY.md)

## Also by me

- [Hybrid-Search-RAG](https://github.com/romiluz13/Hybrid-Search-RAG): hybrid search, knowledge bases and agent memory on MongoDB.
- [agent_with_memory](https://github.com/romiluz13/agent_with_memory): memory for LangChain agents that users can see, correct and delete.
- [jevmory](https://github.com/romiluz13/jevmory): coding-agent memory made of verbatim quotes, plus an audit of your memory file.

## License

Apache-2.0. See [LICENSE](LICENSE).
