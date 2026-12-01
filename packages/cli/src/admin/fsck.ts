/**
 * `baerly admin fsck` — consistency walk for one collection.
 *
 * Read-only checks against the snapshot + log tail.
 *   1. `current.json` exists at the expected key and parses.
 *   2. When `current.snapshot !== null`, the snapshot body's
 *      SHA-256 matches the hash embedded in the filename
 *      (delegated to `loadSnapshotAsMap`).
 *   3. The live log range has no holes. The upper bound is derived
 *      from a single LIST of `log/` plus `current.json.tail_hint`
 *      (max(highest present seq + 1, tail_hint)), and every seq from
 *      `log_seq_start` up to that tail must be present.
 *   4. Every present log slot in that range is GET and run through
 *      `decodeLogObject`, so a committed-but-corrupt slot (not UTF-8
 *      JSON, another collection's entry, a `seq` that differs from its
 *      key, an unknown `op`, an `I`/`U` without a post-image) is
 *      reported as a `log-body` finding with its key and the decode
 *      error, before a read refuses it. A slot GC'd between the LIST
 *      and the GET is skipped. A non-decode failure (storage or
 *      network) aborts the walk with exit 2. The op count is one LIST
 *      plus one GET per slot in the range.
 *   5. Migration preflight: the app, tenant, and collection names are
 *      NFC and hold no unpaired UTF-16 surrogate, and no `_id` in the
 *      snapshot holds one. `_id`s committed since the last fold live
 *      only in the log; fsck decodes the log for shape, not `_id`s, so
 *      `admin dump --json` reports every live `_id`.
 *
 * fsck never reads or writes the legacy `index/` prefix: writers before
 * 0.7 left index markers there, but no read consults them, so they cannot
 * drift into a wrong answer. It also has no repair mode.
 *
 * Exit codes:
 *   0 — all checks pass.
 *   1 — InvalidConfig (bad bucket URI, missing args, unknown flag).
 *   2 — Storage / Network error during the walk.
 *   3 — Protocol invariant violation surfaced by the kernel
 *       (Internal / InvalidResponse) — distinguished from exit 4
 *       so CI can wire fsck as a regression gate.
 *   4 — One or more findings (orphan / hole / hash-mismatch /
 *       an undecodable log body /
 *       a non-NFC or ill-formed app, tenant, or collection name / an
 *       ill-formed snapshot `_id`). Unique to this command; the other
 *       `baerly admin` subcommands reserve 0–3.
 */

import { type ArgsDef } from "citty";
import { BaerlyError, readCurrentJson, type Storage } from "@baerly/protocol";
import { decodeLogObject, loadSnapshotAsMap } from "@baerly/server/_internal/kernel";
import { parseBucketUri } from "../bucket-uri.ts";
import {
  illFormedNames,
  LEGACY_ILL_FORMED_ID_MIGRATION,
  LEGACY_ILL_FORMED_NAME_MIGRATION,
  LEGACY_NAME_MIGRATION,
  legacyIdReport,
  nonNfcNames,
} from "../legacy-names.ts";
import { emitSuccess, isJsonMode } from "../output.ts";
import {
  APP_ARG,
  assertCollectionArg,
  BUCKET_ARG,
  COLLECTION_ARG,
  defineBaerlySubcommand,
  JSON_ARG,
  TENANT_ARG,
} from "../subcommand.ts";

/** Concurrent log-body GETs; matches `admin usage`'s gentle default. */
const LOG_BODY_READS = 8;

const FSCK_ARGS = {
  bucket: BUCKET_ARG,
  app: APP_ARG,
  tenant: TENANT_ARG,
  collection: COLLECTION_ARG,
  json: JSON_ARG,
} as const satisfies ArgsDef;

type Severity = "ok" | "info" | "warning" | "finding";
interface Finding {
  readonly severity: Severity;
  readonly check: string;
  readonly message: string;
  readonly key?: string;
}

/** Severities that count toward the exit-4 "findings present" status. */
const isFindingSeverity = (s: Severity): boolean => s === "finding" || s === "warning";

const listKeys = async (storage: Storage, prefix: string): Promise<string[]> => {
  const out: string[] = [];
  for await (const entry of storage.list(prefix)) {
    out.push(entry.key);
  }
  return out.toSorted();
};

