import {
  CURRENT_JSON_SCHEMA_VERSION,
  type CurrentJson,
  type DocumentData,
  type LogEntry,
  createCurrentJson,
  getOrCreateMemoryStorageForBucket,
  logObjectKey,
  MAINTENANCE_MIN_LIVE_BYTES,
  MAINTENANCE_TAIL_HINT_REFRESH_WRITES,
  MemoryStorage,
  BaerlyError,
  resetMemoryStorage,
  str2uintDesc,
  type StoragePutOptions,
  type StoragePutResult,
  TIMESTAMP_BIT_WIDTH,
  timestamp,
  WRITE_TICK_GC_INTERVAL,
} from "@baerly/protocol";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { logStateCurrentJson, seedLogEntry } from "../../../tests/fixtures/log-state.ts";
import type { MaintenanceDispatch } from "./maintenance.ts";
import { type ObservabilityContext, runWithContext } from "./observability/index.ts";
import { createObservabilityContext } from "./observability/context.ts";
import { Writer } from "./writer.ts";

const histogramValues = (ctx: ObservabilityContext, name: string): number[] =>
  ctx.recorder
    .snapshot()
    .histograms.filter((h) => h.name === name)
    .map((h) => h.value);

const sumCounter = (ctx: ObservabilityContext, name: string): number =>
  ctx.recorder
    .snapshot()
    .counters.filter((c) => c.name === name)
    .reduce((acc, c) => acc + c.value, 0);

const BUCKET = "writer-test-bucket";
const COLL = "tickets";
const CURRENT_KEY = `app/test/tenant/t/manifests/${COLL}/current.json`;
const LOG_PREFIX = `app/test/tenant/t/manifests/${COLL}/log`;

const seedCurrent = (): CurrentJson => logStateCurrentJson();

const decodeJson = <T>(bytes: Uint8Array): T => JSON.parse(new TextDecoder().decode(bytes)) as T;

/** Count the durable log seqs under the manifest prefix. */
const durableLogSeqs = async (storage: MemoryStorage): Promise<number[]> => {
  const prefix = `app/test/tenant/t/manifests/${COLL}/log/`;
  const seqs: number[] = [];
  for await (const entry of storage.list(prefix)) {
    const m = /\/log\/(\d+)\.json$/.exec(entry.key);
    if (m !== null) {
      seqs.push(Number(m[1]));
    }
  }
  return seqs.toSorted((a, b) => a - b);
};

/**
 * Test-only `MemoryStorage` subclass that injects 412 failures on the
 * `log/<seq>` CREATE — the single-write-commit linearization point — so
 * the retry path is exercised by a FOREIGN-session occupant. The first
 * failed create lands a foreign entry at the contended seq so the
 * writer's read-back sees `foreign-session` and re-probes forward. Local
 * to this test file — NOT exported from `@baerly/server`.
 */
class InstrumentedStorage extends MemoryStorage {
  failNextLogCreateOnce = false;
  /** Plant a foreign occupant + 412 on the next N log creates, then stop. */
  failLogCreates = 0;
  casAttempts = 0;

  override async put(
    key: string,
    body: Uint8Array,
    opts?: StoragePutOptions,
  ): Promise<StoragePutResult> {
    const isLogCreate = /\/log\/\d+\.json$/.test(key) && opts?.ifNoneMatch !== undefined;
    if (isLogCreate && (this.failLogCreates > 0 || this.failNextLogCreateOnce)) {
      this.failNextLogCreateOnce = false;
      if (this.failLogCreates > 0) {
        this.failLogCreates -= 1;
      }
      this.casAttempts += 1;
      // Land a FOREIGN-session entry at this seq, then surface 412 — the
      // writer reads it back, sees a foreign session, and re-probes
      // forward (or, with failEveryLogCreate, eventually exhausts).
      const foreign = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
      foreign["session"] = "INTRUDR0";
      await super.put(key, new TextEncoder().encode(JSON.stringify(foreign)), opts);
      throw new BaerlyError("WriteConflict", `simulated 412 on ${key}: precondition failed`);
    }
    return super.put(key, body, opts);
  }
}

class LostAckStorage extends MemoryStorage {
  dropNextLogCreateAck = false;

  override async put(
    key: string,
    body: Uint8Array,
    opts?: StoragePutOptions,
  ): Promise<StoragePutResult> {
    const isLogCreate = /\/log\/\d+\.json$/.test(key) && opts?.ifNoneMatch !== undefined;
    if (isLogCreate && this.dropNextLogCreateAck) {
      this.dropNextLogCreateAck = false;
      await super.put(key, body, opts);
      throw new BaerlyError("NetworkError", `simulated dropped ack on ${key}`);
    }
    return super.put(key, body, opts);
  }
}

/**
 * Drops the ack on the FIRST log-create PUT (after the write lands,
 * like {@link LostAckStorage}) with a transient `NetworkError`, and
 * counts log-create calls so a test can prove the Writer never resends
 * the create at the same seq.
 */
class TransientLogCreateStorage extends MemoryStorage {
  dropNextLogCreateAck = false;
  logCreateAttempts = 0;

  override async put(
    key: string,
    body: Uint8Array,
    opts?: StoragePutOptions,
  ): Promise<StoragePutResult> {
    const isLogCreate = /\/log\/\d+\.json$/.test(key) && opts?.ifNoneMatch !== undefined;
    if (isLogCreate) {
      this.logCreateAttempts++;
    }
    if (isLogCreate && this.dropNextLogCreateAck) {
      this.dropNextLogCreateAck = false;
      await super.put(key, body, opts);
      throw new BaerlyError("NetworkError", `simulated transient on ${key}`);
    }
    return super.put(key, body, opts);
  }
}

class SameSessionDifferentBodyStorage extends MemoryStorage {
  collideNextLogCreate = false;

  override async put(
    key: string,
    body: Uint8Array,
    opts?: StoragePutOptions,
  ): Promise<StoragePutResult> {
    const isLogCreate = /\/log\/\d+\.json$/.test(key) && opts?.ifNoneMatch !== undefined;
    if (isLogCreate && this.collideNextLogCreate) {
      this.collideNextLogCreate = false;
      const attempted = decodeJson<LogEntry>(body);
      const forged: LogEntry = {
        ...attempted,
        doc_id: "same-session-intruder",
        after: { _id: "same-session-intruder", from: "collision" },
      };
      await super.put(key, new TextEncoder().encode(JSON.stringify(forged)), opts);
      throw new BaerlyError("WriteConflict", `simulated same-session collision on ${key}`);
    }
    return super.put(key, body, opts);
  }
}

/**
 * Fault injection: the first `failReads` reads of `current.json` throw a
 * storage precondition failure. The `Storage` contract raises
 * `WriteConflict` only for a rejected put precondition, and every writer
 * put resolves its own, so no natural path lets one escape the commit
 * attempt; this pins what the single attempt does if one ever does.
 */
class ConflictingCurrentReadStorage extends MemoryStorage {
  failReads = 0;

  override async get(
    key: string,
    opts?: Parameters<MemoryStorage["get"]>[1],
  ): ReturnType<MemoryStorage["get"]> {
    if (key === CURRENT_KEY && this.failReads > 0) {
      this.failReads -= 1;
      throw new BaerlyError("WriteConflict", `simulated precondition failure reading ${key}`);
    }
    return super.get(key, opts);
  }
}

