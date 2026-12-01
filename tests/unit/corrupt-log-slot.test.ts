/**
 * A committed-but-corrupt `log/<seq>` slot: an occupied slot whose body no
 * writer of the collection produced there. `Storage` puts are
 * all-or-nothing, so this is bit rot, a foreign writer or a hand edit, not
 * a torn create. Every verb fails closed on it with `InvalidResponse`:
 * reads, `/v1/since`, the snapshot fold and the tree fold refuse, writes
 * never commit past it, and GC and log retirement never delete it.
 */

import {
  type CurrentJson,
  casUpdateCurrentJson,
  decodeJsonBytes,
  encodeJsonBytes,
  type LogEntry,
  logObjectKey,
  MemoryStorage,
} from "@baerly/protocol";
import { describe, expect, test } from "vitest";
import { compact } from "../../packages/server/src/compactor.ts";
import { Db } from "../../packages/server/src/db.ts";
import { runGc } from "../../packages/server/src/gc.ts";
import { listEventsSince } from "../../packages/server/src/http/since.ts";
import { retireLogRange } from "../../packages/server/src/log-retention.ts";
import { foldTree } from "../../packages/server/src/tree/fold.ts";
import { Writer } from "../../packages/server/src/writer.ts";

const APP = "test";
const TENANT = "t";
const COLL = "items";
const PREFIX = `app/${APP}/tenant/${TENANT}/manifests/${COLL}`;
const CURRENT_KEY = `${PREFIX}/current.json`;
const ROWS = 3;

const utf8 = new TextEncoder();

/** Corrupt replacements for the healthy entry stored at a slot. */
const CORRUPTIONS: ReadonlyArray<readonly [string, (healthy: Uint8Array) => Uint8Array]> = [
  ["truncated", (healthy) => healthy.slice(0, Math.floor(healthy.byteLength / 2))],
  ["empty", () => new Uint8Array(0)],
  ["foreign writer", () => utf8.encode(JSON.stringify({ kind: "metrics", value: 1 }))],
  [
    "bit-flipped op (valid JSON)",
    (healthy) => {
      const text = new TextDecoder().decode(healthy);
      // 'I' (0x49) with bit 1 flipped is 'K' (0x4b).
      return utf8.encode(text.replace('"op":"I"', '"op":"K"'));
    },
  ],
  [
    "bit-flipped seq (valid JSON)",
    (healthy) => {
      const entry = decodeJsonBytes<LogEntry>(healthy);
      return encodeJsonBytes({ ...entry, seq: entry.seq ^ 4 });
    },
  ],
  [
    "bit-flipped post-image key (valid JSON)",
    (healthy) => {
      const text = new TextDecoder().decode(healthy);
      // 'r' (0x72) with bit 0 flipped is 's' (0x73): `after` → `afte s`.
      return utf8.encode(text.replace('"after":', '"aftes":'));
    },
  ],
  [
    "wrong collection",
    (healthy) => encodeJsonBytes({ ...decodeJsonBytes<LogEntry>(healthy), collection: "other" }),
  ],
];

/** Slot positions: inside `[log_seq_start, tail_hint)` (walked) or past the hint (probed). */
const POSITIONS = ["probed", "walked"] as const;

interface World {
  readonly storage: MemoryStorage;
  readonly db: Db;
  readonly corruptSeq: number;
  readonly corruptBytes: Uint8Array;
  readonly keysBefore: readonly string[];
}

const listKeys = async (storage: MemoryStorage): Promise<string[]> => {
  const keys: string[] = [];
  for await (const entry of storage.list(`${PREFIX}/`)) {
    keys.push(entry.key);
  }
  return keys.toSorted();
};

/**
 * `ROWS` committed inserts, then the LAST slot replaced by a corrupt body:
 * the slot a writer's tail-find lands next to, so committing past it is the
 * failure under test. `walked` stamps `tail_hint` past it.
 */
const seed = async (
  corrupt: (healthy: Uint8Array) => Uint8Array,
  position: (typeof POSITIONS)[number],
  corruptSeq = ROWS - 1,
): Promise<World> => {
  const storage = new MemoryStorage();
  const db = Db.create({ storage, app: APP, tenant: TENANT });
  for (let i = 0; i < ROWS; i++) {
    await db.collection(COLL).insert({ _id: `d${i}`, n: i });
  }
  if (position === "walked") {
    await casUpdateCurrentJson(storage, CURRENT_KEY, (cur): CurrentJson => ({
      ...cur,
      tail_hint: ROWS,
    }));
  }
  const key = logObjectKey(PREFIX, corruptSeq);
  const healthy = await storage.get(key);
  expect(healthy).not.toBeNull();
  const corruptBytes = corrupt(healthy!.body);
  await storage.put(key, corruptBytes, { contentType: "application/json" });
  return { storage, db, corruptSeq, corruptBytes, keysBefore: await listKeys(storage) };
};

