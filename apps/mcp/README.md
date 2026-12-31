# @memongo/mcp

MCP server for [Memongo](https://github.com/romiluz13/memongo) — exposes
MongoDB-native long-term AI memory (recall, write, lifecycle, import, jobs,
benchmarks) to any MCP-capable agent. It is a thin adapter over the Memongo
HTTP API: every tool call goes through `MEMONGO_API_URL`.

## Install and run

```sh
npx -y @memongo/mcp
```

Or install globally:

```sh
npm install -g @memongo/mcp
memongo-mcp
```

## Configuration

| Variable                    | Default                 | Description                                                                                                                                                                                                   |
| --------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEMONGO_API_URL`           | `http://127.0.0.1:3847` | Base URL of the Memongo HTTP API.                                                                                                                                                                             |
| `MEMONGO_API_KEY`           | —                       | API key sent as `Authorization: Bearer`.                                                                                                                                                                      |
| `MEMONGO_USER_ID`           | —                       | Pins the server to one user's memory. See [One user per server](#one-user-per-server).                                                                                                                        |
| `MEMONGO_MCP_TRANSPORT`     | `stdio`                 | `stdio` (default) or `http`.                                                                                                                                                                                  |
| `MEMONGO_MCP_HTTP_PORT`     | `3110`                  | Port for the HTTP transport.                                                                                                                                                                                  |
| `MEMONGO_MCP_HTTP_HOST`     | `127.0.0.1`             | Bind address for the HTTP transport.                                                                                                                                                                          |
| `MEMONGO_MCP_AUTH_TOKEN`    | —                       | Client credential for the HTTP transport (`Authorization: Bearer`). Required for non-loopback binds.                                                                                                          |
| `MEMONGO_MCP_ADMIN_TOKEN`   | —                       | Optional admin credential; requests bearing it unlock admin tools (with `MEMONGO_MCP_ADMIN=1`).                                                                                                               |
| `MEMONGO_MCP_ALLOWED_HOSTS` | —                       | Comma-separated extra hostnames the `Host` header (and browser `Origin`) may carry; needed behind reverse proxies.                                                                                            |
| `MEMONGO_MCP_ADMIN`         | off                     | `1`/`true` also registers admin/benchmark tools (status, jobs, traces, relevance/benchmark suites).                                                                                                           |
| `MEMONGO_MCP_ALIASES`       | off                     | `1`/`true` registers `memongo_recall_messages`. The `memongo_memory_*` and `memongo_import_conversation_history` aliases also require `MEMONGO_MCP_ADMIN=1` and the admin credential over authenticated HTTP. |
| `MEMONGO_MCP_ALLOW_FORGET`  | off                     | `1`/`true` also registers `memongo_forget`, which deletes memories for good. See [Forget and retract](#forget-and-retract).                                                                                   |

By default only the 13 core tools are advertised (`memongo_search`,
`memongo_search_detailed`, `memongo_add`, `memongo_write_event`,
`memongo_write_structured`, `memongo_recall_conversation`,
`memongo_build_context_bundle`, `memongo_profile`, `memongo_state_unified`,
`memongo_self_edit`, `memongo_memory_feedback`, `memongo_extract`,
`memongo_retract`) so MCP hosts
pay prompt tokens only for the write -> extract -> recall loop. Every tool
returns `structuredContent` alongside the text serialization of its JSON
result.

Every tool that returns stored text carries a top-level untrusted-memory
provenance notice: search, recall, profile, context bundle, file read, lifecycle
get (including its memory-get alias) and history, active slate, discovery,
unified state, chain trace, novelty scan, relevance explain, held writes, the
preview of a forget, consolidate (it returns message texts), recall traces, access
trends, jobs, status, and the tools that return the item they changed: lifecycle
update and delete, procedure outcome and memory feedback.
History, held writes, access trends and the lists of recall traces and jobs are
lists, so their text result is `{ provenance, items }`. The notice appears in both JSON text and `structuredContent`; nested
provenance remains intact. It is advisory model context, not an authorization
check or a guarantee against prompt injection.

The MCP `memongo_quarantine_list` tool rejects a provided status outside
`pending-review`, `promoting`, `promoted`, and `rejected` with `isError: true`
before calling the API. The HTTP endpoint also rejects an unsupported status
with `400`. Omit `status` to list all stages; an empty `?status=` is invalid.

## Forget and retract

`memongo_retract` is a core tool: it marks memories as no longer true and keeps their history.

`memongo_forget` deletes memories for good. It is offered only with `MEMONGO_MCP_ALLOW_FORGET=1` and carries `destructiveHint`. The first call returns a preview, the second sends its token. One agent can make both calls, so the preview protects nobody from the agent: set the switch only where an agent may delete. Over HTTP, anyone with a server token gets the tools the switch turned on. A write returns the bare event id: put `events/` in front of it. Documents, `conversation:` locators, graph ids and memory files are refused. A fact can come back while its message stays. Documents and memory files are not checked; remove the text at its source. Backups and files on disk are not touched.

## One user per server

With `MEMONGO_USER_ID=dana`, every call reads and writes scope `user`, ref `user:dana`. The tools offer the model no `agentId`, `scope` or `scopeRef`, and an argument naming another owner is refused. A value that is set but blank stops the server at startup. Tools that no scope can limit (self edit, erasure, jobs, traces) and conversation import, which reads a shared workspace file, are still listed and answer with a refusal. A handle of another agent is refused (a 3.x server does not check this). A pinned server changes only the memory of `user:dana`. It reads that memory, plus the agent's documents if its API key allows them: the admin key does, and a scoped key needs `agent:<agentId>` of the API server's default agent in `scopeRefs`, `agent` in `scopes` when it lists scopes, and no `agentIds`. It reads no other memory outside `user:dana`, even what was written before the pin.

**The pin is per process, not per caller.** A shared HTTP server cannot tell its callers apart (its tokens only separate standard from admin), so every caller of a pinned server is that one user. Run one server per user. Without a pin, the model chooses `agentId`, `scope` and `scopeRef` itself, and a `userId` argument is refused, except by `memongo_erase_user`, which deletes that user.

## stdio transport (default)

stdio is the default and intended for local, single-client use per the MCP
spec. Example client config (Claude Code, Cursor, Pi, etc.):

```json
{
	"mcpServers": {
		"memongo": {
			"command": "npx",
			"args": ["-y", "@memongo/mcp"],
			"env": {
				"MEMONGO_API_URL": "http://127.0.0.1:3847",
				"MEMONGO_API_KEY": "..."
			}
		}
	}
}
```

## Streamable HTTP transport

For remote or sandboxed agents, opt into the MCP Streamable HTTP transport
(spec 2025-03-26+; the legacy SSE transport is not supported):

```sh
MEMONGO_MCP_TRANSPORT=http MEMONGO_MCP_HTTP_PORT=3110 memongo-mcp
```

The server listens on `http://127.0.0.1:3110/mcp` and speaks stateless
request/response JSON (no session state, no SSE stream required). It still
calls the same Memongo HTTP API — this is a transport adapter, not a second
server implementation.

Point a remote MCP client at `http://<host>:3110/mcp`.

### Authentication

The HTTP transport authenticates callers with a dedicated bearer credential —
distinct from `MEMONGO_API_KEY`, which authenticates this server to the
upstream API and says nothing about who may call this endpoint:

- `MEMONGO_MCP_AUTH_TOKEN` — when set, every request must present
  `Authorization: Bearer <token>`; anything else gets `401` with
  `WWW-Authenticate: Bearer` (the MCP authorization spec's minimum).
  Comparisons are constant-time. A non-loopback bind refuses to start
  without this token.
- `MEMONGO_MCP_ADMIN_TOKEN` — optional admin credential. Requests bearing it
  get the admin tool scope (when `MEMONGO_MCP_ADMIN=1`); the standard token
  never does. `MEMONGO_MCP_ADMIN=1` without an admin token leaves admin
  tools unreachable over HTTP (fail closed).
- No token + loopback bind — local-trust mode, unchanged for development.

Every request (all paths) is also checked against the `Host` header — and
against `Origin` when a browser sends one — returning `403` on mismatch as a
DNS-rebinding defense. Loopback binds allow the loopback names
(`localhost`, `127.0.0.1`, `::1`); a specific non-loopback bind allows its
own hostname; wildcard binds (`0.0.0.0`) allow nothing implicitly, so
declare names via `MEMONGO_MCP_ALLOWED_HOSTS` (reverse proxies rewrite
`Host` to the public name).

## Development (from a monorepo checkout)

```sh
bun install
bun run build
bun run test
node dist/server.js
```

## License

Apache-2.0

Detailed search preserves provided `searchMode` and `searchConfig` constraints
for API validation. Invalid values produce a tool error with the default
non-silent client. An explicitly injected `silent: true` client retains empty
results with a degradation marker. Other top-level numeric and boolean controls
still use the existing type filtering.

The `memongo-mcp` launcher resolves symbolic links before checking its entrypoint, so npm bin links start the stdio server. Importing the package keeps startup explicit.
