---
"@gusto/baerly-storage": patch
---

A resent auto-ID insert whose first attempt committed no longer re-inserts the row after a peer deleted it, or fails with `AlreadyExists` after a peer updated it.

- `createBaerlyClient` adds `"resend": true` and `"elapsedMs"` (milliseconds since it sent the first attempt, from `performance.now()`) to the body of every attempt after the first of an auto-ID insert; the first attempt's body is unchanged. The server then treats any insert, update or delete of that `_id` since the first attempt as that attempt's commit, and answers `201 { _id }` with nothing written. It dates the first attempt by the earlier of the `_id`'s UUIDv7 mint time and its own clock less `elapsedMs`, less a 10 s margin for server clock spread and transit, so a device clock that runs fast or slow, or a monotonic clock paused by device sleep, cannot make it miss the commit. Log entries are now stamped (`commit_ts`, and the `lsn` timestamp) when the writer mints them for their slot, and again after a lost create race, so a commit that raced for a while no longer carries a stamp older than the entries below it. It finds that entry in the live row, the check read's log tail, or up to 64 folded log entries below it.
- When it can no longer read the log back to the first attempt (log retention deleted it, a slot is missing, or the range is longer than those 64 entries or than the request's remaining storage calls once the commit's own are set aside), the resend fails with `AmbiguousCommit` rather than inserting again: re-read the `_id` to reconcile.
- `POST /v1/c/:collection` accepts `resend` and `elapsedMs` only together and with a valid `mintedId`; `resend` must be `true` and `elapsedMs` a non-negative integer, else `400 SchemaError`. A first attempt, or a resend that sends identical bytes without these fields (a `fetch` wrapper or proxy), keeps the previous rules: a matching live row replays, a different one is `AlreadyExists`, and a deleted row is inserted again.

The wire change is additive and no stored format changes: an older server ignores both fields, and a newer server treats a body without them as before.
