/**
 * First insert wins: of concurrent `insert`s of one `_id`, exactly one
 * commits and the others throw `AlreadyExists`.
 *
 * Two `Db`s share one `MemoryStorage` through per-`Db` gates, so a test can
 * park one insert at a chosen storage call while the other runs to
 * completion. Each schedule targets one part of the writer's insert guard:
 * the occupant readback after a lost create race, the pre-create window
 * check over entries a peer committed after the check read, and the GETs of
 * window slots a fold moved below `log_seq_start`.
 */

import {
  BaerlyError,
  decodeJsonBytes,
  type DocumentData,
  LOG_RETENTION_SEQ_WINDOW,
  type LogEntry,
  logObjectKey,
  MemoryStorage,
  readCurrentJson,
  type Storage,
  type StoragePutOptions,
  uuidv7,
} from "@baerly/protocol";
import { describe, expect, test } from "vitest";
import {
  legacyIndexMarkerKeys,
  seedLegacyIndexMarkers,
} from "../../../tests/fixtures/legacy-index-markers.ts";
import { seedLogEntries } from "../../../tests/fixtures/log-state.ts";
import { compact } from "./compactor.ts";
import { Db } from "./db.ts";
import { collectionReadContext } from "./db-read-seams.ts";
import { retireLogRange } from "./log-retention.ts";
import { type ObservabilityContext, runWithContext } from "./observability/index.ts";
import { createObservabilityContext } from "./observability/context.ts";
import { runInsert } from "./query.ts";

const APP = "a";
const TENANT = "t";
const COLL = "c";
const PREFIX = `app/${APP}/tenant/${TENANT}/manifests/${COLL}`;
const CURRENT_KEY = `${PREFIX}/current.json`;
const ID = "contested";

/** Write-tick maintenance off: the tests fold and retire explicitly. */
const MAINTENANCE_OFF = createObservabilityContext({ maintenance: { disabled: true } });

type Match = (op: "get" | "put" | "delete", key: string, opts?: StoragePutOptions) => boolean;

interface Hold {
  /** Resolves when the matched call arrives (and is parked). */
  readonly reached: Promise<void>;
  /** Let the parked call through to the shared storage. */
  readonly release: () => void;
}

/**
 * A pass-through view of `inner` whose `hold(match)` parks the first call
 * `match` accepts until released.
 */
const gatedStorage = (inner: Storage): { storage: Storage; hold: (match: Match) => Hold } => {
  const holds: Array<{ match: Match; arrive: () => void; released: Promise<void> }> = [];
  const pass = async (
    op: "get" | "put" | "delete",
    key: string,
    opts?: StoragePutOptions,
  ): Promise<void> => {
    const i = holds.findIndex((h) => h.match(op, key, opts));
    if (i < 0) {
      return;
    }
    const [h] = holds.splice(i, 1);
    h!.arrive();
    await h!.released;
  };
  const storage: Storage = {
    async get(key, opts) {
      await pass("get", key);
      return inner.get(key, opts);
    },
    async put(key, body, opts) {
      await pass("put", key, opts);
      return inner.put(key, body, opts);
    },
    async delete(key, opts) {
      await pass("delete", key);
      return inner.delete(key, opts);
    },
    list: (prefix, opts) => inner.list(prefix, opts),
  };
  const hold = (match: Match): Hold => {
    let arrive!: () => void;
    const reached = new Promise<void>((r) => {
      arrive = r;
    });
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    holds.push({ match, arrive, released });
    return { reached, release };
  };
  return { storage, hold };
};

/** The N-th GET of `current.json` from now on (1-based). */
const nthCurrentJsonGet = (n: number): Match => {
  let seen = 0;
  return (op, key) => op === "get" && key === CURRENT_KEY && ++seen === n;
};

const logCreate: Match = (op, key, opts) =>
  op === "put" && /\/log\/\d+\.json$/.test(key) && opts?.ifNoneMatch === "*";

/** Every log entry still on the bucket for `docId`, in seq order. */
const entriesFor = async (storage: Storage, docId: string = ID): Promise<LogEntry[]> => {
  const out: LogEntry[] = [];
  for await (const item of storage.list(`${PREFIX}/log/`)) {
    const got = await storage.get(item.key);
    const entry = decodeJsonBytes<LogEntry>(got!.body);
    if (entry.doc_id === docId) {
      out.push(entry);
    }
  }
  return out.toSorted((x, y) => x.seq - y.seq);
};

