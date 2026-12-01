/**
 * Resend recognition: a resent SDK-minted insert (`mintedId` + `resend`)
 * whose first attempt committed returns `{ _id }` and writes nothing, even
 * after a peer deleted or updated the row; when the log back to the first
 * attempt cannot be read, it refuses with `AmbiguousCommit` rather than
 * re-insert.
 * A first attempt keeps the plain minted-insert rules and pays no lookback.
 *
 * Driven through `runInsert` over `MemoryStorage`, with `Date` faked so
 * mint times, `commit_ts` values and the resend's `elapsedMs` can be
 * placed either side of the search floor, including a client clock that
 * disagrees with the server's.
 */

import {
  type DocumentData,
  encodeJsonBytes,
  INSERT_RESEND_CLOCK_MARGIN_MILLIS,
  INSERT_RESEND_LOOKBACK_MAX_READS,
  logObjectKey,
  MemoryStorage,
  readCurrentJson,
  RequestLedger,
  type Storage,
  uuidv7,
} from "@baerly/protocol";
import { fc, test as fcTest } from "@fast-check/vitest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { wrapCountingStorage } from "../../../tests/fixtures/counting-storage.ts";
import { ledgeredStorage } from "../../../tests/fixtures/ledgered-storage.ts";
import { seedLogEntries, seedLogEntry } from "../../../tests/fixtures/log-state.ts";
import { compact } from "./compactor.ts";
import { Db } from "./db.ts";
import { collectionReadContext } from "./db-read-seams.ts";
import { uuidv7MintMillis } from "./doc-id.ts";
import { runWithContext } from "./observability/index.ts";
import { createObservabilityContext } from "./observability/context.ts";
import { runInsert } from "./query.ts";

const APP = "a";
const TENANT = "t";
const COLL = "c";
const PREFIX = `app/${APP}/tenant/${TENANT}/manifests/${COLL}`;
const CURRENT_KEY = `${PREFIX}/current.json`;
const T0 = Date.parse("2026-06-01T00:00:00.000Z");

type Doc = DocumentData & { _id: string };

/** Write-tick maintenance off: the tests fold explicitly. */
const quiet = async <T>(fn: () => Promise<T>): Promise<T> =>
  await runWithContext(createObservabilityContext({ maintenance: { disabled: true } }), fn);

let storage: MemoryStorage;
let db: Db;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  storage = new MemoryStorage();
  db = Db.create({ storage, app: APP, tenant: TENANT });
});
afterEach(() => {
  vi.useRealTimers();
});

const at = (ms: number): void => {
  vi.setSystemTime(T0 + ms);
};

const insertVia = (
  s: Storage,
  doc: Doc,
  opts?: { mintedId?: string; resend?: { elapsedMs: number } },
) =>
  quiet(() =>
    runInsert(
      collectionReadContext(Db.create({ storage: s, app: APP, tenant: TENANT }), COLL),
      doc,
      opts,
    ),
  );

const minted = (doc: Doc) => insertVia(storage, doc, { mintedId: doc._id });
/** A UUIDv7 minted when the client's clock read `T0 + ms`. */
const mintAt = (ms: number): string => {
  const now = Date.now();
  vi.setSystemTime(T0 + ms);
  const id = uuidv7();
  vi.setSystemTime(now);
  return id;
};

/**
 * Resend `doc`. `elapsedMs` defaults to the time since its mint, as a
 * client whose clock agrees with the server's would report it.
 */
const resend = (
  doc: Doc,
  s: Storage = storage,
  elapsedMs = Math.max(0, Date.now() - uuidv7MintMillis(doc._id)),
) => insertVia(s, doc, { mintedId: doc._id, resend: { elapsedMs } });

const logSeqs = async (): Promise<number[]> => {
  const seqs: number[] = [];
  for await (const item of storage.list(`${PREFIX}/log/`)) {
    seqs.push(Number(/\/(\d+)\.json$/.exec(item.key)![1]));
  }
  return seqs.toSorted((x, y) => x - y);
};

