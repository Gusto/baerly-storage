---
"@gusto/baerly-storage": patch
---

**`baerly admin fsck` now reports log slots whose body is corrupt.** It reads each present `log/<seq>` slot in the live range and reports one that is not a log entry for the collection at that slot (not UTF-8 JSON, another collection's entry, a `seq` that differs from its key, an unknown `op`, an `I`/`U` without a post-image) as a `log-body` finding with the slot key and the decode error, and exits 4. Before, fsck only checked that the keys existed, so an operator could not list these slots before a read refused one. fsck now issues one GET per log slot in the range.