describe("Writer", () => {
  beforeEach(() => {
    resetMemoryStorage();
  });

  test("single-writer happy path: one commit creates log/0 (the commit)", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-1",
      body: { _id: "doc-1", title: "hello" },
    });

    expect(result.entry.seq).toBe(0);
    expect(result.entry.op).toBe("I");
    expect(result.entry.collection).toBe(COLL);
    expect(result.entry.doc_id).toBe("doc-1");
    expect(result.entry.session).toHaveLength(6);
    expect(typeof result.entry.lsn).toBe("string");
    expect(result.entry.lsn.split("_")).toHaveLength(3);
    expect(result.entry.after).toEqual({ _id: "doc-1", title: "hello" });

    // Single-write commit: the writer does NOT touch current.json — the
    // numbered log create IS the commit, so tail_hint stays at its
    // stored (compactor-advanced) value. The discovered tail is 1.
    const stored = await storage.get(CURRENT_KEY);
    expect(stored).not.toBeNull();
    const persisted = decodeJson<CurrentJson>(stored!.body);
    expect(persisted.tail_hint).toBe(0);
    expect(persisted.writer_fence.epoch).toBe(0);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);

    const contentKeys: string[] = [];
    const contentPrefix = `${CURRENT_KEY.slice(0, CURRENT_KEY.lastIndexOf("/"))}/content/`;
    for await (const entry of storage.list(contentPrefix)) {
      contentKeys.push(entry.key);
    }
    expect(contentKeys).toEqual([]);

    const logEntry = await storage.get(`app/test/tenant/t/manifests/${COLL}/log/0.json`);
    expect(logEntry).not.toBeNull();
    const persistedEntry = decodeJson<typeof result.entry>(logEntry!.body);
    expect(persistedEntry.seq).toBe(0);
    expect(persistedEntry.doc_id).toBe("doc-1");
  });

  test("lsn timestamp and commit_ts derive from a single clock instant", async () => {
    // Regression for the dual-clock-read foot-gun: `lsn` (timestamp(ms))
    // and `commit_ts` (new Date().toISOString()) must come from ONE
    // `Date.now()` read, so jitter can't push them onto different ms —
    // a reader validates `commit_ts` against `LAG_WINDOW_MILLIS`, and
    // two independent reads could straddle that band. Decode the lsn's
    // descending-base-32 timestamp prefix back to epoch ms and assert it
    // equals the parsed `commit_ts`.
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-1",
      body: { _id: "doc-1", title: "hello" },
    });

    const [lsnPrefix] = result.entry.lsn.split("_");
    const lsnMs = str2uintDesc(lsnPrefix!, TIMESTAMP_BIT_WIDTH);
    expect(lsnMs).toBe(Date.parse(result.entry.commit_ts));
  });

  test("fresh storage: first commit auto-provisions current.json zero-shot", async () => {
    // No `createCurrentJson` seed — the writer must handle the empty
    // bucket itself, otherwise zero-shot `db.collection().insert(...)`
    // from a brand-new R2 bucket / LocalFs root crashes with
    // "current.json missing".
    const storage = new MemoryStorage();
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-1",
      body: { _id: "doc-1", title: "hello" },
    });

    expect(result.entry.seq).toBe(0);

    const stored = await storage.get(CURRENT_KEY);
    expect(stored).not.toBeNull();
    const persisted = decodeJson<CurrentJson>(stored!.body);
    expect(persisted.schema_version).toBe(CURRENT_JSON_SCHEMA_VERSION);
    expect(persisted.snapshot).toBeNull();
    // Auto-provision seeds tail_hint=0; the commit creates log/0 but does
    // NOT advance the stored hint (single-write commit).
    expect(persisted.tail_hint).toBe(0);
    expect(persisted.log_seq_start).toBe(0);
    expect(persisted.writer_fence.epoch).toBe(0);
    expect(persisted.writer_fence.owner).toBe("");
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);

    // Second commit on the same writer reuses the now-existing
    // manifest — no double-provision.
    const second = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-2",
      body: { _id: "doc-2", title: "world" },
    });
    expect(second.entry.seq).toBe(1);
  });

  test("fresh storage race: two writers contending the first write both succeed", async () => {
    // Two writers point at the same `currentJsonKey` and both see
    // null on the initial read. One wins the `If-None-Match: "*"`
    // create; the other recovers via re-read and proceeds. Both
    // commits must land successfully — the loser re-reads the winner's
    // manifest, and a lost race on log/0 resolves by readback plus a
    // forward probe.
    const storage = getOrCreateMemoryStorageForBucket(BUCKET);
    const writerA = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });
    const writerB = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const [a, b] = await Promise.all([
      writerA.commit({
        op: "I",
        collection: COLL,
        docId: "doc-A",
        body: { _id: "doc-A", title: "from A" },
      }),
      writerB.commit({
        op: "I",
        collection: COLL,
        docId: "doc-B",
        body: { _id: "doc-B", title: "from B" },
      }),
    ]);

    const seqs = new Set([a.entry.seq, b.entry.seq]);
    expect(seqs).toEqual(new Set([0, 1]));
    // The discovered tail is 2; the writer doesn't advance the stored hint.
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
  });

  test("log-create 412 (foreign session): re-probes forward and commits at the next slot", async () => {
    const storage = new InstrumentedStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    storage.failNextLogCreateOnce = true;

    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-2",
      body: { _id: "doc-2" },
    });

    // The foreign occupant landed at seq 0; the writer re-probed forward
    // and committed at seq 1 WITHIN a single attempt (the forward-probe
    // loop is internal to #singleAttemptCommit — no commit() retry).
    expect(result.entry.seq).toBe(1);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
  });

  test("a WriteConflict before the log create surfaces after one attempt, with no create", async () => {
    const storage = new ConflictingCurrentReadStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    storage.failReads = 2;
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const err = await writer
      .commit({ op: "I", collection: COLL, docId: "doc-1", body: { _id: "doc-1" } })
      .catch((error: unknown) => error);

    // No Writer-level retry: the one failed read propagates unchanged and
    // the caller re-runs the operation from its read step.
    expect(err).toBeInstanceOf(BaerlyError);
    expect(err).toMatchObject({ code: "WriteConflict", retriable: true });
    expect(storage.failReads).toBe(1);
    await expect(durableLogSeqs(storage)).resolves.toEqual([]);
  });

  test("repeated foreign occupants: writer probes past them and commits — no wedge", async () => {
    const storage = new InstrumentedStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    // Three consecutive foreign occupants land at seq 0,1,2; the writer
    // probes past each and commits cleanly at seq 3. The old two-write
    // protocol would have wedged on the first orphan.
    storage.failLogCreates = 3;

    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "survivor",
      body: { _id: "survivor" },
    });

    expect(result.entry.seq).toBe(3);
    expect(storage.casAttempts).toBe(3);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1, 2, 3]);
  });

  test("lost ack on log create adopts the same-session same-intent entry", async () => {
    const storage = new LostAckStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    storage.dropNextLogCreateAck = true;
    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "lost-ack",
      body: { _id: "lost-ack", from: "writer" },
    });

    expect(result.entry.seq).toBe(0);
    expect(result.entry.doc_id).toBe("lost-ack");
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
  });

  test("a transient lost ack resolves by readback with no same-seq re-PUT", async () => {
    // The log create lands, then the call fails with a NetworkError. The
    // adapter already retried that call, so the Writer reads the slot back
    // and adopts its own entry instead of resending the create.
    const storage = new TransientLogCreateStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    storage.dropNextLogCreateAck = true;
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "transient",
      body: { _id: "transient", from: "writer" },
    });

    expect(storage.logCreateAttempts).toBe(1);
    expect(result.entry.seq).toBe(0);
    expect(result.entry.doc_id).toBe("transient");
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
  });

  test("same-session same-seq different body is not adopted", async () => {
    const storage = new SameSessionDifferentBodyStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    storage.collideNextLogCreate = true;
    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "writer-doc",
      body: { _id: "writer-doc", from: "writer" },
    });

    expect(result.entry.seq).toBe(1);
    expect(result.entry.doc_id).toBe("writer-doc");
    const planted = decodeJson<LogEntry>((await storage.get(`${LOG_PREFIX}/0.json`))!.body);
    expect(planted.doc_id).toBe("same-session-intruder");
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
  });

  test("commit() walks [log_seq_start, tail_hint) — entries below the bound are NOT GET-required", async () => {
    // Bootstrap with tail_hint=3 and log_seq_start=2, then plant ONLY
    // log/2.json on the bucket. The writer must not GET log/0.json or
    // log/1.json (which don't exist); if it did, `#walkLog` would throw
    // `Internal` for "missing log entry, protocol invariant violation".
    const storage = new MemoryStorage();
    await createCurrentJson(
      storage,
      CURRENT_KEY,
      logStateCurrentJson({ tail_hint: 3, log_seq_start: 2 }),
    );
    const manifestPrefix = `app/test/tenant/t/manifests/${COLL}`;
    await seedLogEntry(storage, manifestPrefix, 2, {
      lsn: "fake-lsn",
      commit_ts: new Date().toISOString(),
      collection: COLL,
      doc_id: "live",
      session: "abcdef",
      after: { _id: "live" },
    });

    // Opt in to the integrity walk: this test's whole point is to assert the
    // walk's range is `[log_seq_start, tail_hint)`, not `[0, tail_hint)`. The
    // walk is gated off by default in production (it's purely observational
    // — see `verifyLogIntegrityOnCommit` JSDoc); turning it on here keeps
    // the test exercising the invariant it claims to test.
    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
      options: { verifyLogIntegrityOnCommit: true },
    });
    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "new-doc",
      body: { _id: "new-doc" },
    });

    expect(result.entry.seq).toBe(3);

    // The writer no longer touches current.json: tail_hint and
    // log_seq_start are BOTH preserved; the new entry lands at log/3.
    const stored = await storage.get(CURRENT_KEY);
    const persisted = decodeJson<CurrentJson>(stored!.body);
    expect(persisted.tail_hint).toBe(3);
    expect(persisted.log_seq_start).toBe(2);
    await expect(durableLogSeqs(storage)).resolves.toEqual([2, 3]);
  });

  test("two concurrent writers: both succeed and leave a dense log", async () => {
    const storage = getOrCreateMemoryStorageForBucket(BUCKET);
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());

    const w1 = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });
    const w2 = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const [r1, r2] = await Promise.all([
      w1.commit({
        op: "I",
        collection: COLL,
        docId: "doc-a",
        body: { _id: "doc-a" },
      }),
      w2.commit({
        op: "I",
        collection: COLL,
        docId: "doc-b",
        body: { _id: "doc-b" },
      }),
    ]);

    expect(r1.entry.seq).not.toBe(r2.entry.seq);
    const seqs = [r1.entry.seq, r2.entry.seq].toSorted();
    expect(seqs).toEqual([0, 1]);
    // At least one writer won outright on its first attempt.

    // Both log entries persisted, no gaps (the discovered tail is 2; the
    // writer doesn't advance the stored hint).
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
  });

  test("emits db.write.class_a_ops_per_logical_write histogram per commit", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const ctx = createObservabilityContext();
    await runWithContext(ctx, async () => {
      await writer.commit({
        op: "I",
        collection: COLL,
        docId: "doc-1",
        body: { _id: "doc-1" },
      });
    });

    // A first-attempt commit is the one committing log create.
    expect(histogramValues(ctx, "db.write.class_a_ops_per_logical_write")).toEqual([1]);
    // Collection label travels.
    const hist = ctx.recorder
      .snapshot()
      .histograms.find((h) => h.name === "db.write.class_a_ops_per_logical_write");
    expect(hist?.labels).toEqual({ collection: COLL });
  });

  test("I, U, and D each cost one log create", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const ctx = createObservabilityContext();
    await runWithContext(ctx, async () => {
      await writer.commit({
        op: "I",
        collection: COLL,
        docId: "doc-d",
        body: { _id: "doc-d" },
      });
      await writer.commit({
        op: "U",
        collection: COLL,
        docId: "doc-d",
        body: { _id: "doc-d", updated: true },
      });
      await writer.commit({ op: "D", collection: COLL, docId: "doc-d" });
    });

    // Each commit is one committing log create and no current.json CAS.
    const samples = histogramValues(ctx, "db.write.class_a_ops_per_logical_write");
    expect(samples).toEqual([1, 1, 1]);
  });

  test("emits db.r2.put.412_total on a log-create conflict + forward re-probe", async () => {
    const storage = new InstrumentedStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    storage.failNextLogCreateOnce = true;

    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    const ctx = createObservabilityContext();
    await runWithContext(ctx, async () => {
      await writer.commit({
        op: "I",
        collection: COLL,
        docId: "doc-cas",
        body: { _id: "doc-cas" },
      });
    });

    // One 412 on the log-create (a foreign occupant landed at our seq);
    // the writer read it back and re-probed forward. No current-json CAS
    // exists anymore.
    expect(sumCounter(ctx, "db.r2.put.412_total")).toBe(1);
    const counters = ctx.recorder.snapshot().counters;
    const logPut412 = counters.find(
      (c) => c.name === "db.r2.put.412_total" && c.labels["step"] === "log-put",
    );
    expect(logPut412).toBeDefined();
    expect(logPut412?.labels["collection"]).toBe(COLL);
    // A foreign 412 is not billed by the logical-write histogram; the
    // winning attempt is one log create and the forward-probe GETs are Class B.
    expect(histogramValues(ctx, "db.write.class_a_ops_per_logical_write")).toEqual([1]);
  });

  test("emits db.r2.put.429_total when storage surfaces a 429 NetworkError", async () => {
    class ThrottlingStorage extends MemoryStorage {
      thrown = false;
      override async put(
        key: string,
        body: Uint8Array,
        opts?: StoragePutOptions,
      ): Promise<StoragePutResult> {
        // Throttle the committing log create only.
        if (!this.thrown && /\/log\/\d+\.json$/.test(key)) {
          this.thrown = true;
          throw new BaerlyError("NetworkError", `S3: throttled on ${key}`, {
            cause: { status: 429 },
          });
        }
        return super.put(key, body, opts);
      }
    }
    const storage = new ThrottlingStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const ctx = createObservabilityContext();
    let thrown: unknown;
    await runWithContext(ctx, async () => {
      try {
        await writer.commit({
          op: "I",
          collection: COLL,
          docId: "doc-429",
          body: { _id: "doc-429", status: "open" },
        });
      } catch (error) {
        thrown = error;
      }
    });
    // A throttled create of unknown outcome reads its slot back, finds it
    // empty, and cannot prove the send will not land: AmbiguousCommit. The
    // 429 counter bumped on the way through the catch arm.
    expect(thrown).toBeInstanceOf(BaerlyError);
    expect((thrown as BaerlyError).code).toBe("AmbiguousCommit");
    expect(sumCounter(ctx, "db.r2.put.429_total")).toBe(1);
  });

  test("outside any observability context emissions are no-ops", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    // Pure smoke: commit succeeds without an active context.
    await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-noop",
      body: { _id: "doc-noop" },
    });
  });

  test("a commit never lands below the log_seq_start observed after it", async () => {
    // Restore can leave snapshot:null with a positive log floor. The
    // writer must respect that floor rather than infer zero from the
    // absent snapshot, which would acknowledge an invisible sub-floor row.
    // Manifest validation enforces log_seq_start <= tail_hint, so probing
    // from the hint also respects the floor for this post-restore shape.
    const storage = new MemoryStorage();
    const RESEEDED_FLOOR = 10;
    await createCurrentJson(
      storage,
      CURRENT_KEY,
      logStateCurrentJson({
        snapshot: null,
        log_seq_start: RESEEDED_FLOOR,
        tail_hint: RESEEDED_FLOOR,
      }),
    );
    // Sub-floor survivors GC has not reached yet — the objects whose
    // presence set `truncatedNext` to 10 in the first place. Seqs 0 and 1
    // are absent because GC swept them: `log/` is walked in LEX order
    // (`0, 1, 10, 11, 2, …`), so a budget-bounded pass deletes the
    // numerically-highest keys before the middle of the range.
    for (let seq = 2; seq <= 9; seq++) {
      await seedLogEntry(storage, `app/test/tenant/t/manifests/${COLL}`, seq);
    }
    // The precondition that makes a probe-too-low writer silently wrong
    // rather than loudly wrong: the slot it would pick is FREE.
    await expect(storage.get(`${LOG_PREFIX}/0.json`)).resolves.toBeNull();

    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "post-restore",
      body: { _id: "post-restore", title: "after a --force reseed" },
    });

    const stored = await storage.get(CURRENT_KEY);
    const floor = decodeJson<CurrentJson>(stored!.body).log_seq_start;
    // The invariant, as a relation against the floor observed AFTER the
    // commit — never against a literal.
    expect(result.entry.seq).toBeGreaterThanOrEqual(floor);
    // …and the row really is where the result says it is, so the
    // assertion above is about a durable object and not just a number.
    await expect(
      storage.get(`${LOG_PREFIX}/${String(result.entry.seq)}.json`),
    ).resolves.not.toBeNull();
  });
});

