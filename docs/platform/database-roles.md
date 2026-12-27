# Database roles

Give the user that Memongo connects as two built-in roles, on the Memongo
database only (`MEMONGO_MONGODB_DATABASE`, default `memongo`):

```js
db.getSiblingDB("admin").createUser({
	user: "memongo",
	pwd: passwordPrompt(),
	roles: [
		{ role: "readWrite", db: "memongo" },
		{ role: "dbAdmin", db: "memongo" },
	],
})
```

Memongo does not need `atlasAdmin` or any `*AnyDatabase` role. Atlas database
users are created in Atlas, not with `createUser`: give the user the same two
roles on the Memongo database (not tested on Atlas).

## Why both

- `readWrite` covers reading and writing documents, creating collections and
  indexes, and creating, updating, listing and dropping Search indexes.
- `dbAdmin` adds `collMod`. Memongo sends it when something has changed since
  the database was created: a schema validator from an older release, or a
  different retention period (`MEMONGO_EPISODES_RETENTION_DAYS`,
  `memory.mongodb.relevance.retention.days` or `memory.mongodb.memoryTtlDays`).
  `dbAdmin` alone cannot read documents.

Source: [built-in roles](https://www.mongodb.com/docs/manual/reference/built-in-roles/).

With `readWrite` alone, a new database works. Later:

- after an upgrade that changes a schema validator, Memongo still starts, logs
  `schema validation NOT active` and leaves that collection unvalidated;
- after a change to a retention period, Memongo refuses to start with
  `not authorized ... to execute command { collMod: ... }`.

A user that cannot write is refused at start: on a new database with
`not authorized ... to execute command { create: ... }`, on an existing one
with `search-privileges-denied`.

## What neither role gives

- `/v1/stats` reports index usage from `$indexStats`, which needs the
  `indexStats` action. The server runs without it and that list is empty.
- `scripts/migrate-diagnostics-to-ordinary.ts` reads a server parameter
  (`getParameter`), so it fails as this user. Run that one-off script with an
  administrator.
- `scripts/mongodb-cluster-preflight.ts` asks for every user's running
  operations (`$currentOp`), which these roles do not allow.

## What was tested

On a local `mongodb-atlas-local` 9.0.9 with access control on, with a
placeholder embedding key, so nothing was embedded:

- with both roles: start on an empty database, add, structured and procedure
  writes, recall of a conversation, status, stats, sync, jobs, quarantine
  list, traces and tenant erase; a changed validator and a changed retention
  period were both applied;
- with `readWrite` only: the two failures above;
- with `read` only: the refusals above.

Not tested: Atlas, search and consolidation (both need embeddings),
conversation import, forget, and a custom role with only the single actions.
