---
"@gusto/baerly-storage": patch
---

**Buckets that already hold a corrupt or foreign log object now error instead of silently skipping it.** A log object whose body is not a log entry for its collection at its slot is now refused with `InvalidResponse` by every read, `/v1/since` poll, fold and write that reads it, instead of being skipped or stepped over.

- Newly refused, beyond bodies that are not valid JSON: an empty or truncated body, JSON written by something else, an entry naming another collection, an entry whose `seq` differs from the slot in its key, an unknown `op`, and an `I`/`U` without a post-image. Before, reads skipped an entry for another collection or an `I`/`U` without a post-image (so a row could go missing), and a write could commit past an occupied slot it did not decode. Now reads and writes fail.
- The collection write verbs read the live log before they commit, so they refuse rather than commit past such an object. A fold stops at it, so GC and log retirement do not delete it; repairing it is an operator action (`baerly admin restore --force` starts a new generation above it).
- A create that loses its slot to such an object now reports `InvalidResponse` instead of `AmbiguousCommit`.
- The `Storage` contract now states that a put is all-or-nothing: no reader ever sees a partial body. A custom adapter must provide that.
- `LocalFsStorage` now fsyncs each put's file, its directory, and any directory the put had to create before the put resolves, so an acknowledged write survives power loss. Writes to a local directory are slower as a result. `new LocalFsStorage({ root, fsync: false })` skips the syncs for throwaway directories such as test suites; it keeps puts atomic for readers but not durable across power loss.