const statusLine = (label: string, ok: boolean, detail: string): string =>
  `  ${label.padEnd(22)}${ok ? "ok" : "error"} ${detail}`.trimEnd();

const renderSnapshotLog = (
  collection: string,
  findings: readonly Finding[],
  context: {
    readonly logRange: readonly [number, number];
    readonly logEntriesPresent: number;
    readonly snapshotKey: string | null;
  },
): string => {
  const lines: string[] = [];
  lines.push(`baerly admin fsck ${collection}`);
  const [from, toExcl] = context.logRange;
  const byCheck = new Map<string, Finding[]>();
  for (const f of findings) {
    const arr = byCheck.get(f.check) ?? [];
    arr.push(f);
    byCheck.set(f.check, arr);
  }
  lines.push(statusLine("current.json:", (byCheck.get("current.json") ?? []).length === 0, ""));
  lines.push(
    statusLine(
      "snapshot hash:",
      (byCheck.get("snapshot") ?? []).length === 0,
      context.snapshotKey === null ? "(no snapshot yet)" : `(sha256 verified)`,
    ),
  );
  lines.push(
    statusLine(
      `log range [${from},${toExcl}):`,
      (byCheck.get("log") ?? []).length === 0 && (byCheck.get("log-body") ?? []).length === 0,
      `(${context.logEntriesPresent}/${toExcl - from} entries present)`,
    ),
  );
  lines.push(`  status:               ${findings.some(isFindingFinding) ? "findings" : "ok"}`);
  for (const f of findings) {
    lines.push(`  ${f.check}: ${f.message}${f.key !== undefined ? ` (key=${f.key})` : ""}`);
  }
  return lines.join("\n") + "\n";
};

const isFindingFinding = (f: Finding): boolean => isFindingSeverity(f.severity);

