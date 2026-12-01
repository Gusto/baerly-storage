---
"@gusto/baerly-storage": patch
---

A stalled first attempt of an auto-ID insert no longer re-inserts a row that its own resend inserted and a peer then deleted.

- An insert carrying `mintedId` now answers `201 { _id }` with nothing written when the log holds a delete of that `_id`, whether its check read or its commit window finds it. The client mints a fresh UUIDv7 per `insert(doc)` call, so a delete of a minted `_id` means the insert already committed. Before, a first attempt that stalled while its resend committed and a peer deleted the row would insert the row again.
- The check costs no storage call: it searches only the log entries the insert's read already holds. If a fold absorbs the resend's insert and the delete before the stalled attempt reads the collection, that attempt can still insert the row again.
- A raw HTTP client that sends `mintedId` to insert an `_id` again after deleting it now gets `201 { _id }` with nothing written. Leave out `mintedId` (the `_id` is then caller-chosen) to insert it again. Caller-chosen `_id`s are unchanged: `AlreadyExists` on a live row, and a new insert after a delete.
