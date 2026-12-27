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
- **Facts have history.** Each fact carries the time it held. An older statement that is processed late goes to history and does not overwrite the current value.
- **No silent fallback.** A search that cannot run fails with a typed error. An empty answer means nothing matched. A [source check](scripts/ci/check-no-fallbacks.ts) enforces this in CI.
- **Built for many users.** Every memory has a scope: `session`, `user`, `agent`, `workspace`, `tenant` or `global`. A `userId` means that user's memory, and `forget` deletes a message with what was built from it. Erasing an agent's memory blocks the reads and writes that race with it.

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

What reaches the model decides the answer, so that is what we measure: for how many questions does the default context contain **every** turn needed for the answer, in full?

| 30 LongMemEval-S questions, default settings | All evidence delivered | Context size |
| -------------------------------------------- | ---------------------: | -----------: |
| Build before this work (`3f36a8cec3`)        |                   6.7% |   432 tokens |
| **3.0**                                      |              **83.3%** | 3,962 tokens |
| 3.0 with `tokenBudget: 8000`                 |              **90.0%** | 7,528 tokens |

The old build does better with its best settings (60.0% at 2,452 tokens); 3.0 still leads, with 7 questions better and none worse (exact test, p = 0.016). The questions were set aside before the work started on them and run once. This is evidence delivery, **not answer accuracy**, on a small sample, and we have not yet run other frameworks under the same conditions. Method, limits and older results: [Benchmark evidence](docs/benchmarks/BENCHMARKS.md).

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

## License

Apache-2.0. See [LICENSE](LICENSE).