const fold = async (): Promise<number> => {
  const r = await compact({ storage, currentJsonKey: CURRENT_KEY }, { minEntriesToCompact: 1 });
  expect(r).toMatchObject({ written: true });
  const head = await readCurrentJson(storage, CURRENT_KEY);
  return head!.json.log_seq_start;
};

/** A byte copy of every object in `s`. */
const clone = async (s: MemoryStorage): Promise<MemoryStorage> => {
  const out = new MemoryStorage();
  for await (const item of s.list("")) {
    const got = await s.get(item.key);
    await out.put(item.key, got!.body);
  }
  return out;
};

/** Log GETs below `floor`: the lookback's folded reads. */
const foldedGets = (s: MemoryStorage, floor: number) => {
  const counting = wrapCountingStorage(s);
  const keys: string[] = [];
  const spy: Storage = {
    get: (key, opts) => {
      keys.push(key);
      return counting.storage.get(key, opts);
    },
    put: (key, body, opts) => counting.storage.put(key, body, opts),
    delete: (key, opts) => counting.storage.delete(key, opts),
    list: (prefix, opts) => counting.storage.list(prefix, opts),
  };
  const below = (): number =>
    keys.filter((k) => {
      const m = /\/log\/(\d+)\.json$/.exec(k);
      return m !== null && Number(m[1]) < floor;
    }).length;
  return { storage: spy, below, gets: () => counting.counts.get };
};

describe("insert resend: a first attempt that committed is recognized", () => {
  test("(a) after a peer delete: { _id }, no new row, no new log entry", async () => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(100);
    await quiet(() => db.collection(COLL).delete(id));
    at(200);
    await expect(resend({ _id: id, title: "t" })).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1]);
    await expect(db.collection(COLL).get(id)).resolves.toBeUndefined();
  });

  test("(a) after a peer delete folded below log_seq_start: found among the folded entries", async () => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(100);
    await quiet(() => db.collection(COLL).delete(id));
    const floor = await fold();
    expect(floor).toBe(2);
    at(200);
    const spy = foldedGets(storage, floor);
    await expect(resend({ _id: id, title: "t" }, spy.storage)).resolves.toEqual({ _id: id });
    expect(spy.below()).toBeGreaterThan(0);
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
    await expect(db.collection(COLL).get(id)).resolves.toBeUndefined();
  });

  test("(b) after a peer update to a different body: { _id }, nothing written", async () => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(100);
    await quiet(() => db.collection(COLL).update(id, { title: "edited" }));
    at(200);
    await expect(resend({ _id: id, title: "t" })).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1]);
    await expect(db.collection(COLL).get(id)).resolves.toEqual({ _id: id, title: "edited" });
  });

  test("a resend whose first attempt never landed commits once", async () => {
    await quiet(() => db.collection(COLL).insert({ _id: "old" }));
    at(INSERT_RESEND_CLOCK_MARGIN_MILLIS + 60_000);
    const id = uuidv7();
    await expect(resend({ _id: id, title: "t" })).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1]);
    await expect(db.collection(COLL).get(id)).resolves.toEqual({ _id: id, title: "t" });
  });

  test("a resend into a collection with no history commits", async () => {
    const id = uuidv7();
    await expect(resend({ _id: id })).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0]);
  });
});