describe("Writer — writer fence", () => {
  beforeEach(() => {
    resetMemoryStorage();
  });

  /**
   * Bumps `writer_fence.epoch` on `current.json` exactly once, on
   * the K-th `get` of the CAS key (after the writer's step-1 read
   * but before/at its post-commit point). Local to this test
   * file.
   */
  class FenceBumpingStorage extends MemoryStorage {
    bumpAfterReadsCount = -1; // -1 = never
    private currentReads = 0;
    override async get(
      key: string,
      opts?: { signal?: AbortSignal },
    ): Promise<{ body: Uint8Array; etag: string } | null> {
      const result = await super.get(key, opts);
      if (key === CURRENT_KEY && result !== null) {
        this.currentReads++;
        if (this.currentReads === this.bumpAfterReadsCount) {
          const decoded = JSON.parse(new TextDecoder().decode(result.body)) as CurrentJson;
          decoded.writer_fence = {
            ...decoded.writer_fence,
            epoch: decoded.writer_fence.epoch + 1,
            owner: "intruder",
          };
          // Sneak the bump under our own existing etag — simulates
          // a simulated out-of-band fence bump that landed between our step-1
          // read and our step-6 post-read. The bumped body is also
          // returned to the caller so the verify-read sees the new
          // epoch on the very GET that triggered the bump.
          const bumpedBytes = new TextEncoder().encode(JSON.stringify(decoded));
          await super.put(key, bumpedBytes);
          const fresh = await super.get(key, opts);
          if (fresh !== null) {
            return fresh;
          }
        }
      }
      return result;
    }
  }

  test("happy path: epoch unchanged across a commit → commit succeeds", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-fence-ok",
      body: { _id: "doc-fence-ok" },
    });

    const persisted = decodeJson<CurrentJson>((await storage.get(CURRENT_KEY))!.body);
    expect(persisted.writer_fence.epoch).toBe(0);
  });

  test("fence bump no longer aborts a committed write (post-commit verify removed)", async () => {
    const storage = new FenceBumpingStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    // Arm the bump on the SECOND current.json GET. The numbered log/<seq>
    // create IS the commit and nothing after it re-checks the fence, so a
    // fence bump cannot turn a committed, visible entry into an error: the
    // commit succeeds and the entry is durable.
    storage.bumpAfterReadsCount = 2;
    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });

    await writer.commit({
      op: "I",
      collection: COLL,
      docId: "doc-fence-bumped",
      body: { _id: "doc-fence-bumped" },
    });

    // The log entry (the commit) is durable on the bucket.
    const seqs = await durableLogSeqs(storage);
    expect(seqs).toEqual([0]);
    const persistedEntry = decodeJson<LogEntry>((await storage.get(`${LOG_PREFIX}/0.json`))!.body);
    expect(persistedEntry.doc_id).toBe("doc-fence-bumped");
  });
});

