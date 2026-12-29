# Self-host Memongo

Memongo is data-plane memory you run next to your agents. This runbook describes the supported Memongo deployment layout for managed Atlas cloud and the Atlas Local parity stack.

## Components

1. MongoDB via managed Atlas cloud or `mongodb/mongodb-atlas-local:9.0.9@sha256:db2837cf73c51510939b832edd4a6a78e0fec7c2395a08e10f2b3aa0b90ebab6` (the digest pin in `docker/docker-compose.yml`; boot requires MongoDB 8.3 or later).
2. `apps/api` - stateless HTTP service.
3. Optional: `apps/web` and `apps/mcp`.

## Deployment contract

M2 is an intentional breaking change. Memongo serves retrieval only from a deployment that can run all of it, and refuses to start otherwise. There is no compatibility mode, and it never serves weaker retrieval while indexes build.

| Requirement                                                                                                                                                                                                             | Boot failure code                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The server is reachable                                                                                                                                                                                                 | `server-unreachable`                                                                                                                                                     |
| MongoDB 8.3 or later                                                                                                                                                                                                    | `server-version-unsupported`, `server-version-unreadable`                                                                                                                |
| Search index management (managed Atlas, or the Atlas Local image with mongot)                                                                                                                                           | `search-management-unavailable`                                                                                                                                          |
| Search index management privileges for the connecting user, read through `connectionStatus`                                                                                                                             | `search-privileges-denied`                                                                                                                                               |
| Automated Embedding (autoEmbed) on every vector index, with an Atlas Model key in `VOYAGE_API_KEY`                                                                                                                      | `autoembed-unavailable`                                                                                                                                                  |
| A replica set, because writes run in transactions                                                                                                                                                                       | A write fails with `TransactionUnsupportedError` (`TRANSACTION_UNSUPPORTED`)                                                                                             |
| Every index of the required-index manifest for the selected profile is READY, queryable and serving its manifest definition within one deadline (180 s by default; `MEMONGO_SEARCH_INDEX_READINESS_TIMEOUT_MS` sets it) | `index-absent`, `index-not-ready`, `index-failed`, `index-stale`, `index-type-mismatch`, `index-definition-rejected`, `index-metadata-unknown`, `boot-deadline-exceeded` |
| A configuration with no removed key                                                                                                                                                                                     | `config-removed`, `config-invalid`, `rerank-unsupported`                                                                                                                 |

Boot creates or updates Search indexes and waits for them. It never drops a Search index. When a requirement is unmet, the process exits with a typed `MemongoBootError`; `apps/api` does not bind. No URI, host, database name or secret appears in the diagnostics.

The database roles that give these privileges are in [database-roles.md](database-roles.md).