const opsFor = async (storage: Storage, docId: string = ID): Promise<string[]> => {
  const entries = await entriesFor(storage, docId);
  return entries.map((e) => e.op);
};

const setup = async (): Promise<{
  inner: MemoryStorage;
  a: Db;
  aGate: ReturnType<typeof gatedStorage>;
  b: Db;
}> => {
  const inner = new MemoryStorage();
  const aGate = gatedStorage(inner);
  const a = Db.create({ storage: aGate.storage, app: APP, tenant: TENANT });
  const b = Db.create({ storage: inner, app: APP, tenant: TENANT });
  // Provision the collection and put one unrelated row at seq 0, so B's
  // contested insert lands at seq 1.
  await runWithContext(MAINTENANCE_OFF, () => b.collection(COLL).insert({ _id: "seed" }));
  return { inner, a, aGate, b };
};

const insert = async (db: Db, body: DocumentData): Promise<{ _id: string }> =>
  await runWithContext(MAINTENANCE_OFF, () => db.collection(COLL).insert(body));

/** An SDK-minted insert: `doc._id` is `mintedId`, as the HTTP route passes it. */
const mintedInsert = async (
  db: Db,
  body: DocumentData & { _id: string },
  obs: ObservabilityContext = MAINTENANCE_OFF,
) =>
  await runWithContext(obs, () =>
    runInsert(collectionReadContext(db, COLL), body, { mintedId: body._id }),
  );

/** A resend of an SDK-minted insert: `mintedId` plus `resend`. */
const resentInsert = async (db: Db, body: DocumentData & { _id: string }) =>
  await runWithContext(MAINTENANCE_OFF, () =>
    runInsert(collectionReadContext(db, COLL), body, {
      mintedId: body._id,
      resend: { elapsedMs: 0 },
    }),
  );

/** A fresh maintenance-off context, so a test can read its own counters. */
const countingContext = (): ObservabilityContext =>
  createObservabilityContext({ maintenance: { disabled: true } });

const replays = (obs: ObservabilityContext): number =>
  obs.recorder
    .snapshot()
    .counters.filter((c) => c.name === "db.write.insert_replayed_total")
    .reduce((acc, c) => acc + c.value, 0);

const rowOf = (storage: Storage, docId: string = ID): Promise<DocumentData | undefined> =>
  Db.create({ storage, app: APP, tenant: TENANT }).collection(COLL).get(docId);

