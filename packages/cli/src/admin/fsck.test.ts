/**
 * CLI test for `baerly admin fsck` — the read-only consistency walk.
 *
 * Each test seeds a `LocalFsStorage` collection and then either
 * injects a corruption (missing log entry, hash-mismatched snapshot)
 * or verifies a clean bucket. The exit-4 path is
 * exercised for each injectable finding; exit-0 is the no-finding
 * baseline.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { casUpdateCurrentJson, readCurrentJson, type Storage } from "@baerly/protocol";
import { LocalFsStorage } from "@baerly/dev";
import { Writer } from "@baerly/server/_internal/testing";
import { runFsck } from "./fsck.ts";
import { captureStream } from "../_internal/testing.ts";
import { provisionCollection } from "../../../../tests/fixtures/log-state.ts";

const APP = "app";
const TENANT = "tenant";
const COLL = "tickets";
const CURRENT_JSON_KEY = `app/${APP}/tenant/${TENANT}/manifests/${COLL}/current.json`;
const TABLE_PREFIX = `app/${APP}/tenant/${TENANT}/manifests/${COLL}`;

const provision = async (storage: Storage): Promise<void> => {
  await provisionCollection(storage, CURRENT_JSON_KEY, "fsck-cli-test");
};

const seedRows = async (storage: Storage, count: number): Promise<void> => {
  const writer = new Writer({
    storage,
    currentJsonKey: CURRENT_JSON_KEY,
  });
  for (let i = 0; i < count; i++) {
    await writer.commit({
      op: "I",
      collection: COLL,
      docId: `t-${i}`,
      body: { _id: `t-${i}`, status: i % 2 === 0 ? "open" : "closed" },
    });
  }
};

describe("baerly admin fsck — consistency check and corruption findings", () => {
  let root: string;
  let storage: LocalFsStorage;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "baerly-fsck-"));
    storage = new LocalFsStorage({ root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("clean bucket → exit 0, status ok, no findings", async () => {
    await provision(storage);
    await seedRows(storage, 5);

    const stdout = captureStream(process.stdout);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--json",
      ]);
    } finally {
      stdout.restore();
    }
    expect(exitCode).toBe(0);
    const envelope = JSON.parse(stdout.captured.join("").trim()) as {
      result: { status: string; findings: unknown[] };
    };
    expect(envelope.result.status).toBe("ok");
    expect(envelope.result.findings).toEqual([]);
  });

  test("hash-mismatched snapshot → exit 4 with finding listing snapshot key", async () => {
    await provision(storage);
    await seedRows(storage, 5);
    // Forge a current.json that points at a snapshot whose body
    // doesn't match the embedded hash. We craft a key with valid
    // shape but wrong-hash content: the body bytes encode an empty
    // snapshot, but the filename hash is for a different (bogus)
    // body.
    const bogusHash = "0".repeat(64);
    const forgedKey = `${TABLE_PREFIX}/snapshot/L9/000000000000-000000000005-${bogusHash}.json`;
    // Write a valid-shape SnapshotBody but with a different hash than
    // the filename claims — the loader recomputes and rejects.
    const body = new TextEncoder().encode(
      JSON.stringify({
        schema_version: 1,
        min_seq: 0,
        max_seq: 5,
        collection: COLL,
        docs: [],
      }),
    );
    await storage.put(forgedKey, body, {
      ifNoneMatch: "*",
      contentType: "application/json",
    });
    // Repoint current.json. Read + CAS so the etag stays valid.
    const read = await readCurrentJson(storage, CURRENT_JSON_KEY);
    if (read === null) {
      throw new Error("test setup: missing current.json");
    }
    await casUpdateCurrentJson(storage, CURRENT_JSON_KEY, (c) => ({ ...c, snapshot: forgedKey }));

    const stdout = captureStream(process.stdout);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--json",
      ]);
    } finally {
      stdout.restore();
    }
    expect(exitCode).toBe(4);
    const envelope = JSON.parse(stdout.captured.join("").trim()) as {
      result: { status: string; findings: { check: string; key?: string }[] };
    };
    expect(envelope.result.status).toBe("findings");
    expect(
      envelope.result.findings.some((f) => f.check === "snapshot" && f.key === forgedKey),
    ).toBe(true);
  });

  test("log hole → exit 4 with finding listing missing seq", async () => {
    await provision(storage);
    await seedRows(storage, 5);
    // Delete one log entry in the middle of the visible range.
    const targetKey = `${TABLE_PREFIX}/log/2.json`;
    await storage.delete(targetKey);

    const stdout = captureStream(process.stdout);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--json",
      ]);
    } finally {
      stdout.restore();
    }
    expect(exitCode).toBe(4);
    const envelope = JSON.parse(stdout.captured.join("").trim()) as {
      result: { findings: { check: string; key?: string }[] };
    };
    expect(envelope.result.findings.some((f) => f.check === "log" && f.key === targetKey)).toBe(
      true,
    );
  });

  test("undecodable log body → exit 4 with a log-body finding naming the key", async () => {
    await provision(storage);
    await seedRows(storage, 5);
    // Overwrite a committed slot in place: the key is present, the body is not a log entry.
    const targetKey = `${TABLE_PREFIX}/log/2.json`;
    await storage.put(targetKey, new TextEncoder().encode("not json"));

    const stdout = captureStream(process.stdout);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--json",
      ]);
    } finally {
      stdout.restore();
    }
    expect(exitCode).toBe(4);
    const envelope = JSON.parse(stdout.captured.join("").trim()) as {
      result: { findings: { check: string; key?: string; message: string }[] };
    };
    const found = envelope.result.findings.filter((f) => f.check === "log-body");
    expect(found).toHaveLength(1);
    expect(found[0]!.key).toBe(targetKey);
    expect(found[0]!.message).toContain("committed but corrupt");
  });

  test("over-claimed tail_hint → exit 4 with findings listing missing tail seqs", async () => {
    await provision(storage);
    await seedRows(storage, 3);
    await casUpdateCurrentJson(storage, CURRENT_JSON_KEY, (c) => ({ ...c, tail_hint: 6 }));

    const stdout = captureStream(process.stdout);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--json",
      ]);
    } finally {
      stdout.restore();
    }
    expect(exitCode).toBe(4);
    const envelope = JSON.parse(stdout.captured.join("").trim()) as {
      result: {
        log_range: { to_excl: number; present: number };
        findings: { check: string; key?: string }[];
      };
    };
    expect(envelope.result.log_range.to_excl).toBe(6);
    expect(envelope.result.log_range.present).toBe(3);
    expect(
      envelope.result.findings
        .filter((f) => f.check === "log")
        .map((f) => f.key)
        .toSorted(),
    ).toEqual([
      `${TABLE_PREFIX}/log/3.json`,
      `${TABLE_PREFIX}/log/4.json`,
      `${TABLE_PREFIX}/log/5.json`,
    ]);
  });

  test("an orphan index object is ignored → exit 0 (fsck never reads index/)", async () => {
    await provision(storage);
    await seedRows(storage, 3);
    // An index marker with no live row behind it. No read or fsck
    // check consults `index/`.
    const orphanKey = `${TABLE_PREFIX}/index/by_status/ghost.json`;
    await storage.put(orphanKey, new Uint8Array(0), {
      ifNoneMatch: "*",
      contentType: "application/json",
    });

    const stdout = captureStream(process.stdout);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--json",
      ]);
    } finally {
      stdout.restore();
    }
    expect(exitCode).toBe(0);
  });

  test.each(["--indexes", "--fix"])(
    "removed flag %s is rejected as an unknown flag (exit 1)",
    async (flag) => {
      await provision(storage);
      const stderr = captureStream(process.stderr);
      let exitCode: number;
      try {
        exitCode = await runFsck([
          `--bucket=file://${root}`,
          `--app=${APP}`,
          `--tenant=${TENANT}`,
          `--collection=${COLL}`,
          flag,
        ]);
      } finally {
        stderr.restore();
      }
      expect(exitCode).toBe(1);
      expect(stderr.captured.join("")).toContain("unknown flag");
    },
  );

  test("missing current.json surfaces InvalidConfig (exit 1)", async () => {
    const stderr = captureStream(process.stderr);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
      ]);
    } finally {
      stderr.restore();
    }
    expect(exitCode).toBe(1);
    expect(stderr.captured.join("")).toContain("current.json not found");
  });

  test("unknown flag rejected with exit 1", async () => {
    await provision(storage);
    const stderr = captureStream(process.stderr);
    let exitCode: number;
    try {
      exitCode = await runFsck([
        `--bucket=file://${root}`,
        `--app=${APP}`,
        `--tenant=${TENANT}`,
        `--collection=${COLL}`,
        "--unknown=oops",
      ]);
    } finally {
      stderr.restore();
    }
    expect(exitCode).toBe(1);
    expect(stderr.captured.join("")).toContain("unknown flag");
  });
});