describe("insert resend: unreadable or corrupt history refuses without re-inserting", () => {
  /** First attempt committed, a peer deleted it, and a fold absorbed both. */
  const committedDeletedFolded = async (): Promise<{ id: string; floor: number }> => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(100);
    await quiet(() => db.collection(COLL).delete(id));
    return { id, floor: await fold() };
  };

  test.each(["missing fields", "wrong slot", "null"] as const)(
    "a retained folded slot with %s refuses before acknowledging or re-inserting",
    async (corruption) => {
      const { id, floor } = await committedDeletedFolded();
      const key = logObjectKey(PREFIX, floor - 1);
      let corruptEntry: unknown = null;
      if (corruption === "missing fields") {
        corruptEntry = { commit_ts: "2000-01-01T00:00:00.000Z" };
      } else if (corruption === "wrong slot") {
        corruptEntry = {
          op: "D",
          collection: COLL,
          doc_id: id,
          session: "peer",
          seq: floor + 1,
          lsn: "peer-lsn",
          commit_ts: new Date().toISOString(),
        };
      }
      const body = encodeJsonBytes(corruptEntry);
      await storage.put(key, body);
      at(200);
      const putSpy = vi.spyOn(storage, "put");

      await expect(resend({ _id: id, title: "t" })).rejects.toMatchObject({
        code: "InvalidResponse",
        retriable: false,
      });
      expect(putSpy).not.toHaveBeenCalled();
      await expect(storage.get(key)).resolves.toMatchObject({ body });
      await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
      await expect(db.collection(COLL).get(id)).resolves.toBeUndefined();
    },
  );

  test("(c) log retention deleted the range back to the mint", async () => {
    const { id, floor } = await committedDeletedFolded();
    // Retirement certified and deleted everything below log_seq_start.
    const head = (await readCurrentJson(storage, CURRENT_KEY))!.json;
    await storage.put(CURRENT_KEY, encodeJsonBytes({ ...head, log_delete_floor: floor }));
    for (let seq = 0; seq < floor; seq++) {
      await storage.delete(logObjectKey(PREFIX, seq));
    }
    at(200);
    await expect(resend({ _id: id, title: "t" })).rejects.toMatchObject({
      code: "AmbiguousCommit",
      retriable: false,
      _id: id,
    });
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });

  test("(c) a retained slot in the range is missing", async () => {
    const { id, floor } = await committedDeletedFolded();
    await storage.delete(logObjectKey(PREFIX, floor - 1));
    at(200);
    await expect(resend({ _id: id, title: "t" })).rejects.toMatchObject({
      code: "AmbiguousCommit",
      _id: id,
    });
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });

  test("(d) the range is longer than the lookback's GET budget", async () => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(100);
    await quiet(() => db.collection(COLL).delete(id));
    // Peers' entries after the delete, all inside the skew window.
    const commitTs = new Date().toISOString();
    await seedLogEntries(storage, PREFIX, 2, INSERT_RESEND_LOOKBACK_MAX_READS + 3, () => ({
      collection: COLL,
      commit_ts: commitTs,
    }));
    const floor = await fold();
    expect(floor).toBe(INSERT_RESEND_LOOKBACK_MAX_READS + 3);
    at(200);
    const spy = foldedGets(storage, floor);
    await expect(resend({ _id: id, title: "t" }, spy.storage)).rejects.toMatchObject({
      code: "AmbiguousCommit",
      _id: id,
    });
    expect(spy.below()).toBe(INSERT_RESEND_LOOKBACK_MAX_READS);
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });
});