describe("Writer — write-tick maintenance dispatch", () => {
  beforeEach(() => {
    resetMemoryStorage();
  });

  /**
   * A recording dispatch that captures each maintenance task WITHOUT
   * running it. The writer hook reads `getCurrentContext()?.maintenance
   * ?.dispatch` at the post-commit point; a no-run spy lets these tests
   * assert the writer's DISPATCH DECISION (did it fire? how many times?)
   * in isolation from `runBoundedMaintenance`'s own behaviour. The
   * runner's effect is exercised separately by the default-inline test
   * below.
   */
  const recordingDispatch = (): {
    maintenance: MaintenanceDispatch;
    calls: () => number;
  } => {
    const spy = vi.fn<(task: () => Promise<void>) => void>(() => {
      // Intentionally do NOT invoke the task — we measure the dispatch
      // decision, not the runner.
    });
    return { maintenance: { dispatch: spy }, calls: () => spy.mock.calls.length };
  };

  const persisted = async (storage: MemoryStorage): Promise<CurrentJson> =>
    decodeJson<CurrentJson>((await storage.get(CURRENT_KEY))!.body);

  /** Seed `current.json` with explicit byte/row/seq state. */
  const seedWith = async (
    storage: MemoryStorage,
    overrides: Partial<CurrentJson>,
  ): Promise<void> => {
    await createCurrentJson(storage, CURRENT_KEY, { ...seedCurrent(), ...overrides });
  };

  // (1) / (1b) DELETED: under single-write commit the writer no longer
  // touches current.json. The live-tail size that drives maintenance is
  // the DERIVED `estimateTailBytes`, exercised by tests (2)/(5)/(6)/(7)
  // below via the observed tail.

  test("(2) a single commit DISPATCHES runBoundedMaintenance when the fold ratio (Gate 1) trips", async () => {
    // Seed so the DERIVED ratio `estimateTailBytes / max(snapshot_bytes,
    // MIN_LIVE) >= 1` trips on a NON-boundary write (prevSeq 1 → tail_hint 2
    // with interval 4 crosses no boundary). The trigger reads the estimate
    // `(tail_hint − log_seq_start) × mean_entry_bytes`, NOT the exact
    // A stamped mean drives it: 2 live entries ×
    // MIN_LIVE bytes/entry far exceeds the floored denominator ⇒ ratio ≫ 1.
    // THE blocking-bug regression: a ratio-tripping write must dispatch.
    const storage = new MemoryStorage();
    await seedWith(storage, {
      tail_hint: 1,
      mean_entry_bytes: MAINTENANCE_MIN_LIVE_BYTES,
      snapshot_bytes: 0,
    });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { maintenance, calls } = recordingDispatch();

    await runWithContext(createObservabilityContext({ maintenance }), () =>
      writer.commit({ op: "I", collection: COLL, docId: "doc-r", body: { _id: "doc-r" } }),
    );

    expect(calls()).toBe(1);
  });

  test("(4) a commit that re-probes past a foreign log-create conflict dispatches EXACTLY once", async () => {
    // The dispatch sits at the success point inside #singleAttemptCommit,
    // reached once per logical commit. A foreign occupant makes the
    // create loop re-probe forward (still ONE attempt), and the single
    // winning create dispatches exactly once.
    const storage = new InstrumentedStorage();
    await createCurrentJson(storage, CURRENT_KEY, {
      ...seedCurrent(),
      tail_hint: 1,
      mean_entry_bytes: MAINTENANCE_MIN_LIVE_BYTES,
      snapshot_bytes: 0,
    });
    storage.failNextLogCreateOnce = true;
    const writer = new Writer({
      storage,
      currentJsonKey: CURRENT_KEY,
    });
    const { maintenance, calls } = recordingDispatch();

    const r = await runWithContext(createObservabilityContext({ maintenance }), () =>
      writer.commit({ op: "I", collection: COLL, docId: "doc-retry", body: { _id: "doc-retry" } }),
    );

    // The re-probe is internal to one attempt — no commit() retry.
    expect(r.entry.seq).toBe(2);
    expect(calls()).toBe(1);
  });

  test("(5) a below-Gate-1 commit that CROSSES a GC-cadence boundary still dispatches", async () => {
    // prevSeq 3 → tail_hint 4 with interval 4 crosses the boundary
    // (floor(3/4)=0 ≠ floor(4/4)=1). Ratio is well below 1 (tiny tail,
    // huge snapshot), so the dispatch is driven purely by GC cadence —
    // proving GC isn't re-coupled to the fold threshold.
    const storage = new MemoryStorage();
    await seedWith(storage, {
      tail_hint: 3,
      snapshot_bytes: 10 * MAINTENANCE_MIN_LIVE_BYTES,
    });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { maintenance, calls } = recordingDispatch();

    await runWithContext(createObservabilityContext({ maintenance }), () =>
      writer.commit({ op: "I", collection: COLL, docId: "doc-b", body: { _id: "doc-b" } }),
    );

    // The writer doesn't advance the stored hint; the commit lands at
    // log/3 (probed from tail_hint=3). The dispatch is driven by the
    // in-memory observed tail (seq+1=4) crossing the GC cadence boundary.
    const after5 = await persisted(storage);
    expect(after5.tail_hint).toBe(3);
    await expect(durableLogSeqs(storage)).resolves.toEqual([3]);
    expect(calls()).toBe(1);
  });

  test("(6) a below-Gate-1 commit that does NOT cross a boundary dispatches ZERO times", async () => {
    // prevSeq 0 → tail_hint 1, interval 4: floor(0/4)=0 = floor(1/4)=0, no
    // boundary. Ratio far below 1. Nothing fires.
    const storage = new MemoryStorage();
    await seedWith(storage, {
      tail_hint: 0,
      snapshot_bytes: 10 * MAINTENANCE_MIN_LIVE_BYTES,
    });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { maintenance, calls } = recordingDispatch();

    await runWithContext(createObservabilityContext({ maintenance }), () =>
      writer.commit({ op: "I", collection: COLL, docId: "doc-n", body: { _id: "doc-n" } }),
    );

    // prevSeq 0 → observedTail 1, no boundary crossed; the writer does
    // not advance the stored hint either.
    const after6 = await persisted(storage);
    expect(after6.tail_hint).toBe(0);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
    expect(calls()).toBe(0);
  });

  test("(7) sequential single commits crossing a gcInterval boundary dispatch on the boundary", async () => {
    // interval 4, prevSeq 3. Each commit advances tail_hint by 1, so the
    // commit landing at tail_hint 4 crosses the boundary (floor(3/4)=0 ≠
    // floor(4/4)=1) and dispatches; the commits landing at 5 and 6 do
    // not. The floor-based crossesGcBoundary is what pins the crossing —
    // a naive `tail_hint % interval === 0` endpoint test would behave the
    // same here at N=1, but the floor form stays correct for any step.
    const storage = new MemoryStorage();
    await seedWith(storage, {
      tail_hint: 3,
      snapshot_bytes: 10 * MAINTENANCE_MIN_LIVE_BYTES,
    });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { maintenance, calls } = recordingDispatch();

    await runWithContext(createObservabilityContext({ maintenance }), async () => {
      for (let i = 0; i < 3; i++) {
        await writer.commit({ op: "I", collection: COLL, docId: `j${i}`, body: { _id: `j${i}` } });
      }
    });

    // The writer doesn't advance the stored hint; the three commits land
    // at log/3,4,5 (probed forward each time). The discovered tail is 6.
    const after7 = await persisted(storage);
    expect(after7.tail_hint).toBe(3);
    await expect(durableLogSeqs(storage)).resolves.toEqual([3, 4, 5]);
    expect(WRITE_TICK_GC_INTERVAL).toBe(4); // pins the boundary arithmetic above
    // Exactly one of the three commits (the one whose observed tail
    // crosses seq 4) crosses the cadence boundary.
    expect(calls()).toBe(1);
  });

  test("(8) a fresh collection (snapshot_bytes 0) dispatches on the boundary but the runner does NOT fold below the first-fold threshold", async () => {
    // No dispatch override → default `dispatchInlineAwaited` runs the
    // real `runBoundedMaintenance` inline. With only a handful of small
    // entries the tail is far below MAINTENANCE_MIN_LIVE_BYTES and the
    // entry floor (WRITE_TICK_MIN_ENTRIES_TO_COMPACT=50), so Gate 1 is
    // false: the runner may GC on the cadence boundary but must NOT fold
    // — log_seq_start stays 0.
    const storage = new MemoryStorage();
    await seedWith(storage, {});
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    // Four small commits → seq 0..4; the 4th (prevSeq 3 → tail_hint 4)
    // crosses the GC boundary and runs maintenance inline.
    await runWithContext(createObservabilityContext(), async () => {
      for (let i = 0; i < 4; i++) {
        await writer.commit({ op: "I", collection: COLL, docId: `f${i}`, body: { _id: `f${i}` } });
      }
    });

    // Below the first-fold threshold (tail far under 64 KB, well under 50
    // entries) the runner must not fold: it never CAS-advances
    // current.json, so tail_hint AND log_seq_start stay at their seed (0)
    // — the discovered tail is 4 (log/0..3).
    const after = await persisted(storage);
    expect(after.tail_hint).toBe(0);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1, 2, 3]);
    expect(after.log_seq_start).toBe(0);
    expect(after.snapshot).toBeNull();
  });

  test("(9) the GC-cadence invariant holds: the discovered tail advances by exactly 1 per commit", async () => {
    // Under single-write commit the stored hint is compactor-only, so the
    // cadence invariant is on the DISCOVERED tail (the committed seq + 1):
    // each commit creates exactly one log entry at the dense tail.
    const storage = new MemoryStorage();
    await seedWith(storage, {});
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const beforeSeqs = await durableLogSeqs(storage);
    const before = beforeSeqs.length;
    const r1 = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "inv-1",
      body: { _id: "inv-1" },
    });
    const afterOneSeqs = await durableLogSeqs(storage);
    const afterOne = afterOneSeqs.length;
    expect(afterOne - before).toBe(1);
    expect(r1.entry.seq).toBe(0);

    // Three sequential single-doc commits add exactly 3 dense entries.
    await writer.commit({ op: "I", collection: COLL, docId: "inv-2", body: { _id: "inv-2" } });
    await writer.commit({ op: "I", collection: COLL, docId: "inv-3", body: { _id: "inv-3" } });
    const r4 = await writer.commit({
      op: "I",
      collection: COLL,
      docId: "inv-4",
      body: { _id: "inv-4" },
    });
    const afterThreeSeqs = await durableLogSeqs(storage);
    expect(afterThreeSeqs.length - afterOne).toBe(3);
    expect(r4.entry.seq).toBe(3);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1, 2, 3]);
  });

  test("(10) maintenance.disabled skips fold/GC dispatch until tail_hint refresh is due", async () => {
    // `disabled: true` suppresses fold/GC, but the writer still dispatches
    // when the tail_hint gap reaches the refresh threshold so a
    // maintenance-off collection does not drift past the probe cap.
    const storage = new MemoryStorage();
    await seedWith(storage, {
      tail_hint: 1,
      mean_entry_bytes: MAINTENANCE_MIN_LIVE_BYTES,
      snapshot_bytes: 0,
    });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const spy = vi.fn<(task: () => Promise<void>) => void>(() => {});

    await runWithContext(
      createObservabilityContext({ maintenance: { dispatch: spy, disabled: true } }),
      () => writer.commit({ op: "I", collection: COLL, docId: "doc-x", body: { _id: "doc-x" } }),
    );

    expect(spy.mock.calls.length).toBe(0);

    const refreshDueStorage = new MemoryStorage();
    await seedWith(refreshDueStorage, {
      tail_hint: 0,
      mean_entry_bytes: MAINTENANCE_MIN_LIVE_BYTES,
      snapshot_bytes: 0,
    });
    const refreshDueWriter = new Writer({
      storage: refreshDueStorage,
      currentJsonKey: CURRENT_KEY,
    });
    const manifestPrefix = `app/test/tenant/t/manifests/${COLL}`;
    for (let i = 0; i < MAINTENANCE_TAIL_HINT_REFRESH_WRITES - 1; i++) {
      await seedLogEntry(refreshDueStorage, manifestPrefix, i, {
        lsn: `z_seed_${i}`,
        commit_ts: "2026-05-01T00:00:00.000Z",
        collection: COLL,
        doc_id: `seed-${i}`,
        session: "seed",
        after: { _id: `seed-${i}` },
      });
    }
    await runWithContext(
      createObservabilityContext({ maintenance: { dispatch: spy, disabled: true } }),
      () =>
        refreshDueWriter.commit({
          op: "I",
          collection: COLL,
          docId: "doc-refresh",
          body: { _id: "doc-refresh" },
        }),
    );

    expect(spy.mock.calls.length).toBe(1);
  });

  test("over-long assembled key surfaces as InvalidConfig, not a storage error", async () => {
    // Each path segment is ≤256 bytes (vetted by assertPathSegment), but
    // their sum overflows S3/R2's 1024-byte full-key ceiling. The first
    // oversized write is `log/0.json`; the guard must reject it EARLY as
    // InvalidConfig rather than let the PUT succeed silently on memory (or
    // fail late as an opaque provider 400).
    const seg = "s".repeat(250);
    const overLongKey = `app/${seg}/tenant/${seg}/manifests/${seg}/${seg}/current.json`;
    const storage = new MemoryStorage();
    await createCurrentJson(storage, overLongKey, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: overLongKey });

    await expect(
      writer.commit({ op: "I", collection: COLL, docId: "doc-1", body: { _id: "doc-1" } }),
    ).rejects.toMatchObject({ code: "InvalidConfig" });
  });

  test("commit rejects a traversal-shaped docId as InvalidConfig, not a storage error", async () => {
    // `Writer.commit` runs `assertDocId(input.docId)` as its first
    // statement so every commit caller (the public write path AND a
    // direct caller like `baerly admin restore`) is covered. A `".."`
    // docId would otherwise write a traversal-shaped log key —
    // reject it EARLY as InvalidConfig, before any PUT lands.
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await expect(
      writer.commit({ op: "I", collection: COLL, docId: "..", body: { _id: ".." } }),
    ).rejects.toMatchObject({ code: "InvalidConfig" });
  });

  test("commit rejects a control-char docId as InvalidConfig, not a storage error", async () => {
    // A `_id` carrying a C0 control char (here `\u0000`) is rejected by
    // the same `assertDocId` guard inside `commit` before any key is
    // assembled or any PUT issued.
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const badId = "doc\u0000evil";
    await expect(
      writer.commit({ op: "I", collection: COLL, docId: badId, body: { _id: badId } }),
    ).rejects.toMatchObject({ code: "InvalidConfig" });
  });
});

