/**
 * Unit tests for `probeTailFrom` — the tolerant forward-probe that
 * discovers the true committed tail by GET-walking `log/<seq>` from a
 * hint and stopping at the first 404. Covers a dense run, a hint
 * already at the tail, a below-tail hint that stops at the first gap,
 * and the cap on a pathologically long run.
 */

import {
  BaerlyError,
  encodeJsonBytes,
  LOG_FORWARD_PROBE_CAP,
  logObjectKey,
  MemoryStorage,
  type Storage,
} from "@baerly/protocol";
import { describe, expect, test } from "vitest";
import { logStateEntry, seedLogEntries } from "../../../tests/fixtures/log-state.ts";
import { findLogTail, probeTailChunk, probeTailFrom } from "./log-tail.ts";

const PREFIX = "app/t/tenant/x/manifests/c";

describe("probeTailFrom", () => {
  test("dense [5,9] from hint=5 walks to the true tail", async () => {
    const storage = new MemoryStorage();
    await seedLogEntries(storage, PREFIX, 5, 10); // seqs 5..9

    const { tail, entries } = await probeTailFrom(storage, PREFIX, 5);
    expect(tail).toBe(10);
    expect(entries.map((e) => e.seq)).toEqual([5, 6, 7, 8, 9]);
  });

  test("a bounded chunk returns an exact tail when its budget includes the miss", async () => {
    const storage = new MemoryStorage();
    await seedLogEntries(storage, PREFIX, 5, 10);
    await expect(probeTailChunk(storage, PREFIX, 5, { cap: 6 })).resolves.toMatchObject({
      kind: "exact",
      tail: 10,
    });
  });

  test("a full bounded chunk returns a certified exclusive lower bound", async () => {
    const storage = new MemoryStorage();
    await seedLogEntries(storage, PREFIX, 5, 11);
    const result = await probeTailChunk(storage, PREFIX, 5, { cap: 5 });
    expect(result).toMatchObject({ kind: "at-least", lowerBound: 10 });
    expect(result.entries.map((entry) => entry.seq)).toEqual([5, 6, 7, 8, 9]);
  });

  test("stopOnRefusal ends the chunk at a refused slot and keeps the entries before it", async () => {
    const inner = new MemoryStorage();
    await seedLogEntries(inner, PREFIX, 5, 11);
    const refused = new BaerlyError("CapacityExceeded", "no room", { cause: { refused: true } });
    const storage: Storage = Object.assign(Object.create(inner) as Storage, {
      get: (key: string) =>
        key === logObjectKey(PREFIX, 8) ? Promise.reject(refused) : inner.get(key),
    });
    const result = await probeTailChunk(storage, PREFIX, 5, { stopOnRefusal: true });
    expect(result).toMatchObject({ kind: "at-least", lowerBound: 8 });
    expect(result.entries.map((entry) => entry.seq)).toEqual([5, 6, 7]);
    // Without it, the refusal propagates.
    await expect(probeTailChunk(storage, PREFIX, 5)).rejects.toBe(refused);
  });

  test("hint already at the tail returns empty", async () => {
    const storage = new MemoryStorage();
    // Nothing seeded at or above the hint.
    const { tail, entries } = await probeTailFrom(storage, PREFIX, 12);
    expect(tail).toBe(12);
    expect(entries).toEqual([]);
  });

  test("hint below several committed walks to the first gap and stops", async () => {
    const storage = new MemoryStorage();
    // Dense 3..7, then a hole at 8 (9 present but unreachable past the gap).
    await seedLogEntries(storage, PREFIX, 3, 8); // seqs 3..7
    await seedLogEntries(storage, PREFIX, 9, 10); // seq 9, after the hole

    const { tail, entries } = await probeTailFrom(storage, PREFIX, 3);
    expect(tail).toBe(8);
    expect(entries.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7]);

    const result = await probeTailChunk(storage, PREFIX, 3, { cap: 10 });
    expect(result).toMatchObject({ kind: "exact", tail: 8 });
    expect(result.entries.map((entry) => entry.seq)).not.toContain(9);
  });

  test("a reclaimed prefix makes a sub-floor hint report a false tail", async () => {
    const storage = new MemoryStorage();
    const logSeqStart = 5;
    await seedLogEntries(storage, PREFIX, logSeqStart, 8);

    await expect(probeTailFrom(storage, PREFIX, 0)).resolves.toEqual({
      tail: 0,
      entries: [],
    });
    const safe = await probeTailFrom(storage, PREFIX, logSeqStart);
    expect(safe.tail).toBe(8);
    expect(safe.entries.map((entry) => entry.seq)).toEqual([5, 6, 7]);
  });

  test("cap exhausted: THROWS Internal instead of silently truncating", async () => {
    // A dense run longer than the cap means the true tail is past the cap.
    // Returning `hint+cap` would silently truncate every downstream read
    // (since.ts / query.ts / GC / export) — so the probe
    // must THROW, mirroring findLogTail's cap-exhaustion guard. Under HR-2
    // the compactor keeps `tail_hint` within REFRESH_INTERVAL of the true
    // tail, so this throw is a pure runaway alarm that never fires in
    // normal operation; a >cap gap means maintenance is broken/disabled.
    const storage = new MemoryStorage();
    await seedLogEntries(storage, PREFIX, 0, 10); // seqs 0..9

    const cap = 4;
    await expect(probeTailFrom(storage, PREFIX, 0, { cap })).rejects.toMatchObject({
      code: "Internal",
    });
  });

  test("default cap is LOG_FORWARD_PROBE_CAP", () => {
    expect(LOG_FORWARD_PROBE_CAP).toBe(100_000);
  });

  test("a non-404 get error propagates — never silently read as the tail", async () => {
    // One real entry at the hint, then a get that THROWS a non-404. A
    // "treat any non-null-miss as tail" regression would resolve to a
    // truncated 1-entry result; the safety property is that it rejects.
    const backing = new MemoryStorage();
    await seedLogEntries(backing, PREFIX, 5, 6); // seq 5 present
    const throwAtSeq6 = logObjectKey(PREFIX, 6);
    // probeTailFrom only ever calls `get`; override just that, delegating
    // every other (unused) method to the backing store.
    const storage: Storage = {
      get: async (key, opts) => {
        if (key === throwAtSeq6) {
          throw new BaerlyError("NetworkError", "boom");
        }
        return backing.get(key, opts);
      },
      put: (key, body, opts) => backing.put(key, body, opts),
      delete: (key, opts) => backing.delete(key, opts),
      list: (prefix, opts) => backing.list(prefix, opts),
    };

    await expect(probeTailFrom(storage, PREFIX, 5)).rejects.toMatchObject({
      code: "NetworkError",
    });
  });

  test("a malformed bounded entry names the corrupt slot's key in its error", async () => {
    const malformed: Storage = {
      get: async () => ({ body: new TextEncoder().encode("{"), etag: "x" }),
      put: async () => ({ etag: "x" }),
      delete: async () => {},
      list: () => {
        throw new Error("list not used by probeTailChunk");
      },
    };

    await expect(probeTailChunk(malformed, PREFIX, 0)).rejects.toMatchObject({
      code: "InvalidResponse",
      message: expect.stringContaining(logObjectKey(PREFIX, 0)),
    });
  });

  test("a malformed bounded entry is InvalidResponse without the SyntaxError as cause", async () => {
    const malformed: Storage = {
      get: async () => ({ body: new TextEncoder().encode("{"), etag: "x" }),
      put: async () => ({ etag: "x" }),
      delete: async () => {},
      list: () => {
        throw new Error("list not used by probeTailChunk");
      },
    };

    const error = await probeTailChunk(malformed, PREFIX, 0).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(BaerlyError);
    expect((error as BaerlyError).code).toBe("InvalidResponse");
    expect((error as BaerlyError).cause).toBeUndefined();
  });

  test("a corrupt slot mid-run fails the probe; it is never stepped over", async () => {
    const storage = new MemoryStorage();
    await seedLogEntries(storage, PREFIX, 5, 8);
    await storage.put(logObjectKey(PREFIX, 6), new TextEncoder().encode("{"));

    await expect(probeTailChunk(storage, PREFIX, 5, { cap: 10 })).rejects.toMatchObject({
      code: "InvalidResponse",
    });
  });

  test("an aborted signal propagates — never silently read as the tail", async () => {
    const storage = new MemoryStorage();
    await seedLogEntries(storage, PREFIX, 5, 8); // seqs 5..7 present

    await expect(
      probeTailFrom(storage, PREFIX, 5, { signal: AbortSignal.abort() }),
    ).rejects.toThrow(/abort/i);
  });
});