describe("insert: the first I for an _id wins", () => {
  test("(i) a create that loses its slot to a peer's insert of the same _id throws AlreadyExists", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(logCreate);

    const pending = insert(a, { _id: ID, by: "A" });
    await held.reached;
    await expect(insert(b, { _id: ID, by: "B" })).resolves.toEqual({ _id: ID });
    held.release();

    const err = await pending.catch((error: unknown) => error);
    expect(err).toBeInstanceOf(BaerlyError);
    expect(err).toMatchObject({ code: "AlreadyExists", _id: ID });
    await expect(rowOf(inner)).resolves.toEqual({ _id: ID, by: "B" });
    await expect(opsFor(inner)).resolves.toEqual(["I"]);
  });

  test("(ii) a peer's insert committed after the check read is caught before the create", async () => {
    const { inner, a, aGate, b } = await setup();
    // GET #1 is runInsert's check read; GET #2 is the Writer's Step 1 read.
    const held = aGate.hold(nthCurrentJsonGet(2));

    const pending = insert(a, { _id: ID, by: "A" });
    await held.reached;
    await expect(insert(b, { _id: ID, by: "B" })).resolves.toEqual({ _id: ID });
    // A's tail probe now starts at B's entry, so A would create at the next
    // slot without any 412: only the pre-create window check can catch it.
    held.release();

    await expect(pending).rejects.toMatchObject({ code: "AlreadyExists", _id: ID });
    await expect(rowOf(inner)).resolves.toEqual({ _id: ID, by: "B" });
    await expect(opsFor(inner)).resolves.toEqual(["I"]);
  });

  test("(ii) identical caller-supplied bodies: one insert fulfils, the other throws AlreadyExists", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(nthCurrentJsonGet(2));
    const body = { _id: ID, title: "same" };

    const pending = insert(a, body);
    await held.reached;
    const first = insert(b, body);
    await first;
    held.release();

    const results = await Promise.allSettled([first, pending]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ code: "AlreadyExists" });
    await expect(rowOf(inner)).resolves.toEqual(body);
    await expect(opsFor(inner)).resolves.toEqual(["I"]);
  });

  test("(ii) identical minted bodies: both fulfil with the same _id over one I", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(nthCurrentJsonGet(2));
    const id = uuidv7();
    const body = { _id: id, title: "same" };

    const aObs = countingContext();
    const bObs = countingContext();
    const pending = mintedInsert(a, body, aObs);
    await held.reached;
    // A's check read ran before B committed, so only A's writer window can
    // see B's row: the replay must come from the insert guard.
    await expect(mintedInsert(b, body, bObs)).resolves.toEqual({ _id: id });
    held.release();

    await expect(pending).resolves.toEqual({ _id: id });
    expect([replays(aObs), replays(bObs)]).toEqual([1, 0]);
    await expect(rowOf(inner, id)).resolves.toEqual(body);
    await expect(opsFor(inner, id)).resolves.toEqual(["I"]);
  });

  test("(i) an identical minted body losing its slot replays the peer's I", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(logCreate);
    const id = uuidv7();
    const body = { _id: id, title: "same" };

    const pending = mintedInsert(a, body);
    await held.reached;
    await expect(mintedInsert(b, { title: "same", _id: id })).resolves.toEqual({ _id: id });
    held.release();

    await expect(pending).resolves.toEqual({ _id: id });
    await expect(opsFor(inner, id)).resolves.toEqual(["I"]);
  });

  test("(ii) different minted bodies: the later insert throws AlreadyExists", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(nthCurrentJsonGet(2));
    const id = uuidv7();

    const pending = mintedInsert(a, { _id: id, by: "A" });
    await held.reached;
    await mintedInsert(b, { _id: id, by: "B" });
    held.release();

    await expect(pending).rejects.toMatchObject({ code: "AlreadyExists", _id: id });
    await expect(rowOf(inner, id)).resolves.toEqual({ _id: id, by: "B" });
    await expect(opsFor(inner, id)).resolves.toEqual(["I"]);
  });

  test("an identical minted resend of a row folded into the snapshot replays with no new entry", async () => {
    const { inner, a } = await setup();
    const id = uuidv7();
    const body = { _id: id, title: "same" };
    await mintedInsert(a, body);
    await expect(
      compact({ storage: inner, currentJsonKey: CURRENT_KEY }, { minEntriesToCompact: 1 }),
    ).resolves.toMatchObject({ written: true, logSeqStartAfter: 2 });
    // The row's I (seq 1) is now below log_seq_start: only the snapshot holds it.
    await expect(entriesFor(inner, id)).resolves.toMatchObject([{ op: "I", seq: 1 }]);

    const obs = countingContext();
    await expect(mintedInsert(a, { title: "same", _id: id }, obs)).resolves.toEqual({ _id: id });
    expect(replays(obs)).toBe(1);
    await expect(inner.get(logObjectKey(PREFIX, 2))).resolves.toBeNull();
    await expect(opsFor(inner, id)).resolves.toEqual(["I"]);
    await expect(rowOf(inner, id)).resolves.toEqual(body);
  });

  test("(iii) a fold that moved log_seq_start past the check read's tail does not hide the peer's insert", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(nthCurrentJsonGet(2));

    const pending = insert(a, { _id: ID, by: "A" });
    await held.reached;
    await insert(b, { _id: ID, by: "B" });
    const folded = await compact(
      { storage: inner, currentJsonKey: CURRENT_KEY },
      { minEntriesToCompact: 1 },
    );
    // B's I sits at seq 1, which A's check read saw as the tail; the fold
    // moved the floor to 2.
    expect(folded).toMatchObject({ written: true, logSeqStartAfter: 2 });
    held.release();

    await expect(pending).rejects.toMatchObject({ code: "AlreadyExists", _id: ID });
    await expect(rowOf(inner)).resolves.toEqual({ _id: ID, by: "B" });
    await expect(opsFor(inner)).resolves.toEqual(["I"]);
  });

  test("(iii) retirement deleted part of the folded window: WriteConflict, nothing committed", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(nthCurrentJsonGet(2));

    const pending = insert(a, { _id: ID, by: "A" });
    await held.reached;
    await insert(b, { _id: ID, by: "B" });
    // Fill past the retention window so retirement may delete seqs 0 and 1,
    // B's I among them, after the fold absorbs them.
    const floor = LOG_RETENTION_SEQ_WINDOW + 2;
    await seedLogEntries(inner, PREFIX, 2, floor, () => ({ collection: COLL }));
    await expect(
      compact({ storage: inner, currentJsonKey: CURRENT_KEY }, { minEntriesToCompact: 1 }),
    ).resolves.toMatchObject({ written: true, logSeqStartAfter: floor });
    for (;;) {
      const { deleted } = await retireLogRange(inner, CURRENT_KEY);
      if (deleted === 0) {
        break;
      }
    }
    const head = await readCurrentJson(inner, CURRENT_KEY);
    expect(head?.json.log_delete_floor).toBe(2);
    await expect(inner.get(logObjectKey(PREFIX, 1))).resolves.toBeNull();
    held.release();

    const err = await pending.catch((error: unknown) => error);
    expect(err).toMatchObject({ code: "WriteConflict", retriable: true });
    // Nothing of A's landed: the row is still B's, read through the snapshot.
    await expect(rowOf(inner)).resolves.toEqual({ _id: ID, by: "B" });
    await expect(inner.get(logObjectKey(PREFIX, floor))).resolves.toBeNull();
  });

  test("an index on _id does not move the check read off the full fold", async () => {
    // A peer's insert lands while the check read's tail probe is parked;
    // the commit-time window still sees it, whatever indexes are declared.
    const inner = new MemoryStorage();
    const config = { collections: { [COLL]: { indexes: [{ name: "by_id", on: "_id" }] } } };
    const aGate = gatedStorage(inner);
    const a = Db.create({ storage: aGate.storage, app: APP, tenant: TENANT, config });
    const b = Db.create({ storage: inner, app: APP, tenant: TENANT, config });
    await insert(b, { _id: "seed" });
    const held = aGate.hold((op, key) => op === "get" && /\/log\/\d+\.json$/.test(key));

    const pending = insert(a, { _id: ID, by: "A" });
    await held.reached;
    await insert(b, { _id: ID, by: "B" });
    held.release();

    await expect(pending).rejects.toMatchObject({ code: "AlreadyExists", _id: ID });
    await expect(rowOf(inner)).resolves.toEqual({ _id: ID, by: "B" });
    await expect(opsFor(inner)).resolves.toEqual(["I"]);
  });

  test("legacy _id markers that miss a live row do not let a second insert commit", async () => {
    // A bucket upgraded from a release that wrote index markers: the live
    // row has no `by_id` marker and a ghost id has one. The check folds the
    // log, so the legacy corpus changes nothing.
    const inner = new MemoryStorage();
    const config = { collections: { [COLL]: { indexes: [{ name: "by_id", on: "_id" }] } } };
    const b = Db.create({ storage: inner, app: APP, tenant: TENANT, config });
    await insert(b, { _id: ID, by: "B1" });
    await seedLegacyIndexMarkers(
      inner,
      legacyIndexMarkerKeys(PREFIX, config.collections[COLL].indexes, { _id: "ghost" }, "ghost"),
    );

    await expect(insert(b, { _id: ID, by: "B2" })).rejects.toMatchObject({
      code: "AlreadyExists",
      _id: ID,
    });
    await expect(insert(b, { _id: "ghost" })).resolves.toEqual({ _id: "ghost" });
    await expect(opsFor(inner)).resolves.toEqual(["I"]);
  });

  test("(ii) a resend whose first attempt lands and is deleted after its check read writes nothing", async () => {
    const { inner, a, aGate, b } = await setup();
    const held = aGate.hold(nthCurrentJsonGet(2));
    const id = uuidv7();
    const body = { _id: id, title: "t" };

    // A's check read and lookback see no entry for the id; the first
    // attempt's I and a peer's D then land before A's writer reads its window.
    const pending = resentInsert(a, body);
    await held.reached;
    await mintedInsert(b, body);
    await runWithContext(MAINTENANCE_OFF, () => b.collection(COLL).delete(id));
    held.release();

    await expect(pending).resolves.toEqual({ _id: id });
    await expect(opsFor(inner, id)).resolves.toEqual(["I", "D"]);
    await expect(rowOf(inner, id)).resolves.toBeUndefined();
  });

  test("a minted first attempt after a delete of the _id writes nothing", async () => {
    const { inner, a, b } = await setup();
    const id = uuidv7();
    await mintedInsert(b, { _id: id, by: "B" });
    await runWithContext(MAINTENANCE_OFF, () => b.collection(COLL).delete(id));
    const obs = countingContext();
    await expect(mintedInsert(a, { _id: id, by: "A" }, obs)).resolves.toEqual({ _id: id });
    expect(replays(obs)).toBe(1);
    await expect(opsFor(inner, id)).resolves.toEqual(["I", "D"]);
    await expect(rowOf(inner, id)).resolves.toBeUndefined();
  });

  describe("a stalled minted first attempt after its resend committed and a peer deleted the row", () => {
    // The SDK's first attempt A stalls; its resend R commits the I and a
    // peer deletes the row. A must not re-insert it, wherever it stalled.
    const race = async (gate: Match, beforeRelease?: (inner: MemoryStorage) => Promise<void>) => {
      const { inner, a, aGate, b } = await setup();
      const held = aGate.hold(gate);
      const id = uuidv7();
      const body = { _id: id, title: "t" };

      const pending = mintedInsert(a, body);
      await held.reached;
      await expect(resentInsert(b, body)).resolves.toEqual({ _id: id });
      await runWithContext(MAINTENANCE_OFF, () => b.collection(COLL).delete(id));
      await beforeRelease?.(inner);
      held.release();
      return { inner, id, body, result: await pending };
    };

    test("(a) the check read folds R's I and the D: replays from the read's tail", async () => {
      const { inner, id, result } = await race(nthCurrentJsonGet(1));
      expect(result).toEqual({ _id: id });
      await expect(opsFor(inner, id)).resolves.toEqual(["I", "D"]);
      await expect(rowOf(inner, id)).resolves.toBeUndefined();
    });

    test("(b) R's I and the D land in the writer's window: the insert guard replays", async () => {
      const { inner, id, result } = await race(nthCurrentJsonGet(2));
      expect(result).toEqual({ _id: id });
      await expect(opsFor(inner, id)).resolves.toEqual(["I", "D"]);
      await expect(rowOf(inner, id)).resolves.toBeUndefined();
    });

    test("(c) A's create loses its slot to R's I and the probe passes the D: replays", async () => {
      const { inner, id, result } = await race(logCreate);
      expect(result).toEqual({ _id: id });
      await expect(opsFor(inner, id)).resolves.toEqual(["I", "D"]);
      await expect(rowOf(inner, id)).resolves.toBeUndefined();
    });

    test("(a) residual: a fold that absorbed R's I and the D before the check read lets A commit", async () => {
      // The read's tail no longer holds either entry, and finding them in
      // the folded log would cost GETs on every first attempt.
      const { inner, id, body, result } = await race(nthCurrentJsonGet(1), async (s) => {
        await expect(
          compact({ storage: s, currentJsonKey: CURRENT_KEY }, { minEntriesToCompact: 1 }),
        ).resolves.toMatchObject({ written: true, logSeqStartAfter: 3 });
      });
      expect(result).toEqual({ _id: id });
      await expect(opsFor(inner, id)).resolves.toEqual(["I", "D", "I"]);
      await expect(rowOf(inner, id)).resolves.toEqual(body);
    });
  });

  test("an insert after a delete of the _id lands", async () => {
    const { inner, a, b } = await setup();
    await insert(b, { _id: ID, by: "B" });
    await runWithContext(MAINTENANCE_OFF, () => b.collection(COLL).delete(ID));
    await expect(insert(a, { _id: ID, by: "A" })).resolves.toEqual({ _id: ID });
    await expect(rowOf(inner)).resolves.toEqual({ _id: ID, by: "A" });
  });
});