/** Counts every storage call so a rejection can be proven I/O-free. */
class OpCountingStorage extends MemoryStorage {
  ops = 0;

  override async get(...args: Parameters<MemoryStorage["get"]>): ReturnType<MemoryStorage["get"]> {
    this.ops++;
    return super.get(...args);
  }

  override async put(...args: Parameters<MemoryStorage["put"]>): ReturnType<MemoryStorage["put"]> {
    this.ops++;
    return super.put(...args);
  }

  override async delete(
    ...args: Parameters<MemoryStorage["delete"]>
  ): ReturnType<MemoryStorage["delete"]> {
    this.ops++;
    return super.delete(...args);
  }

  override list(...args: Parameters<MemoryStorage["list"]>): ReturnType<MemoryStorage["list"]> {
    this.ops++;
    return super.list(...args);
  }
}

describe("Writer — post-image identity", () => {
  const mismatches: ReadonlyArray<readonly [string, unknown]> = [
    ["a different string _id", { _id: "doc-2", v: 1 }],
    ["a missing _id", { v: 1 }],
    ["a null _id", { _id: null, v: 1 }],
    ["a numeric _id", { _id: 42, v: 1 }],
    ["an array body", ["doc-1"]],
    ["a string body", "doc-1"],
  ];

  for (const op of ["I", "U"] as const) {
    for (const [label, body] of mismatches) {
      test(`${op} with ${label} throws InvalidConfig before any storage operation`, async () => {
        const storage = new OpCountingStorage();
        await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
        storage.ops = 0;
        const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

        await expect(
          writer.commit({ op, collection: COLL, docId: "doc-1", body: body as DocumentData }),
        ).rejects.toMatchObject({ code: "InvalidConfig" });
        expect(storage.ops).toBe(0);
        await expect(durableLogSeqs(storage)).resolves.toEqual([]);
      });
    }
  }

  test("an I/U whose body._id equals docId commits", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await writer.commit({ op: "I", collection: COLL, docId: "doc-1", body: { _id: "doc-1" } });
    await writer.commit({
      op: "U",
      collection: COLL,
      docId: "doc-1",
      body: { _id: "doc-1", v: 2 },
    });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
  });

  for (const op of ["I", "U"] as const) {
    test(`${op} under a non-NFC docId throws InvalidConfig before any storage operation`, async () => {
      const storage = new OpCountingStorage();
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      storage.ops = 0;
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
      const docId = "cafe\u0301";

      await expect(
        writer.commit({ op, collection: COLL, docId, body: { _id: docId } }),
      ).rejects.toMatchObject({ code: "InvalidConfig" });
      expect(storage.ops).toBe(0);
      await expect(durableLogSeqs(storage)).resolves.toEqual([]);
    });
  }

  test("a D under a non-NFC docId commits, so a row stored before the NFC rule stays deletable", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await writer.commit({ op: "D", collection: COLL, docId: "cafe\u0301" });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
  });

  test("a D carries no post-image and is not identity-checked", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await writer.commit({ op: "D", collection: COLL, docId: "doc-1" });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
  });
});