describe("findLogTail", () => {
  test("an always-occupied gallop exceeds the cap and throws Internal", async () => {
    // Every slot reads as occupied, so the gallop keeps doubling `step`
    // and never brackets an empty `hi`. It must surface the runaway as
    // `Internal` after `step` passes `LOG_FORWARD_PROBE_CAP` — not loop
    // forever. The gallop is `O(log cap)` GETs (~18), so this is fast and
    // never walks the full cap. Each slot holds a valid entry for it, as
    // the tail-find validates every slot it reads.
    const alwaysOccupied: Storage = {
      get: async (key) => ({
        body: encodeJsonBytes(logStateEntry(Number(/(\d+)\.json$/.exec(key)![1]), {}, "c")),
        etag: "x",
      }),
      put: async () => ({ etag: "x" }),
      delete: async () => {},
      list: () => {
        throw new Error("list not used by findLogTail");
      },
    };

    await expect(findLogTail(alwaysOccupied, PREFIX, 0)).rejects.toMatchObject({
      code: "Internal",
    });
  });

  test.each([0, 1, 2])(
    "a corrupt slot the gallop reads (seq %i of 3) refuses instead of reading as occupied",
    async (corruptSeq) => {
      const storage = new MemoryStorage();
      await seedLogEntries(storage, PREFIX, 0, 3);
      await storage.put(
        logObjectKey(PREFIX, corruptSeq),
        encodeJsonBytes({ kind: "not a log entry" }),
      );
      await expect(findLogTail(storage, PREFIX, 0)).rejects.toMatchObject({
        code: "InvalidResponse",
      });
    },
  );
});