const bundle = defineBaerlySubcommand({
  name: "admin.fsck",
  meta: {
    description:
      "Read-only consistency walk for one collection (snapshot hash, log holes, log bodies).",
  },
  args: FSCK_ARGS,
  handler: async (args, ctx) => {
    const { app, tenant } = await ctx.resolveAppTenant({ app: args.app, tenant: args.tenant });
    assertCollectionArg(args.collection, "baerly admin fsck");
    const names = { app, tenant, collection: args.collection };
    const bucket = await parseBucketUri(args.bucket);
    const collectionPrefix = `${bucket.keyPrefix}app/${app}/tenant/${tenant}/manifests/${args.collection}`;
    const currentJsonKey = `${collectionPrefix}/current.json`;

    // Migration preflight: a legacy non-NFC or ill-formed name is
    // readable here but refused by the SDK and by every writing verb.
    const findings: Finding[] = [
      ...nonNfcNames(names).map((role) => ({
        severity: "warning" as const,
        check: "names",
        message: `${role} name ${JSON.stringify(names[role])} is not NFC: ${LEGACY_NAME_MIGRATION}`,
      })),
      ...illFormedNames(names).map((role) => ({
        severity: "warning" as const,
        check: "names",
        message: `${role} name ${JSON.stringify(names[role])} has an unpaired UTF-16 surrogate: ${LEGACY_ILL_FORMED_NAME_MIGRATION}`,
      })),
    ];

    // ── current.json + snapshot + log walks. ───────────────────────
    const read = await readCurrentJson(bucket.storage, currentJsonKey);
    if (read === null) {
      throw new BaerlyError(
        "InvalidConfig",
        `baerly admin fsck: current.json not found at ${currentJsonKey}`,
      );
    }
    const cur = read.json;
    const logFrom = cur.log_seq_start ?? 0;
    const snapshotKey = cur.snapshot;

    // ── Snapshot hash verifies (loadSnapshotAsMap throws on mismatch). ──
    if (snapshotKey !== null) {
      try {
        const docs = await loadSnapshotAsMap(bucket.storage, snapshotKey, args.collection);
        // Preflight over the rows fsck already holds; tail `_id`s need
        // a log decode, which `admin dump` does.
        const { ill_formed_ids: illFormedIds } = legacyIdReport(docs.keys());
        if (illFormedIds.length > 0) {
          findings.push({
            severity: "warning",
            check: "ids",
            message: `${illFormedIds.length} snapshot _id(s) with an unpaired UTF-16 surrogate ${JSON.stringify(illFormedIds)}: ${LEGACY_ILL_FORMED_ID_MIGRATION}`,
            key: snapshotKey,
          });
        }
      } catch (error) {
        if (
          error instanceof BaerlyError &&
          (error.code === "Internal" || error.code === "InvalidResponse")
        ) {
          findings.push({
            severity: "finding",
            check: "snapshot",
            message: error.message,
            key: snapshotKey,
          });
        } else {
          throw error;
        }
      }
    }

    // ── Log range [from, tail) has no holes. ──
    // LIST the log/ prefix and derive the upper bound from both listed
    // keys and `tail_hint`: under single-write commit `tail_hint` is
    // normally a lower bound, but fsck must also catch an over-claimed
    // hint whose `[log_seq_start, tail_hint)` range is not actually
    // present. Use a single LIST so the op count is O(pages).
    const logPrefix = `${collectionPrefix}/log/`;
    const presentKeys = await listKeys(bucket.storage, logPrefix);
    const presentSeqs = new Set<number>();
    let maxSeq = logFrom - 1;
    for (const key of presentKeys) {
      const tail = key.slice(logPrefix.length);
      const match = /^(\d+)\.json$/.exec(tail);
      if (match === null) {
        continue;
      }
      const seq = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(seq)) {
        presentSeqs.add(seq);
        if (seq > maxSeq) {
          maxSeq = seq;
        }
      }
    }
    const logToExcl = Math.max(cur.tail_hint, maxSeq + 1);
    let logEntriesPresent = 0;
    for (let s = logFrom; s < logToExcl; s++) {
      if (presentSeqs.has(s)) {
        logEntriesPresent++;
      } else {
        findings.push({
          severity: "finding",
          check: "log",
          message: `missing log entry at seq ${s} inside [log_seq_start, tail)`,
          key: `${logPrefix}${s}.json`,
        });
      }
    }

    // ── Every present slot in range decodes as a log entry. ────────
    const slots: string[] = [];
    for (let s = logFrom; s < logToExcl; s++) {
      if (presentSeqs.has(s)) {
        slots.push(`${logPrefix}${s}.json`);
      }
    }
    for (let i = 0; i < slots.length; i += LOG_BODY_READS) {
      const batch = slots.slice(i, i + LOG_BODY_READS);
      const results = await Promise.all(
        batch.map(async (key): Promise<Finding | null> => {
          const got = await bucket.storage.get(key);
          if (got === null) {
            return null;
          }
          try {
            decodeLogObject(key, got.body);
            return null;
          } catch (error) {
            if (error instanceof BaerlyError && error.code === "InvalidResponse") {
              return { severity: "finding", check: "log-body", message: error.message, key };
            }
            throw error;
          }
        }),
      );
      for (const f of results) {
        if (f !== null) {
          findings.push(f);
        }
      }
    }

    if (isJsonMode()) {
      emitSuccess({
        command: "admin.fsck",
        status: findings.some(isFindingFinding) ? "findings" : "ok",
        collection: args.collection,
        current_json_key: currentJsonKey,
        snapshot: snapshotKey,
        log_range: { from: logFrom, to_excl: logToExcl, present: logEntriesPresent },
        findings: findings.map((f) => ({
          severity: f.severity,
          check: f.check,
          message: f.message,
          ...(f.key !== undefined && { key: f.key }),
        })),
      });
    } else {
      process.stdout.write(
        renderSnapshotLog(args.collection, findings, {
          logRange: [logFrom, logToExcl],
          logEntriesPresent,
          snapshotKey,
        }),
      );
    }
    return findings.some(isFindingFinding) ? 4 : 0;
  },
});

/** citty `defineCommand` block for `baerly admin fsck`. */
export const fsckCmd = bundle.cmd;

/**
 * Programmatic entry used by tests. Bypasses citty's `run` wrapper
 * (which would call `process.exit` and kill vitest) and returns the
 * integer exit code directly.
 */
export const runFsck = bundle.run;