describe("insert: inserts that are not resends keep their rules", () => {
  test("(e) a caller _id insert after a delete lands", async () => {
    await quiet(() => db.collection(COLL).insert({ _id: "x", by: "B" }));
    await quiet(() => db.collection(COLL).delete("x"));
    await expect(insertVia(storage, { _id: "x", by: "A" })).resolves.toEqual({ _id: "x" });
    await expect(db.collection(COLL).get("x")).resolves.toEqual({ _id: "x", by: "A" });
  });

  test("(e) a caller _id insert after an update is AlreadyExists", async () => {
    await quiet(() => db.collection(COLL).insert({ _id: "x", by: "B" }));
    await quiet(() => db.collection(COLL).update("x", { by: "C" }));
    await expect(insertVia(storage, { _id: "x", by: "B" })).rejects.toMatchObject({
      code: "AlreadyExists",
      _id: "x",
    });
    await expect(logSeqs()).resolves.toEqual([0, 1]);
  });

  test("(f) a minted first attempt after a delete in the read's tail writes nothing", async () => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    await quiet(() => db.collection(COLL).delete(id));
    const asMinted = foldedGets(storage, 0);
    await expect(
      insertVia(asMinted.storage, { _id: id, title: "t" }, { mintedId: id }),
    ).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1]);
    // The D is found in the check read's own tail: no GET beyond a read's.
    const asRead = foldedGets(storage, 0);
    await expect(
      Db.create({ storage: asRead.storage, app: APP, tenant: TENANT }).collection(COLL).get(id),
    ).resolves.toBeUndefined();
    expect(asMinted.gets()).toBe(asRead.gets());
  });

  test("(f) a minted first attempt makes no extra storage call when the tail is younger than the skew window", async () => {
    // Young entries, all folded: the check read's tail is empty, so a
    // resend would have to GET folded entries to look back to its mint.
    const commitTs = new Date().toISOString();
    await quiet(() => db.collection(COLL).insert({ _id: "seed" }));
    await seedLogEntries(storage, PREFIX, 1, 5, () => ({ collection: COLL, commit_ts: commitTs }));
    const floor = await fold();
    const id = uuidv7();
    const doc = { _id: id, title: "t" };

    const asCaller = foldedGets(await clone(storage), floor);
    await insertVia(asCaller.storage, doc);
    const asMinted = foldedGets(await clone(storage), floor);
    await insertVia(asMinted.storage, doc, { mintedId: id });
    const asResend = foldedGets(await clone(storage), floor);
    await insertVia(asResend.storage, doc, { mintedId: id, resend: { elapsedMs: 0 } });

    expect(asMinted.below()).toBe(0);
    expect(asMinted.gets()).toBe(asCaller.gets());
    // The same state as a resend does look back, so the count discriminates.
    expect(asResend.below()).toBeGreaterThan(0);
  });

  test("resend without mintedId is InvalidConfig before I/O", async () => {
    await expect(
      insertVia(storage, { _id: uuidv7() }, { resend: { elapsedMs: 0 } }),
    ).rejects.toMatchObject({
      code: "InvalidConfig",
    });
    await expect(logSeqs()).resolves.toEqual([]);
  });
});

describe("insert resend: any peer history after the first attempt", () => {
  const peerOp = fc.constantFrom("delete", "update", "other", "fold");

  fcTest.prop({ committed: fc.boolean(), ops: fc.array(peerOp, { maxLength: 8 }) })(
    "a resend never adds a second I and never loses the first attempt's absence",
    async ({ committed, ops }) => {
      storage = new MemoryStorage();
      db = Db.create({ storage, app: APP, tenant: TENANT });
      const coll = db.collection(COLL);
      await quiet(() => coll.insert({ _id: "seed" }));
      const id = uuidv7();
      const doc = { _id: id, title: "t" };
      if (committed) {
        await minted(doc);
      }
      let n = 0;
      for (const op of ops) {
        at(++n * 10);
        if (op === "delete") {
          await quiet(() => coll.delete(id));
        } else if (op === "update") {
          await quiet(() => coll.update(id, { title: `u${n}` }));
        } else if (op === "other") {
          await quiet(() => coll.insert({ _id: `o${n}` }));
        } else {
          await compact({ storage, currentJsonKey: CURRENT_KEY }, { minEntriesToCompact: 1 });
        }
      }
      const before = await coll.get(id);
      const seqsBefore = await logSeqs();

      await expect(resend(doc)).resolves.toEqual({ _id: id });

      if (committed) {
        await expect(logSeqs()).resolves.toEqual(seqsBefore);
        await expect(coll.get(id)).resolves.toEqual(before);
      } else {
        await expect(coll.get(id)).resolves.toEqual(doc);
        await expect(logSeqs()).resolves.toHaveLength(seqsBefore.length + 1);
      }
    },
  );
});

