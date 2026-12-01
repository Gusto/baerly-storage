---
title: Cheat sheet
audience: integrator
summary: One-screen quick reference — verbs, modifiers, errors, and the HTTP wire. The thing to show someone in 30 seconds.
last-reviewed: 2026-11-25
tags: [quickref, integrator]
related: ["add-to-existing-cf-worker.md", "auth.md"]
---

# Cheat sheet

The fastest tour of the public surface. For the full reference (recipes, adapter factories, observability fields) read [`packages/server/API.md`](../../packages/server/API.md), published as `node_modules/@gusto/baerly-storage/dist/API.md`.

## Define the backend

```ts
// baerly.config.ts
import { defineConfig } from "@gusto/baerly-storage/config";

export default defineConfig({
  app: "tickets",
  tenant: "main", // required: default tenant pin
  auth: "none", // required: "none" | "shared-secret" (custom verifiers go on the adapter factory's `verifier:`)
  collections: { tickets: {} }, // add a `schema:` to type + validate rows
  target: "cloudflare", // or "node"
});
```

## Verbs

`db.collection(name)` carries the common-case verbs directly. `.where(...)` / `.order(...)` / `.limit(...)` return a `Query<T>` for bulk-by-predicate work. Terminals fire I/O on the spot.

| Verb                 | On                 | Returns                                         |
| -------------------- | ------------------ | ----------------------------------------------- |
| `.first()`           | Collection / Query | `T \| undefined`                                |
| `.all()`             | Collection / Query | `T[]`                                           |
| `.count()`           | Collection / Query | `number`                                        |
| `.get(id)`           | Collection         | `T \| undefined`                                |
| `.insert(doc)`       | Collection         | `{ _id }` — UUIDv7; caller may supply `_id`     |
| `.update(id, patch)` | Collection         | `{ modified }` — JSON-merge-patch (RFC 7386)    |
| `.replace(id, doc)`  | Collection         | `void` — whole-doc overwrite; throws `NotFound` |
| `.delete(id)`        | Collection         | `{ deleted }`                                   |
| `.update(patch)`     | Query (bulk)       | `{ modified: N }`                               |
| `.delete()`          | Query (bulk)       | `{ deleted: N }`                                |

```ts
await db.collection("tickets").insert({ status: "open", title: "ship it" });
await db.collection("tickets").update("01HQ…", { status: "closed" });
await db.collection("tickets").where({ status: "open" }).all();
await db.collection("tickets").where({ status: "closed" }).delete(); // bulk
```

By-`_id` work goes through `.get/.update/.replace/.delete(id)`, **not** `.where({ _id })` — `_id` is excluded from the predicate path and won't typecheck.

## Modifiers (`.where(...)`)

Two shapes, both legal; chained `.where(...).where(...)` AND-merges.

```ts
.where({ status: "open" })                         // equality (implicit AND)
.where({ "assignee.team": "platform" })            // dotted path
.where(q => q.gte("count", 1).lt("count", 10))     // callback DSL
.where(q => q.in("status", ["open", "pending"]))
```

The `PredicateBuilder` vocabulary is exactly: `eq` `gt` `gte` `lt` `lte` `in`. Anything else (`or`, `not`, `ne`, `regex`, `exists`) does not exist and won't typecheck. Pair with `.order({ field: "asc" | "desc" })` and `.limit(n)`. `order` is a total order: `null` or missing, then numbers, strings, booleans, objects, arrays; `desc` reverses all of it; rows with equal keys order by `_id`.

## Errors

One class, `BaerlyError`. Discriminate by `.code` (survives realm boundaries), never `instanceof` chains.

| `code` | HTTP | When |
| --- | --- | --- |
| `InvalidConfig` | 400 | Bad config/input (bucket, malformed predicate, document > 1 MiB) |
| `SchemaError` | 400 | JSON shape invalid (incl. nested > 100 levels) or bound schema rejected the doc |
| `WriteConflict` | 409 | Lost a write race; re-read, then retry (`retriable`) |
| `AlreadyExists` | 409 | `insert` `_id` collision (duplicate `_id`); never retry |
| `AmbiguousCommit` | 409 | A committing create may be durable, but its outcome could not be resolved |
| `CapacityExceeded` | 409 | Collection or request is past what this host can hold or read; not retriable unchanged — narrow the query or delete rows |
| `MaintenancePending` | 503 | Write refused while maintenance catches up; wait `retryAfter` seconds (`Retry-After` header), then repeat |
| `Unauthorized` | 401 | Verifier returned no identity |
| `AccessDenied` | 403 | S3 403 or bucket policy denied |
| `NotFound` | 404 | Row by id not found |
| `PayloadTooLarge` | 413 | Body > 1 MiB |
| `UnsupportedMediaType` | 415 | `POST` / `PATCH` / `PUT` body not sent as `application/json` |
| `UnsatisfiablePredicate` | 400 | Well-formed predicate that contradicts itself |
| `CursorExpired` | 410 | `/v1/since` cursor can no longer resume; re-read, then resume from the re-read's `_meta.since_cursor` (`cursor=` can miss a change committed in between) |
| `NetworkError` | 502 | Transport (S3 5xx, retries exhausted) |
| `InvalidResponse` | 502 | Server returned unparseable body |
| `Internal` | 500 | Invariant violation — file a bug |