describe("Writer — insert guard (first insert wins)", () => {
  const MANIFEST = `app/test/tenant/t/manifests/${COLL}`;
  const DOC = "guarded";
  const guardedInsert = (writer: Writer, absentBelowSeq: number, title = "mine") =>
    writer.commit({
      op: "I",
      collection: COLL,
      docId: DOC,
      body: { _id: DOC, title },
      insertGuard: { absentBelowSeq },
    });

  /** Every object under the collection besides `current.json` and the log. */
  const sideObjects = async (storage: MemoryStorage): Promise<string[]> => {
    const keys: string[] = [];
    for await (const entry of storage.list(`${MANIFEST}/`)) {
      if (!entry.key.endsWith("/current.json") && !entry.key.includes("/log/")) {
        keys.push(entry.key);
      }
    }
    return keys;
  };

  test("a live I in [absentBelowSeq, tail) throws AlreadyExists and commits nothing", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    // The caller's check read saw the tail at 1 (only `other` at 0); a peer
    // then inserted the same doc at 1.
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: "other" });
    await seedLogEntry(storage, MANIFEST, 1, {
      collection: COLL,
      doc_id: DOC,
      after: { _id: DOC, title: "peer" },
    });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const err = await guardedInsert(writer, 1).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(BaerlyError);
    expect(err).toMatchObject({ code: "AlreadyExists", _id: DOC, retriable: false });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
    // Refused before the create: nothing of the losing insert is written.
    await expect(sideObjects(storage)).resolves.toEqual([]);
  });

  test("a later U for the doc in the window also blocks the insert", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: DOC, op: "I" });
    await seedLogEntry(storage, MANIFEST, 1, { collection: COLL, doc_id: DOC, op: "D" });
    await seedLogEntry(storage, MANIFEST, 2, { collection: COLL, doc_id: DOC, op: "U" });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await expect(guardedInsert(writer, 0)).rejects.toMatchObject({ code: "AlreadyExists" });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1, 2]);
  });

  test("an I then a D for the doc in the window lets the guarded insert land", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: DOC, op: "I" });
    await seedLogEntry(storage, MANIFEST, 1, { collection: COLL, doc_id: DOC, op: "D" });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const result = await guardedInsert(writer, 0);
    expect(result.entry.seq).toBe(2);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1, 2]);
  });

  test("a folded window [absentBelowSeq, log_seq_start) is read: a live I there blocks", async () => {
    const storage = new MemoryStorage();
    // A fold moved the floor to 2 after the caller's check saw the tail at 1.
    await createCurrentJson(
      storage,
      CURRENT_KEY,
      logStateCurrentJson({ tail_hint: 2, log_seq_start: 2 }),
    );
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: "other" });
    await seedLogEntry(storage, MANIFEST, 1, { collection: COLL, doc_id: DOC });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await expect(guardedInsert(writer, 1)).rejects.toMatchObject({ code: "AlreadyExists" });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
  });

  test("a retired slot in the folded window throws WriteConflict and commits nothing", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(
      storage,
      CURRENT_KEY,
      logStateCurrentJson({ tail_hint: 2, log_seq_start: 2 }),
    );
    // log/1 was folded and then retired; log/0 is left only to show the
    // writer does not read below `absentBelowSeq`.
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: "other" });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const err = await guardedInsert(writer, 1).catch((error: unknown) => error);
    expect(err).toMatchObject({ code: "WriteConflict", retriable: true });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
  });

  test("an entry naming a different collection in the window refuses; nothing commits past it", async () => {
    // Log prefixes are per collection, so the window only ever holds this
    // collection's entries; an entry naming another collection under this
    // prefix is a corrupt slot, never this doc's row and never a lost race.
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: "elsewhere", doc_id: DOC });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await expect(guardedInsert(writer, 0)).rejects.toMatchObject({ code: "InvalidResponse" });
    await expect(storage.get(logObjectKey(MANIFEST, 1))).resolves.toBeNull();
  });

  test.each(["U", "D"] as const)(
    "insertGuard on op %s throws InvalidConfig before I/O",
    async (op) => {
      const storage = new MemoryStorage();
      const getSpy = vi.spyOn(storage, "get");
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

      await expect(
        writer.commit({
          op,
          collection: COLL,
          docId: DOC,
          ...(op === "U" ? { body: { _id: DOC } } : {}),
          insertGuard: { absentBelowSeq: 0 },
        }),
      ).rejects.toMatchObject({ code: "InvalidConfig" });
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  test("a foreign same-doc I won at the probed slot: AlreadyExists, nothing else is written", async () => {
    // The peer's I lands at the slot this writer probed empty, between its
    // probe and its create. The readback finds the foreign occupant, and the
    // re-run window decision refuses the insert instead of moving forward.
    class PeerWinsSlot extends MemoryStorage {
      armed = true;
      override async put(
        key: string,
        body: Uint8Array,
        opts?: StoragePutOptions,
      ): Promise<StoragePutResult> {
        if (this.armed && /\/log\/\d+\.json$/.test(key)) {
          this.armed = false;
          await seedLogEntry(this, MANIFEST, 0, {
            collection: COLL,
            doc_id: DOC,
            session: "peerss",
            after: { _id: DOC, title: "peer" },
          });
        }
        return super.put(key, body, opts);
      }
    }
    const storage = new PeerWinsSlot();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await expect(guardedInsert(writer, 0)).rejects.toMatchObject({ code: "AlreadyExists" });
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
    const occupant = decodeJson<LogEntry>((await storage.get(`${LOG_PREFIX}/0.json`))!.body);
    expect(occupant.session).toBe("peerss");
    // The losing insert wrote nothing: the create was its only write.
    await expect(sideObjects(storage)).resolves.toEqual([]);
  });

  describe("replayIdentical", () => {
    const replayInsert = (writer: Writer, replayIdentical: boolean, title = "mine") =>
      writer.commit({
        op: "I",
        collection: COLL,
        docId: DOC,
        body: { title, _id: DOC },
        insertGuard: { absentBelowSeq: 0, replayIdentical },
      });

    const seedLiveIdentical = async (storage: MemoryStorage): Promise<LogEntry> => {
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      // Key order differs from the replaying body on purpose.
      return seedLogEntry(storage, MANIFEST, 0, {
        collection: COLL,
        doc_id: DOC,
        session: "origss",
        after: { _id: DOC, title: "mine" },
      });
    };

    test("an identical live row in the window: returns it, no slot, no PUT", async () => {
      const storage = new MemoryStorage();
      const original = await seedLiveIdentical(storage);
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
      const putSpy = vi.spyOn(storage, "put");
      const ctx = createObservabilityContext();

      const result = await runWithContext(ctx, () => replayInsert(writer, true));
      expect(result.entry).toEqual(original);
      expect(putSpy).not.toHaveBeenCalled();
      // A replay is not a logical write: no write-amplification sample.
      expect(histogramValues(ctx, "db.write.class_a_ops_per_logical_write")).toEqual([]);
      await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
      await expect(sideObjects(storage)).resolves.toEqual([]);
    });

    test("the same setup without replayIdentical throws AlreadyExists", async () => {
      const storage = new MemoryStorage();
      await seedLiveIdentical(storage);
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

      await expect(replayInsert(writer, false)).rejects.toMatchObject({
        code: "AlreadyExists",
        _id: DOC,
      });
      await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
    });

    test("a D of the doc last in the window: returns it, no PUT", async () => {
      const storage = new MemoryStorage();
      await seedLiveIdentical(storage);
      await seedLogEntry(storage, MANIFEST, 1, { collection: COLL, doc_id: DOC, op: "D" });
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
      const putSpy = vi.spyOn(storage, "put");

      const result = await replayInsert(writer, true, "other");
      expect(result.entry).toMatchObject({ seq: 1, op: "D" });
      expect(putSpy).not.toHaveBeenCalled();
      await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
    });

    test("a different live body still throws AlreadyExists", async () => {
      const storage = new MemoryStorage();
      await seedLiveIdentical(storage);
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

      await expect(replayInsert(writer, true, "other")).rejects.toMatchObject({
        code: "AlreadyExists",
      });
      await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
    });

    test("an identical foreign occupant at the probed slot replays; nothing else is written", async () => {
      class PeerWinsSlot extends MemoryStorage {
        armed = true;
        override async put(
          key: string,
          body: Uint8Array,
          opts?: StoragePutOptions,
        ): Promise<StoragePutResult> {
          if (this.armed && /\/log\/\d+\.json$/.test(key)) {
            this.armed = false;
            await seedLogEntry(this, MANIFEST, 0, {
              collection: COLL,
              doc_id: DOC,
              session: "peerss",
              after: { _id: DOC, title: "mine" },
            });
          }
          return super.put(key, body, opts);
        }
      }
      const storage = new PeerWinsSlot();
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

      const ctx = createObservabilityContext();
      const result = await runWithContext(ctx, () => replayInsert(writer, true));
      expect(result.entry).toMatchObject({ seq: 0, session: "peerss" });
      // The lost create is not billed as a logical write either.
      expect(histogramValues(ctx, "db.write.class_a_ops_per_logical_write")).toEqual([]);
      await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
      await expect(sideObjects(storage)).resolves.toEqual([]);
    });
  });

  describe("resend", () => {
    const resendInsert = (writer: Writer) =>
      writer.commit({
        op: "I",
        collection: COLL,
        docId: DOC,
        body: { title: "mine", _id: DOC },
        insertGuard: { absentBelowSeq: 0, replayIdentical: true, resend: true },
      });

    test.each([
      ["a D", { op: "D" as const, after: undefined }],
      ["a U to a different body", { op: "U" as const, after: { _id: DOC, title: "edited" } }],
    ])("%s after the first attempt's I in the window: returns it, no PUT", async (_l, last) => {
      const storage = new MemoryStorage();
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      await seedLogEntry(storage, MANIFEST, 0, {
        collection: COLL,
        doc_id: DOC,
        after: { _id: DOC, title: "mine" },
      });
      await seedLogEntry(storage, MANIFEST, 1, { collection: COLL, doc_id: DOC, ...last });
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
      const putSpy = vi.spyOn(storage, "put");

      const result = await resendInsert(writer);
      expect(result.entry).toMatchObject({ seq: 1, op: last.op });
      expect(putSpy).not.toHaveBeenCalled();
      await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
    });

    test("resend without replayIdentical throws InvalidConfig before I/O", async () => {
      const storage = new MemoryStorage();
      const getSpy = vi.spyOn(storage, "get");
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
      await expect(
        writer.commit({
          op: "I",
          collection: COLL,
          docId: DOC,
          body: { _id: DOC },
          insertGuard: { absentBelowSeq: 0, resend: true },
        }),
      ).rejects.toMatchObject({ code: "InvalidConfig" });
      expect(getSpy).not.toHaveBeenCalled();
    });
  });

  test("an unguarded I over a live I in the window still commits (guard is opt-in)", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: DOC });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    const result = await writer.commit({
      op: "I",
      collection: COLL,
      docId: DOC,
      body: { _id: DOC },
    });
    expect(result.entry.seq).toBe(1);
  });
});