describe("insert resend: the search floor survives clock disagreement", () => {
  test("a client wall clock ahead by more than the margin: the arrival term keeps the search going", async () => {
    // The client mints by a clock 60 s ahead and sends the first attempt
    // at server time T0; it lands, a peer deletes it, and an unrelated
    // write follows. The resend reports 3 s since the first send.
    expect(60_000).toBeGreaterThan(INSERT_RESEND_CLOCK_MARGIN_MILLIS);
    const id = mintAt(60_000);
    await minted({ _id: id, title: "t" });
    at(1000);
    await quiet(() => db.collection(COLL).delete(id));
    at(2000);
    await quiet(() => db.collection(COLL).insert({ _id: "other" }));
    at(3000);
    await expect(resend({ _id: id, title: "t" }, storage, 3000)).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1, 2]);
    await expect(db.collection(COLL).get(id)).resolves.toBeUndefined();
  });

  test("a paused monotonic clock (elapsedMs too small): the mint term keeps the search going", async () => {
    // An accurate wall clock mints and sends at T0; the device then sleeps,
    // so the monotonic clock reports 0 ms when the resend goes out 31 s
    // later. A peer deletes the row, and an unrelated write follows.
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(1000);
    await quiet(() => db.collection(COLL).delete(id));
    at(2000);
    await quiet(() => db.collection(COLL).insert({ _id: "other" }));
    at(31_000);
    expect(31_000 - 2000).toBeGreaterThan(INSERT_RESEND_CLOCK_MARGIN_MILLIS);
    await expect(resend({ _id: id, title: "t" }, storage, 0)).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1, 2]);
    await expect(db.collection(COLL).get(id)).resolves.toBeUndefined();
  });

  test("a peer entry at a higher seq whose clock runs behind does not end the search early", async () => {
    // A peer server whose clock runs 5 s behind commits after the first
    // attempt's I and the peer's D.
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(1000);
    await quiet(() => db.collection(COLL).delete(id));
    await seedLogEntry(storage, PREFIX, 2, {
      collection: COLL,
      commit_ts: new Date(T0 - 5000).toISOString(),
    });
    at(2000);
    await expect(resend({ _id: id, title: "t" })).resolves.toEqual({ _id: id });
    await expect(logSeqs()).resolves.toEqual([0, 1, 2]);
    await expect(db.collection(COLL).get(id)).resolves.toBeUndefined();
  });

  test("a client clock 30 min behind finds the first attempt's commit among folded entries", async () => {
    const id = mintAt(-30 * 60_000);
    await minted({ _id: id, title: "t" });
    at(1000);
    await quiet(() => db.collection(COLL).delete(id));
    const floor = await fold();
    at(2000);
    await expect(resend({ _id: id, title: "t" }, storage, 2000)).resolves.toEqual({ _id: id });
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });

  test("a client clock 30 min behind, first attempt never landed: reads to the budget, then AmbiguousCommit", async () => {
    // Folded entries from the last 30 min all postdate the slow mint.
    await quiet(() => db.collection(COLL).insert({ _id: "seed" }));
    const commitTs = new Date(T0 - 10 * 60_000).toISOString();
    await seedLogEntries(storage, PREFIX, 1, INSERT_RESEND_LOOKBACK_MAX_READS + 5, () => ({
      collection: COLL,
      commit_ts: commitTs,
    }));
    const floor = await fold();
    const id = mintAt(-30 * 60_000);
    const spy = foldedGets(storage, floor);
    await expect(resend({ _id: id, title: "t" }, spy.storage, 0)).rejects.toMatchObject({
      code: "AmbiguousCommit",
      _id: id,
    });
    expect(spy.below()).toBe(INSERT_RESEND_LOOKBACK_MAX_READS);
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });
});

