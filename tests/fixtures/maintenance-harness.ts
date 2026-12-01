/**
 * Shared scaffolding for the two maintenance end-to-end suites:
 * `tests/integration/maintenance-e2e.test.ts` and
 * `tests/integration/maintenance-profile-equivalence.test.ts`.
 *
 * Both seed a single-collection bucket, bootstrap an identical
 * `current.json`, and run their op streams across the same
 * `memory` + `local-fs` variant matrix. Only the genuinely-common
 * boilerplate lives here — each suite keeps its own op streams,
 * assertions, and profile cases. The shape that MUST stay in lockstep
 * across both suites (one `current.json` bootstrap, one variant matrix)
 * has exactly one definition here.
 *
 * NOT a `.test.ts` file — it's a fixture, so vitest never picks it up
 * as a suite (see `docs/contributing/conventions/tests.md`).
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCurrentJson,
  type DocumentData,
  MemoryStorage,
  type Storage,
} from "@baerly/protocol";
import { LocalFsStorage } from "@baerly/dev";
import { logStateCurrentJson } from "./log-state.ts";

export const APP = "app";
export const TENANT = "tenant";
export const COLLECTION = "tickets";
export const TABLE_PREFIX = `app/${APP}/tenant/${TENANT}/manifests/${COLLECTION}`;
export const CURRENT_JSON_KEY = `${TABLE_PREFIX}/current.json`;

/**
 * The document shape both suites seed. `maintenance-e2e` uses the
 * three required fields directly; `maintenance-profile-equivalence`
 * carries an extra `rev` on its own row type — its op stream needs the
 * revision counter, this gate's doesn't. Kept to the common core here
 * so neither suite over-constrains the other.
 */
export interface Ticket extends DocumentData {
  _id: string;
  status: "open" | "closed";
  priority: number;
}

/**
 * Write the canonical empty `current.json` both suites start from. The
 * `owner` tag is the one field that differs between callers (it names
 * the suite for forensic readability of the fence record), so it's a
 * parameter — everything else is byte-identical.
 *
 * `meanEntryBytes` (optional) pre-stamps `current.json.mean_entry_bytes` so
 * the ratio TRIGGER's derived live-tail estimate
 * (`(tail − log_seq_start) × mean_entry_bytes`) reflects the suite's large
 * (~2 KB) entries from the first write. The compactor stamps this on the
 * first real fold; these mechanism suites care about steady-state fold/GC
 * behavior, not the cold-start bootstrap window, so pre-stamping keeps the
 * small cold-start fallback from under-estimating the big bodies and delaying
 * the first fold. Omit it to exercise the true cold-start path.
 */
export const bootstrap = async (
  storage: Storage,
  owner: string,
  meanEntryBytes?: number,
): Promise<void> => {
  await createCurrentJson(
    storage,
    CURRENT_JSON_KEY,
    logStateCurrentJson({
      writer_fence: { epoch: 0, owner, claimed_at: "" },
      ...(meanEntryBytes !== undefined && { mean_entry_bytes: meanEntryBytes }),
    }),
  );
};

/** Stable sort by `_id` so cross-profile / pre-vs-post deep-equals are order-insensitive. */
export const sortById = <T extends { _id: string }>(rows: readonly T[]): T[] =>
  [...rows].toSorted((a, b) => {
    if (a._id < b._id) {
      return -1;
    }
    if (a._id > b._id) {
      return 1;
    }
    return 0;
  });

export interface Variant {
  readonly label: "memory" | "local-fs";
  readonly build: () => Promise<{ storage: Storage; cleanup?: () => Promise<void> }>;
}

/**
 * The `memory` + `local-fs` variant matrix both suites run. The only
 * per-suite difference is the tmpdir prefix the `local-fs` arm passes to
 * `mkdtemp`, so it's a parameter — each suite keeps its own tmp namespace
 * without sharing a directory name. `localFs.fsync: false` turns off the
 * `local-fs` arm's fsyncs, for a suite whose write volume makes them cost
 * more than its timeout; the arm still exercises real file I/O.
 */
export const makeVariants = (
  tmpPrefix: string,
  localFs: { readonly fsync?: boolean } = {},
): readonly Variant[] => [
  {
    label: "memory",
    build: async () => ({ storage: new MemoryStorage() }),
  },
  {
    label: "local-fs",
    build: async () => {
      const root = await mkdtemp(join(tmpdir(), tmpPrefix));
      return {
        storage: new LocalFsStorage({
          root,
          ...(localFs.fsync !== undefined && { fsync: localFs.fsync }),
        }),
        cleanup: async () => {
          await rm(root, { recursive: true, force: true }).catch(() => {
            // Stale tmp dir under a crashed worker shouldn't fail the
            // suite; the OS reaps `/tmp` eventually.
          });
        },
      };
    },
  },
];