describe("Writer — admission (commit-time re-check)", () => {
  const MANIFEST = `app/test/tenant/t/manifests/${COLL}`;
  const DOC = "admitted";
  const refusal = new BaerlyError("CapacityExceeded", "refused by the test admission");

  /** An admission recording each `check` call; it refuses when `refuse` says so. */
  const recordingAdmission = (
    fromSeq: number,
    refuse: (window: readonly LogEntry[]) => boolean = () => false,
  ) => {
    const calls: Array<{ seqs: number[]; tail: number }> = [];
    return {
      calls,
      admission: {
        fromSeq,
        check: (window: readonly LogEntry[], tail: number): undefined => {
          calls.push({ seqs: window.map((e) => e.seq), tail });
          if (refuse(window)) {
            throw refusal;
          }
          return undefined;
        },
      },
    };
  };

  /** Every object under the collection besides `current.json` and the log. */
  const sideObjects = async (storage: MemoryStorage): Promise<string[]> => {
    const keys: string[] = [];
    for await (const entry of storage.list(`${MANIFEST}/`)) {
      if (!entry.key.endsWith("/current.json") && !entry.key.includes("/log/")) {
        keys.push(entry.key);
      }
    }
    return keys;
  };

  test("uncontended: check sees an empty window, and the commit GETs only the empty slot", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: "other" });
    const getSpy = vi.spyOn(storage, "get");
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { calls, admission } = recordingAdmission(1);

    const result = await writer.commit({ op: "D", collection: COLL, docId: DOC, admission });
    expect(result.entry.seq).toBe(1);
    expect(calls).toEqual([{ seqs: [], tail: 1 }]);
    const logGets = getSpy.mock.calls.filter(([key]) => key.startsWith(`${LOG_PREFIX}/`));
    expect(logGets.map(([key]) => key)).toEqual([`${LOG_PREFIX}/1.json`]);
  });

  test("check sees [fromSeq, tail), the folded part included", async () => {
    const storage = new MemoryStorage();
    // A fold moved the floor to 2 after the caller read the tail at 1.
    await createCurrentJson(
      storage,
      CURRENT_KEY,
      logStateCurrentJson({ tail_hint: 2, log_seq_start: 2 }),
    );
    for (const seq of [0, 1, 2]) {
      await seedLogEntry(storage, MANIFEST, seq, { collection: COLL, doc_id: `peer-${seq}` });
    }
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { calls, admission } = recordingAdmission(1);

    const result = await writer.commit({ op: "D", collection: COLL, docId: DOC, admission });
    expect(result.entry.seq).toBe(3);
    expect(calls).toEqual([{ seqs: [1, 2], tail: 3 }]);
  });

  test("a refusal before the create commits nothing and writes nothing", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: "peer" });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { admission } = recordingAdmission(0, (window) => window.length > 0);

    await expect(
      writer.commit({
        op: "U",
        collection: COLL,
        docId: DOC,
        body: { _id: DOC, title: "mine" },
        admission,
      }),
    ).rejects.toBe(refusal);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
    await expect(sideObjects(storage)).resolves.toEqual([]);
  });

  test("a peer wins the probed slot: check re-runs with the occupant, a refusal commits nothing and writes nothing", async () => {
    class PeerWinsSlot extends MemoryStorage {
      armed = true;
      override async put(
        key: string,
        body: Uint8Array,
        opts?: StoragePutOptions,
      ): Promise<StoragePutResult> {
        if (this.armed && /\/log\/\d+\.json$/.test(key)) {
          this.armed = false;
          await seedLogEntry(this, MANIFEST, 0, {
            collection: COLL,
            doc_id: "peer",
            session: "peerss",
          });
        }
        return super.put(key, body, opts);
      }
    }
    const storage = new PeerWinsSlot();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { calls, admission } = recordingAdmission(0, (window) => window.length > 0);

    await expect(
      writer.commit({
        op: "U",
        collection: COLL,
        docId: DOC,
        body: { _id: DOC, title: "mine" },
        admission,
      }),
    ).rejects.toBe(refusal);
    expect(calls).toEqual([
      { seqs: [], tail: 0 },
      { seqs: [0], tail: 1 },
    ]);
    await expect(durableLogSeqs(storage)).resolves.toEqual([0]);
    // The refused commit wrote nothing, as for a lost insert.
    await expect(sideObjects(storage)).resolves.toEqual([]);
  });

  test("with an insert guard, a peer's live row is AlreadyExists before check runs", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    await seedLogEntry(storage, MANIFEST, 0, { collection: COLL, doc_id: DOC });
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const { calls, admission } = recordingAdmission(0, () => true);

    await expect(
      writer.commit({
        op: "I",
        collection: COLL,
        docId: DOC,
        body: { _id: DOC },
        insertGuard: { absentBelowSeq: 0 },
        admission,
      }),
    ).rejects.toMatchObject({ code: "AlreadyExists" });
    expect(calls).toEqual([]);
  });

  test.each([
    ["a negative fromSeq", { fromSeq: -1 }, undefined],
    ["a fractional fromSeq", { fromSeq: 1.5 }, undefined],
    ["a fromSeq other than the insert guard's", { fromSeq: 1 }, { absentBelowSeq: 0 }],
  ] as const)("%s throws InvalidConfig before I/O", async (_label, shape, insertGuard) => {
    const storage = new MemoryStorage();
    const getSpy = vi.spyOn(storage, "get");
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

    await expect(
      writer.commit({
        op: "I",
        collection: COLL,
        docId: DOC,
        body: { _id: DOC },
        admission: { ...shape, check: () => undefined },
        ...(insertGuard !== undefined && { insertGuard }),
      }),
    ).rejects.toMatchObject({ code: "InvalidConfig" });
    expect(getSpy).not.toHaveBeenCalled();
  });

  test("a verdict body replaces a U's post-image, and only it is written", async () => {
    const storage = new MemoryStorage();
    await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
    const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
    const rebased = { _id: DOC, title: "rebased" };

    const result = await writer.commit({
      op: "U",
      collection: COLL,
      docId: DOC,
      body: { _id: DOC, title: "as read" },
      admission: { fromSeq: 0, check: () => ({ body: rebased }) },
    });
    expect(result.entry.after).toEqual(rebased);
    await expect(sideObjects(storage)).resolves.toEqual([]);
  });

  test.each([
    ["on a D", "D", undefined, { _id: DOC }],
    ["on an I", "I", { _id: DOC }, { _id: DOC }],
    ["naming another _id", "U", { _id: DOC }, { _id: "other" }],
  ] as const)(
    "a verdict body %s throws InvalidConfig and commits nothing",
    async (_label, op, body, verdictBody) => {
      const storage = new MemoryStorage();
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

      await expect(
        writer.commit({
          op,
          collection: COLL,
          docId: DOC,
          ...(body !== undefined && { body }),
          admission: { fromSeq: 0, check: () => ({ body: verdictBody }) },
        }),
      ).rejects.toMatchObject({ code: "InvalidConfig" });
      await expect(durableLogSeqs(storage)).resolves.toEqual([]);
    },
  );
});

