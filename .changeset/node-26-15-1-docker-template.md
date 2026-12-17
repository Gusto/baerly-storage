---
"@gusto/create-baerly-storage": patch
---

The scaffolded Docker add-on now builds from `node:26.15.1-trixie-slim` instead of the floating `node:26-trixie-slim` tag. Node 26.0 through 26.15.0 are affected by CVE-2026-143945, a memory-corruption bug in `JSON.parse()`, so projects scaffolded earlier should rebuild their image on 26.15.1 or later.
