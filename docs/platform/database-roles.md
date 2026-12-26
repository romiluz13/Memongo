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

Memongo does not need `atlasAdmin` or any `*AnyDatabase` role.

## Why both

- `readWrite` covers reading and writing documents, creating collections and
  indexes, and creating, updating and listing Search indexes.
- `dbAdmin` adds `collMod`. Memongo sends it when something has changed since
  the database was created: a schema validator from an older release, or a
  different retention period. `dbAdmin` alone cannot read documents.

Source: [built-in roles](https://www.mongodb.com/docs/manual/reference/built-in-roles/).

With `readWrite` alone, a new database works. Later:

- after an upgrade that changes a schema validator, Memongo still starts, logs
  `schema validation NOT active` and leaves that collection unvalidated;
- after a change to the quarantine retention period, Memongo refuses to start
  with `not authorized ... to execute command { collMod: ... }`.

A user without Search index privileges (for example `read`) is refused at start
with `search-privileges-denied`.

## One thing neither role gives

`/v1/stats` reports index usage from `$indexStats`, which needs the
`indexStats` action. Without it everything else works and that list is empty.

## What was tested

On a local `mongodb-atlas-local` 9.0.9 with access control on, with no
embedding key:

- with both roles: start on an empty database, add, structured and procedure
  writes, recall of a conversation, status, stats, sync, jobs, quarantine
  list, traces and tenant erase; a changed validator and a changed quarantine
  retention were both applied;
- with `readWrite` only: the two failures above;
- with `read` only: the refusal above.

Not tested: Atlas (its database users have their own role list; `readWrite`
and `dbAdmin` scoped to one database exist there), search and consolidation
(both need embeddings), conversation import, forget, and a custom role with
only the single actions.
