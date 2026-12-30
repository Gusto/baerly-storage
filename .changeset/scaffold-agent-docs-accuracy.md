---
"@gusto/create-baerly-storage": patch
---

The scaffolded Node `AGENTS.md` now shows how to pass `SHARED_SECRET` to the dev plugin when you switch to `auth: "shared-secret"`. The earlier instructions only put it in `.env`, which the plugin does not read, so `pnpm dev` failed with `InvalidConfig`. The file maps in all four templates now describe the server entry, storage selection and assets setup as they are.