The capability table, with the index each retrieval lane needs and what it does when that index is unhealthy, is in [capability-matrix.md](capability-matrix.md#retrieval-capabilities).

### Preflight

Run preflight before replacing a binary or changing a deployment. It reports every unmet requirement for the configured deployment, writes nothing and starts no server:

```bash
bun run --filter @memongo/api preflight
```

The report is JSON on stdout. The exit code is 0 when boot would pass as is and 1 otherwise, with one entry per unmet requirement (one per failed collection for index listings). Run it with the same environment as the service.

`GET /ready` is the readiness probe. On each call it checks that MongoDB answers and reads the live status of the Search indexes: the chunks vector index and the same manifest. It never calls the embedding service, so it does not test the model key: the first search does. A 503 carries a `lanes` object; `lanes.manifest.message` lists the unmet indexes and requirements (the same manifest pass also checks the server version and Search privileges), cut at 300 characters. `GET /health` is liveness only.

### Upgrading from 3.0.2 to 4.0

Follow [Upgrading to 4.0](../../BEHAVIOR-CHANGES.md#upgrading-to-40). Upgrade the
server and the clients together. Stop every 3.0.2 process before the first
forget, because 3.0.2 can store a forgotten message again. Do the same after a
rollback and a new upgrade.

### First boot after an upgrade

The first M2 boot updates changed Search index definitions in place and creates new ones: `procedures_text`, `entity_autocomplete`, `episode_autocomplete` and `structured_mem_text` change, and `structured_mem_revisions_text` is new. Each update rebuilds that index. Boot waits up to the readiness deadline and fails with `index-not-ready` while one is still building; the build continues on the server, so start the service again. The connecting user needs the privilege to update Search indexes, or boot fails with `search-privileges-denied`. The full list of behavior changes is in [BEHAVIOR-CHANGES.md](../../BEHAVIOR-CHANGES.md).

### Local Atlas image

Local runs and CI use `mongodb/mongodb-atlas-local:9.0.9@sha256:db2837cf73c51510939b832edd4a6a78e0fec7c2395a08e10f2b3aa0b90ebab6`. The same pin is in `docker/docker-compose.yml`, `docker/compose.override.yaml` and the `ci.yml`, `publish.yml` and `e2e-nightly.yml` workflows. Tags can move, so an unpinned image is not a supported way to run Memongo. Change the tag and digest in all these places together.

### Rolling back to the prior binary

Rollback is a binary swap, with at most one index to drop first. Stop the M2 binary and start the prior one against the same database:

1. Stop the M2 API and its workers. M2 holds no state outside MongoDB.
2. If the `memory_quarantine` collection has the index `idx_memory_quarantine_ttl_pending_v2`, drop that index. The prior binary creates the same index under its old name and fails to boot while `_v2` exists.
3. Start the prior binary with its own configuration. Remove nothing else from MongoDB first.
4. Expect the prior binary to behave as it did before M2, including its weaker retrieval paths when an index is missing.

M2 boot creates Search indexes and updates their definitions. It drops no Search index and no collection, so no data has to be restored. Search indexes M2 created stay in place. An index whose definition M2 updated keeps the M2 definition until the prior binary's own boot rewrites it. No rolling upgrade is claimed: do not run M2 and the prior binary against one database at the same time.

## Configuration

- `MEMONGO_MONGODB_URI` - required for standalone API processes.
- `MEMONGO_API_KEY` - set in any untrusted network.
- `MEMONGO_API_SCOPED_KEYS` - optional JSON policy for narrower bearer tokens bound to explicit `agentId`, `scope`, and `scopeRef` values.
- `MEMONGO_API_PORT` / `MEMONGO_API_HOST` - bind address for `apps/api`.
- `VOYAGE_API_KEY` - required, because every vector index uses Automated Embedding. Use an Atlas Model key with the `al-...` prefix.

Connection budget defaults: all managers for the same MongoDB URI share one
client and therefore one bounded pool per server (`MEMONGO_MONGODB_MAX_POOL_SIZE`,
default 50, or 10 with `MEMONGO_SHARED_CLIENT=0`), the manager cache is LRU-capped (`MEMONGO_MANAGER_CACHE_MAX`,
default 50) with idle eviction (`MEMONGO_MANAGER_CACHE_IDLE_TTL_MS`, default
10 minutes) in every mode, and the standing memory-job sweep runs every
`MEMONGO_JOB_SWEEP_MS` (default 30 s) — writes still drain immediately.
Agent count no longer multiplies connections: connections are fixed per URI,
and standing poll traffic is capped by the bounded manager cache (<=50
sweeps per 30 s). Deployments
that relied on per-manager client isolation must set
`MEMONGO_SHARED_CLIENT=0` to opt out; in that mode an idle agent
re-bootstraps its manager (and reconnects) after the idle TTL, and pool
options are honored per manager instead of per URI (first-resolved options
win for a shared URI).

What a pool of 50 means for your deployment:

- The driver keeps one pool for each server. With a three-member replica set, one
  Memongo process can open up to 150 connections, 50 to each member. The driver adds
  up to two monitoring connections for each member.
- Atlas allows 500 connections per node on Free and Flex, and 1,500 on M10. At 50 per
  process that is fewer than 10 processes on Free or Flex, and fewer than 30 on M10.
  With more, set `MEMONGO_MONGODB_MAX_POOL_SIZE` lower.
- Connections opened in a burst stay open. To close idle ones, set
  `MEMONGO_MONGODB_MAX_IDLE_TIME_MS`.
- A pool opens two connections at a time, so the first burst of searches after a start
  is slower than later ones. `MEMONGO_MONGODB_MAX_CONNECTING` changes this.

Optional file config: `~/.memongo/memongo.json` or `MEMONGO_CONFIG_PATH`. See `apps/docs/guides/memory-config.mdx`.

### Documents missing from a search index

A MongoDB search index can report `READY` and still lack documents. Memongo looks
for them: for each agent it compares messages, their chunks, facts, procedures and
knowledge-base chunks with their text and vector indexes, and makes MongoDB index
the missing ones again. It changes the text and restores it in one transaction, so
no reader sees a difference and no field keeps a new value.

- It runs in the background of a process that has the agent open, every
  `MEMONGO_SEARCH_INDEX_REPAIR_MS` (default 6 hours, `0` turns it off). A check
  reads all of the agent's documents, but it embeds no text and changes
  none of them. In a local test, 12,000 messages took about a second.
- One run repairs at most 5,000 documents of a collection; `missing` then counts
  only those, and `reason` is `row-limit`. The next run takes the rest.
- A run that could not finish comes again after 30 minutes, then less often. A
  document that stays out is tried again after 30 minutes, 6 hours, then daily.
- Repaired documents are embedded again. The cost ledger counts them as `indexing`.
- With your own `mongot`, use 1.78.0 or later (the pinned Atlas Local image has 1.80.0).
  Older versions can miss an embedding when a document changes twice in quick
  succession, which is how the repair works.
- `GET /v1/status/detailed` shows the last run in `searchIndexRepair`: `checked`,
  `missing`, `repaired` and `unresolved` for each index, and a `reason` when an
  index was not checked or not finished. A gap also logs a warning.

It does not see: documents younger than 10 minutes, agents that no process has
open, rows without an `agentId`, a scope, a file path (chunks) or a document id
(knowledge base), events without a time, a document indexed with an older text, and a gap
on only one of several search nodes. Entities, episodes and fact revisions are not
checked.

### Reviewing held writes

A fact, procedure or knowledge-base document that matches the prompt-injection
patterns is not stored. It waits in a review queue, and is deleted after 30 days
without a decision. With an admin key, or in the web console:

1. List the queue: `GET /v1/admin/quarantine?scope=agent&scopeRef=agent:<agentId>&agentId=<agentId>&status=pending-review`.
2. Read `content`. If it says `truncated: true`, list again with that `quarantineId`.
3. Approve with `POST /v1/admin/quarantine/promote`, or discard with
   `POST /v1/admin/quarantine/reject`.

Documents that the automatic knowledge-base refresh holds are in the agent's own
scope, as above. The log line `KB auto-refresh complete` counts them. The screen is a
fixed pattern list, not a guarantee: see
[what it does not cover](../../BEHAVIOR-CHANGES.md#45-changes).

## Cost observability and telemetry controls

Per-tenant provider spend is recorded in the `memory_cost_ledger` collection
(one document per agent, UTC day, and channel) and surfaced as trailing
30-day sums on `GET /v1/status/detailed` under `costLedger`. Ledger writes
are fire-and-forget — a failed ledger write can never fail a memory
operation — and rows expire 90 days after their last update. Convert the
counters (LLM tokens, embedding operations) to dollars with the table in
`docs/platform/cost-model.md`.

Operation telemetry (`memory_telemetry`) is a separate, higher-volume
channel and has two operator controls, both resolved per emit so they can be
flipped without a restart:

- `MEMONGO_TELEMETRY_ENABLED` - set to `false`, `0`, `off`, or `no` to
  hard-disable every telemetry write (kill switch for incidents where the
  telemetry path itself is implicated). Any other value, including unset,
  keeps telemetry on.
- `MEMONGO_TELEMETRY_SAMPLE_RATE` - fraction of telemetry documents to emit,
  `0` to `1` (default `1`). Window aggregates read as counts ×
  `1 / rate`. Invalid values fall back to full emission; the cost ledger is
  never sampled regardless of this setting.

Memongo's automated semantic-search path uses
[MongoDB Automated Embedding](https://www.mongodb.com/docs/vector-search/crud-embeddings/automated-embedding/):
generally available on Atlas since August 2026, still a Preview feature on
self-managed MongoDB and Atlas Local.
Boot refuses a deployment that does not support it (`autoembed-unavailable`). Verify the upstream requirements for the deployment you use.

## MongoDB runtimes

Managed Atlas cloud:

```bash
export MEMONGO_MONGODB_URI="mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?appName=memongo"
export VOYAGE_API_KEY="al-your-atlas-model-api-key"
```

### Atlas without a database password (AWS IAM)

On AWS, Memongo can connect to Atlas as an IAM role, such as an ECS task role, so
there is no database password to store. This works with Atlas only; a self-managed
MongoDB keeps its user and password.

1. In Atlas, add a database user with the authentication method **AWS IAM**, type
   **Role**, and the ARN of the role that Memongo runs as. Give it the two roles
   in [database-roles.md](database-roles.md).
2. Use an address without a user or password:

   ```bash
   export MEMONGO_MONGODB_URI="mongodb+srv://<cluster>.mongodb.net/?authSource=%24external&authMechanism=MONGODB-AWS&appName=memongo"
   ```

3. Install `@aws-sdk/credential-providers` next to `mongodb`. The MongoDB driver
   reads the role's credentials through it and cannot connect without it. In your
   own project, `npm install @aws-sdk/credential-providers`. The Memongo image does
   not contain it, so extend the image:

   ```dockerfile
   FROM ghcr.io/romiluz13/memongo:4
   RUN npm install --prefix /aws @aws-sdk/credential-providers
   ENV NODE_PATH=/aws/node_modules
   ```

The driver refuses an address that has both `MONGODB-AWS` and AWS keys in it: AWS
keys belong in the environment, where the AWS package finds them. We have not tested a
real sign-in from AWS to Atlas. See MongoDB's guides for [Atlas](https://www.mongodb.com/docs/atlas/security/aws-iam-authentication/)
and the [Node.js driver](https://www.mongodb.com/docs/drivers/node/current/security/authentication/aws-iam/).

### Atlas Local

```bash
export VOYAGE_API_KEY="al-your-atlas-model-api-key"
docker compose -f docker/docker-compose.yml up -d
export MEMONGO_MONGODB_URI="mongodb://127.0.0.1:27017/?directConnection=true"
```

Use managed Atlas cloud for benchmark/control runs and Atlas Local for local reproducibility.

## Migrating retained diagnostics to ordinary collections

Older Memongo versions created `memory_telemetry` and `access_events` as
time-series collections. Current versions write ordinary collections with a
TTL index on `ts`; startup leaves existing time-series collections untouched,
so retained history keeps working but stays on the old layout. The offline
converter moves that history during a maintenance window. Stop application
writes and external DDL for the target database until conversion finishes:

```bash
export MEMONGO_MONGODB_URI="mongodb://..."
bun scripts/migrate-diagnostics-to-ordinary.ts --state /tmp/migrate-state.json
```

- Default mode is a dry run: it reports what it would do, mutates nothing,
  and writes no state file. Add `--apply` to convert, `--abort` to clean up.
- The tool requires MongoDB 9 or newer with FCV 9 or newer. This is a minimum
  gate, not certification of untested future releases; namespace, digest, UUID,
  and command checks still fail safely if the server does not support the
  required behavior. The tested baseline is MongoDB 9.0.0-rc0 with FCV 9.
- Each surface is copied into a `...__ordinary_candidate` collection under a
  snapshot session, verified against a pinned digest of the source, then
  installed by renaming over the source. The state file records every step,
  so an interrupted `--apply` reconciles the observed namespaces before it
  resumes or safely restarts an incomplete copy.
- Time-series `_id` values are not unique (duplicates and missing values
  occur). The conversion assigns fresh unique `_id` values and preserves
  every other field byte-for-byte; the digest check proves payload equality
  before the install step.
- Canonical retention is 7 days for telemetry and 30 days for access events
  (the values the engine enforces at startup). If a source carries a
  different TTL, the run stops with the source unchanged; pass
  `--accept-retention-change` to adopt the canonical value.
- `--abort` drops only candidate collections whose UUID matches the state
  file. Once a surface is installed, abort refuses: the rename already
  removed the time-series source, and the ordinary collection is the data.

`MEMONGO_MONGODB_DATABASE` (default `memongo`) and
`MEMONGO_MONGODB_COLLECTION_PREFIX` (default `memongo_`) select the target
names and must match the values the deployment uses.

## Running the API

```bash
cd /opt/memongo
bun install --frozen-lockfile
export MEMONGO_MONGODB_URI="mongodb://..."
export MEMONGO_API_KEY="your-secret-key"
export MEMONGO_API_HOST="0.0.0.0"
cd apps/api && bun run start
```

The API defaults to `127.0.0.1` (loopback only). To bind a non-loopback address you must also set `MEMONGO_API_KEY` (or `MEMONGO_API_SCOPED_KEYS`) so the server is authenticated. Without auth, the server refuses to start on a non-loopback bind to prevent unauthenticated network access to all memories.

If you have a trusted network and need no auth (e.g. behind a gateway), set both `MEMONGO_ALLOW_INSECURE_NO_AUTH=true` and `MEMONGO_ALLOW_INSECURE_REMOTE=true` to explicitly accept the risk.

Put TLS termination and your preferred ingress in front of `apps/api` when exposing it outside localhost.

## Docker

Inside a Docker container the app **must** bind `0.0.0.0` — binding `127.0.0.1` inside the container's network namespace makes it unreachable from outside, even with `-p` port publishing. The compose files and `apps/api/Dockerfile` set `MEMONGO_API_HOST=0.0.0.0` for this reason. The published image does not: with `docker run`, add `-e MEMONGO_API_HOST=0.0.0.0`.

The security boundary in Docker is the **port publish** and the **auth layer**, not the app's bind address:

```bash
# Safe: host-only access + auth
docker run -p 127.0.0.1:3847:3847 \
  -e MEMONGO_MONGODB_URI="mongodb+srv://..." \
  -e MEMONGO_API_KEY="your-long-random-token" \
  memongo-api

# Public exposure: put a reverse proxy (Caddy/Nginx/Traefik) in front
# and let it handle TLS + rate limiting
```

The `docker/compose.yaml` already publishes to `127.0.0.1` on the host and requires `MEMONGO_API_KEY`. The guardrail enforces auth at startup: if `MEMONGO_API_KEY` is not set, the container refuses to start with a clear error message listing all remediation options.

## Scoped API keys

`MEMONGO_API_KEY` is the admin bearer token. For agent-facing integrations, prefer a scoped token so a valid client cannot freely choose another agent or memory namespace:

```bash
export MEMONGO_API_SCOPED_KEYS='[
  {
    "token": "agent-facing-secret",
    "agentIds": ["codex"],
    "scopes": ["workspace"],
    "scopeRefs": ["/opt/workspaces/memongo"]
  }
]'
```

Requests using a scoped token must send the matching `agentId`, `scope`, and `scopeRef` explicitly. Use `MEMONGO_API_KEY` only for admin operators, migrations, and trusted local development.

`MEMONGO_API_SCOPED_KEYS` is fail-closed: invalid JSON, an empty policy list, or a token without at least one constraint prevents the API from starting. This avoids accidentally exposing `/v1` routes because of a malformed scoped-key config.

## Health checks

- Liveness: `GET /health`
- Readiness: `GET /ready`
- OpenAPI: `GET /openapi.json`
- Memory status: `GET /v1/status`
- Contract proof: `bun run proof-pack`

## MCP

MCP is stdio; the host process spawns `apps/mcp` and sets `MEMONGO_API_URL` to your API base URL.