describe("insert resend: the lookback stays inside the request ledger", () => {
  test("a ledger without room for the search is AmbiguousCommit, not a refused storage call", async () => {
    const id = uuidv7();
    await minted({ _id: id, title: "t" });
    at(100);
    await quiet(() => db.collection(COLL).delete(id));
    const commitTs = new Date().toISOString();
    await seedLogEntries(storage, PREFIX, 2, 40, () => ({ collection: COLL, commit_ts: commitTs }));
    const floor = await fold();
    at(200);

    const ledger = new RequestLedger({ internal: 25, external: 25 });
    const ctx = createObservabilityContext({ ledger, maintenance: { disabled: true } });
    const counted = foldedGets(storage, floor);
    const ledgered = ledgeredStorage(counted.storage, "internal");
    const ctxFor = collectionReadContext(
      Db.create({ storage: ledgered, app: APP, tenant: TENANT }),
      COLL,
    );
    const err = await Promise.resolve(
      runWithContext(ctx, () =>
        runInsert(ctxFor, { _id: id, title: "t" }, { mintedId: id, resend: { elapsedMs: 200 } }),
      ),
    ).catch((error: unknown) => error);
    expect(err).toMatchObject({ code: "AmbiguousCommit", _id: id });
    // The commit hold's room was never spent on the search.
    expect(ledger.storageRemaining()).toBeGreaterThanOrEqual(9);
    expect(counted.below()).toBeGreaterThan(0);
    await expect(storage.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });
});

describe("insert resend: the lookback leaves the commit its requests", () => {
  test("no ledger size turns a resend into CapacityExceeded once its check read fits", async () => {
    // The first attempt never landed; young folded entries make the
    // lookback read several slots before it reaches seq 0.
    await quiet(() => db.collection(COLL).insert({ _id: "seed" }));
    const commitTs = new Date().toISOString();
    await seedLogEntries(storage, PREFIX, 1, 8, () => ({ collection: COLL, commit_ts: commitTs }));
    await fold();
    const id = uuidv7();
    const pristine = await clone(storage);

    // What the check read alone charges: the same fold a point read runs.
    const probeLedger = new RequestLedger({ internal: 1000, external: 1000 });
    await runWithContext(createObservabilityContext({ ledger: probeLedger }), () =>
      Db.create({ storage: ledgeredStorage(pristine, "internal"), app: APP, tenant: TENANT })
        .collection(COLL)
        .get(id),
    );
    const readCost = probeLedger.charged.internal;

    const outcomes = new Set<string>();
    let committedAt: number | undefined;
    for (let limit = readCost; limit <= 80 && committedAt === undefined; limit++) {
      const s = await clone(pristine);
      const ledger = new RequestLedger({ internal: limit, external: limit });
      const ctx = createObservabilityContext({ ledger, maintenance: { disabled: true } });
      const readCtx = collectionReadContext(
        Db.create({ storage: ledgeredStorage(s, "internal"), app: APP, tenant: TENANT }),
        COLL,
      );
      const outcome = await Promise.resolve(
        runWithContext(ctx, () =>
          runInsert(readCtx, { _id: id }, { mintedId: id, resend: { elapsedMs: 0 } }),
        ),
      ).then(
        () => "committed",
        (error: unknown) => (error as { code: string }).code,
      );
      outcomes.add(outcome);
      if (outcome === "committed") {
        committedAt = limit;
        await expect(s.get(logObjectKey(PREFIX, 8))).resolves.not.toBeNull();
      }
    }
    expect(committedAt).toBeDefined();
    expect([...outcomes].toSorted()).toEqual(["AmbiguousCommit", "committed"]);
  });
});

describe("insert resend: options are checked before any storage call", () => {
  test.each([
    ["a mintedId that is not a UUIDv7", { _id: "x" }, { mintedId: "x", resend: { elapsedMs: 0 } }],
    ["a negative elapsedMs", { _id: "u" }, { resend: { elapsedMs: -1 } }],
    ["a fractional elapsedMs", { _id: "u" }, { resend: { elapsedMs: 1.5 } }],
  ] as const)("%s is InvalidConfig", async (_label, doc, opts) => {
    const id = uuidv7();
    const body = doc._id === "u" ? { _id: id } : doc;
    const resolved = "mintedId" in opts ? opts : { ...opts, mintedId: id };
    const counting = wrapCountingStorage(storage);
    await expect(insertVia(counting.storage, body, resolved)).rejects.toMatchObject({
      code: "InvalidConfig",
    });
    expect(counting.counts).toMatchObject({ get: 0, put: 0, delete: 0, list: 0 });
  });
});