## HTTP wire (reach for `curl` only when debugging)

| Route | Body | Response |
| --- | --- | --- |
| `POST   /v1/c/:collection` | `{"doc":{…}}` | `201 {_id}` |
| `PATCH  /v1/c/:collection/:id` | `{"patch":{…}}` | `200 {modified}` |
| `PUT    /v1/c/:collection/:id` | `{"doc":{…}}` | `200 {modified}` |
| `DELETE /v1/c/:collection/:id` | — | `204` |
| `GET    /v1/c/:collection` | — | `{ data, _meta }` |
| `GET    /v1/count?collection=<name>&where=<json>&limit=<n>` | — | `{ data: { count }, _meta }` |
| `GET    /v1/since?collection=<name>&cursor=<opaque>` | — | `{ events, next_cursor }` |
| `GET    /v1/healthz` | — | `200 {"ok":true}` (anonymous, pre-auth) |

`POST`, `PATCH` and `PUT` require `Content-Type: application/json` (a `+json` type or a `charset` parameter is fine); anything else, or no type, is `415 UnsupportedMediaType`, refused before the body is read.

`POST` also takes an optional `"mintedId"`: an SDK that minted `doc._id` (a UUIDv7) sends it there too. An identical retransmission returns `201 {_id}` when the current live row matches; a different current body yields `AlreadyExists`. After a delete of the `_id` it also returns `201 {_id}` and writes nothing, since the insert already committed; leave out `mintedId` to insert a deleted `_id` again. The SDK's own resends add `"resend": true` and `"elapsedMs"` (milliseconds since the first attempt; both only with `mintedId`); a resend answers `201 {_id}` and writes nothing after any insert, update or delete of the `_id` since its first attempt, or `AmbiguousCommit` when the log back to that attempt is no longer readable. Calling `insert(doc)` again is a new operation and mints a new auto-ID.

A body is plain JSON, so raw-HTTP callers cannot express `NaN`, `±Infinity`, `undefined` members, or `Date` / `Map` / class instances: `JSON.stringify` has already turned them into `null`, dropped them, or reshaped them before the request is sent. `Db` and the JS SDK refuse those values with `InvalidConfig` before serializing; a raw caller must check them itself.

Read modifiers are JSON-encoded query params on `GET /v1/c/:collection`, all optional and composable — always `encodeURIComponent(JSON.stringify(spec))`:

| Param     | Encodes                                                 |
| --------- | ------------------------------------------------------- |
| `?where=` | `PredicateWire` — `{ clauses: [{ op, field, value }] }` |
| `?order=` | `{ [field]: "asc" \| "desc" }`                          |
| `?limit=` | bare integer (no JSON wrapper)                          |

The JS SDK (`createBaerlyClient`) and the React hooks build these for you; reach for raw URLs only when scripting.

`/v1/since`'s `cursor` is opaque — echo `next_cursor` back verbatim and never parse it. Start from the `_meta.since_cursor` of the read you render, which names exactly the state it returned; `cursor=` (empty) reads from the collection's log floor, at a different moment than the read. A `410 CursorExpired` means the cursor is permanently dead (its changes are no longer retained, or its collection was truncated by `restore --force`); re-read and resume from that read's `_meta.since_cursor` rather than retrying, which would loop forever. The React hooks do this for you.

## Where to look next

- Full API reference — [`packages/server/API.md`](../../packages/server/API.md), published as `node_modules/@gusto/baerly-storage/dist/API.md`
- [`add-to-existing-cf-worker.md`](add-to-existing-cf-worker.md) — bolt baerly-storage onto an existing Worker
- [`auth.md`](auth.md) — `config.auth` postures
- [`../../examples/`](../../examples) — runnable scaffolds