describe("Writer.commit: each slot's entry is stamped when it is minted", () => {
  const MANIFEST = `app/test/tenant/t/manifests/${COLL}`;
  const T = Date.parse("2026-06-01T00:00:00.000Z");

  /**
   * The first log create loses its slot to a peer whose commit stamped
   * `T + 5 s`; the next create, at the following slot, lands but its
   * response is lost (a retriable `NetworkError` after the put applied),
   * so the writer resolves it by readback. The clock reads `T` when the
   * commit starts and `T + 10 s` once the peer's entry is in place.
   */
  class LostRaceThenLostAck extends MemoryStorage {
    logPuts = 0;
    override async put(
      key: string,
      body: Uint8Array,
      opts?: StoragePutOptions,
    ): Promise<StoragePutResult> {
      if (/\/log\/\d+\.json$/.test(key) && opts?.ifNoneMatch === "*") {
        this.logPuts++;
        if (this.logPuts === 1) {
          await seedLogEntry(this, MANIFEST, 0, {
            collection: COLL,
            doc_id: "peer",
            session: "peerss",
            commit_ts: new Date(T + 5000).toISOString(),
          });
          vi.setSystemTime(T + 10_000);
        } else if (this.logPuts === 2) {
          await super.put(key, body, opts);
          throw new BaerlyError("NetworkError", "response lost after the put applied");
        }
      }
      return super.put(key, body, opts);
    }
  }

  test("a lost race re-stamps the next slot's entry, and a lost ack there is still adopted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T);
      const storage = new LostRaceThenLostAck();
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });

      const result = await writer.commit({
        op: "I",
        collection: COLL,
        docId: "mine",
        body: { _id: "mine" },
      });

      // Adopted at the new slot: one entry of ours, written once.
      expect(result.entry).toMatchObject({ seq: 1, doc_id: "mine" });
      expect(storage.logPuts).toBe(2);
      await expect(durableLogSeqs(storage)).resolves.toEqual([0, 1]);
      const stored = decodeJson<LogEntry>((await storage.get(`${LOG_PREFIX}/1.json`))!.body);
      expect(stored).toEqual(result.entry);
      // Stamped after the race, not when the commit started: no older than
      // the entry below it, and the LSN carries the same instant.
      expect(result.entry.commit_ts).toBe(new Date(T + 10_000).toISOString());
      expect(Date.parse(result.entry.commit_ts)).toBeGreaterThanOrEqual(T + 5000);
      expect(result.entry.lsn.startsWith(`${timestamp(T + 10_000)}_`)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a clock that steps back during a race does not stamp the next entry earlier", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T + 20_000);
      class PeerThenClockBack extends MemoryStorage {
        armed = true;
        override async put(
          key: string,
          body: Uint8Array,
          opts?: StoragePutOptions,
        ): Promise<StoragePutResult> {
          if (this.armed && /\/log\/\d+\.json$/.test(key)) {
            this.armed = false;
            await seedLogEntry(this, MANIFEST, 0, { collection: COLL, session: "peerss" });
            vi.setSystemTime(T);
          }
          return super.put(key, body, opts);
        }
      }
      const storage = new PeerThenClockBack();
      await createCurrentJson(storage, CURRENT_KEY, seedCurrent());
      const writer = new Writer({ storage, currentJsonKey: CURRENT_KEY });
      const result = await writer.commit({
        op: "I",
        collection: COLL,
        docId: "mine",
        body: { _id: "mine" },
      });
      expect(result.entry).toMatchObject({ seq: 1 });
      expect(result.entry.commit_ts).toBe(new Date(T + 20_000).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });
});