const refusal = { name: "BaerlyError", code: "InvalidResponse" };

/** The corrupt slot is untouched and nothing was committed at the tail. */
const expectSlotIntact = async (world: World): Promise<void> => {
  const got = await world.storage.get(logObjectKey(PREFIX, world.corruptSeq));
  expect(got?.body).toEqual(world.corruptBytes);
  await expect(world.storage.get(logObjectKey(PREFIX, ROWS))).resolves.toBeNull();
};

describe.each(CORRUPTIONS)("a %s body in an occupied log slot", (_label, corrupt) => {
  describe.each(POSITIONS)("%s", (position) => {
    test("reads fail closed rather than drop or skip rows", async () => {
      const world = await seed(corrupt, position);
      const items = world.db.collection(COLL);
      await expect(items.all()).rejects.toMatchObject(refusal);
      await expect(items.count()).rejects.toMatchObject(refusal);
      await expect(items.get("d0")).rejects.toMatchObject(refusal);
    });

    test("/v1/since fails closed", async () => {
      const world = await seed(corrupt, position);
      await expect(
        listEventsSince({ db: world.db, collection: COLL, cursor: "" }),
      ).rejects.toMatchObject(refusal);
    });

    test("the snapshot fold and the tree fold refuse and publish nothing", async () => {
      const world = await seed(corrupt, position);
      const before = await world.storage.get(CURRENT_KEY);
      await expect(
        compact(
          { storage: world.storage, currentJsonKey: CURRENT_KEY },
          { minEntriesToCompact: 1 },
        ),
      ).rejects.toMatchObject(refusal);
      await expect(foldTree({ storage: world.storage, prefix: PREFIX })).rejects.toMatchObject(
        refusal,
      );
      await expect(world.storage.get(CURRENT_KEY)).resolves.toEqual(before);
      await expectSlotIntact(world);
    });

    test.each([
      ["insert", (db: Db) => db.collection(COLL).insert({ _id: "new", n: 9 })],
      ["insert (minted id)", (db: Db) => db.collection(COLL).insert({ n: 9 })],
      ["update", (db: Db) => db.collection(COLL).update("d0", { n: 10 })],
      ["delete", (db: Db) => db.collection(COLL).delete("d0")],
    ] as const)("%s refuses and never commits past the slot", async (_verb, write) => {
      const world = await seed(corrupt, position);
      await expect(write(world.db)).rejects.toMatchObject(refusal);
      await expectSlotIntact(world);
      await expect(listKeys(world.storage)).resolves.toEqual(world.keysBefore);
    });

    test.runIf(position === "probed")(
      "a bare Writer commit refuses at the slot its tail-find reads",
      async () => {
        // No pre-commit read: the tail-find alone must refuse. It validates
        // every slot it fetches; slots below `tail_hint` it does not fetch,
        // which is why this runs only where the slot sits past the hint.
        const world = await seed(corrupt, position);
        const writer = new Writer({ storage: world.storage, currentJsonKey: CURRENT_KEY });
        await expect(
          writer.commit({ op: "I", collection: COLL, docId: "raw", body: { _id: "raw" } }),
        ).rejects.toMatchObject(refusal);
        await expectSlotIntact(world);
      },
    );

    test("GC and log retirement never delete it", async () => {
      const world = await seed(corrupt, position);
      await runGc({ storage: world.storage, currentJsonKey: CURRENT_KEY }, {
        graceMillis: 0,
      } as Parameters<typeof runGc>[1]);
      await retireLogRange(world.storage, CURRENT_KEY);
      await expectSlotIntact(world);
      for (let seq = 0; seq < ROWS; seq++) {
        await expect(world.storage.get(logObjectKey(PREFIX, seq))).resolves.not.toBeNull();
      }
    });
  });
});

describe.each(CORRUPTIONS)("a %s body at seq 0 below tail_hint", (_label, corrupt) => {
  // `tail_hint` sits at the tail, so a writer's tail-find starts there and
  // never reads seq 0. The collection verbs still refuse: each reads the
  // live range `[log_seq_start, tail)` before it commits, and that read
  // decodes seq 0. This is where the no-commit-past guarantee comes from.
  test.each([
    ["insert", (db: Db) => db.collection(COLL).insert({ _id: "new", n: 9 })],
    ["insert (minted id)", (db: Db) => db.collection(COLL).insert({ n: 9 })],
    ["update", (db: Db) => db.collection(COLL).update("d2", { n: 10 })],
    ["delete", (db: Db) => db.collection(COLL).delete("d2")],
  ] as const)("%s refuses and never commits past it", async (_verb, write) => {
    const world = await seed(corrupt, "walked", 0);
    await expect(write(world.db)).rejects.toMatchObject(refusal);
    await expectSlotIntact(world);
    await expect(listKeys(world.storage)).resolves.toEqual(world.keysBefore);
  });
});
