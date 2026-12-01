/**
 * Mutation fuzzing of the log decoders over the frozen fold-stage0 log
 * corpus (`tests/fixtures/fold-stage0/pre-change/log/`, read-only).
 *
 * Decoders under test:
 * - `readLogEntry` / `walkLogRange` (`packages/server/src/log-walk.ts`) and
 *   `probeTailChunk` (`packages/server/src/log-tail.ts`): stored body
 *   bytes → `LogEntry`, all through `decodeLogObject`
 *   (`packages/server/src/log-entry-codec.ts`).
 * - `lsnParts` (`packages/protocol/src/log.ts`): `lsn` → `{ session, seq }`.
 *
 * Each body sits at its own fixture's slot. A body is accepted only when
 * it is UTF-8 JSON carrying the entry fields for that slot of the
 * collection ({@link logEntryOracle}); `lsn` and `after._id` stay
 * unchecked, so all nine frozen bodies, malformed `lsn` included, decode
 * unchanged. Accepted bodies must equal `JSON.parse` of the stored text
 * exactly; rejected bodies surface as `BaerlyError` code
 * `InvalidResponse`, never a raw parser error.
 * `lsnParts` requires a canonical fixed-width seq in the safe-integer
 * range.
 */
import {
  BaerlyError,
  COUNT_BIT_WIDTH,
  countKey,
  logObjectKey,
  lsnParts,
  MemoryStorage,
} from "@baerly/protocol";
import { fc, test as fcTest } from "@fast-check/vitest";
import { describe, expect, test } from "vitest";
import { probeTailChunk } from "../../packages/server/src/log-tail.ts";
import { readLogEntry, walkLogRange } from "../../packages/server/src/log-walk.ts";
import {
  frozenFixturesByContract,
  loadStage0CompatibilityManifest,
  readFrozenFixtureBytes,
} from "../fixtures/fold-stage0/frozen-corpus.ts";

const PREFIX = "fuzz/tickets";

const manifest = await loadStage0CompatibilityManifest();
const CORPUS: ReadonlyArray<{
  readonly path: string;
  readonly bytes: Uint8Array;
  /** The slot the fixture's body names, where it is stored. */
  readonly seq: number;
}> = await Promise.all(
  frozenFixturesByContract(manifest, "log").map(async ({ path }) => {
    const bytes = await readFrozenFixtureBytes(path);
    const { seq } = JSON.parse(new TextDecoder().decode(bytes)) as { seq: number };
    return { path, bytes, seq };
  }),
);
/** The frozen body stored at each slot `0..8`. */
const BY_SEQ = new Map(CORPUS.map((fixture) => [fixture.seq, fixture.bytes]));
const CORPUS_LSNS: readonly string[] = CORPUS.map(
  ({ bytes }) => (JSON.parse(new TextDecoder().decode(bytes)) as { lsn: string }).lsn,
);

const utf8 = (s: string): number[] => [...new TextEncoder().encode(s)];

/**
 * Byte sequences that steer a mutation toward JSON-significant or
 * decoder-hostile input: structural tokens, escapes, lone surrogates,
 * overflowing numbers, `__proto__`, invalid UTF-8, a BOM.
 */
const HOSTILE_TOKENS: readonly (readonly number[])[] = [
  ...['"', "\\", "{", "}", "[", "]", ",", ":", " ", "\n"].map(utf8),
  ...["null", "true", "1e999", "-0", "\\u", "\\ud800", "\\u0000", '"__proto__"'].map(utf8),
  [0xff],
  [0xc0, 0x80],
  [0xed, 0xa0, 0x80],
  [0xef, 0xbb, 0xbf],
  [0x00],
];

type ByteMutation =
  | { readonly kind: "flip"; readonly at: number; readonly bit: number }
  | { readonly kind: "set"; readonly at: number; readonly byte: number }
  | { readonly kind: "insert"; readonly at: number; readonly bytes: readonly number[] }
  | { readonly kind: "delete"; readonly at: number; readonly len: number }
  | { readonly kind: "truncate"; readonly at: number }
  | { readonly kind: "duplicate"; readonly at: number; readonly len: number };

const byteMutation: fc.Arbitrary<ByteMutation> = fc.oneof(
  fc.record({
    kind: fc.constant("flip" as const),
    at: fc.nat(),
    bit: fc.integer({ min: 0, max: 7 }),
  }),
  fc.record({
    kind: fc.constant("set" as const),
    at: fc.nat(),
    byte: fc.integer({ min: 0, max: 255 }),
  }),
  fc.record({
    kind: fc.constant("insert" as const),
    at: fc.nat(),
    bytes: fc.oneof(
      fc.constantFrom(...HOSTILE_TOKENS),
      fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 4 }),
    ),
  }),
  fc.record({
    kind: fc.constant("delete" as const),
    at: fc.nat(),
    len: fc.integer({ min: 1, max: 16 }),
  }),
  fc.record({ kind: fc.constant("truncate" as const), at: fc.nat() }),
  fc.record({
    kind: fc.constant("duplicate" as const),
    at: fc.nat(),
    len: fc.integer({ min: 1, max: 16 }),
  }),
);

const applyByteMutation = (input: readonly number[], m: ByteMutation): number[] => {
  const out = [...input];
  const at = m.at % (out.length + 1);
  switch (m.kind) {
    case "flip": {
      if (at < out.length) {
        out[at] = out[at]! ^ (1 << m.bit);
      }
      return out;
    }
    case "set": {
      if (at < out.length) {
        out[at] = m.byte;
      }
      return out;
    }
    case "insert": {
      out.splice(at, 0, ...m.bytes);
      return out;
    }
    case "delete": {
      out.splice(at, m.len);
      return out;
    }
    case "truncate": {
      return out.slice(0, at);
    }
    case "duplicate": {
      out.splice(at, 0, ...out.slice(at, at + m.len));
      return out;
    }
  }
};

/** A frozen fixture plus 1–6 stacked byte mutations. */
const mutatedLogBody = fc
  .record({
    fixture: fc.constantFrom(...CORPUS),
    mutations: fc.array(byteMutation, { minLength: 1, maxLength: 6 }),
  })
  .map(({ fixture, mutations }) => ({
    fixture: fixture.path,
    seq: fixture.seq,
    bytes: Uint8Array.from(mutations.reduce(applyByteMutation, [...fixture.bytes])),
  }));

/** Include non-object JSON explicitly rather than relying on mutations to reach it. */
const decoderBody = fc.oneof(
  mutatedLogBody,
  fc.constantFrom("null", "5", '"x"', "[]", "true").map((text) => ({
    fixture: "non-object JSON",
    seq: 0,
    bytes: new TextEncoder().encode(text),
  })),
);

const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Independent model of an accepted log body at slot `seq` of collection
 * `tickets`: UTF-8 JSON object, `op` I/U/D, own collection, `seq` equal to
 * the slot, non-empty `doc_id` and `session`, string `lsn` and
 * `commit_ts`, an object post-image on I/U, and object-or-absent
 * `after` / `before` / `key_old`.
 */
const logEntryOracle = (
  bytes: Uint8Array,
  seq: number,
): { ok: true; value: unknown } | { ok: false } => {
  let value: unknown;
  try {
    value = JSON.parse(fatalUtf8.decode(bytes));
  } catch {
    return { ok: false };
  }
  if (!isRecord(value)) {
    return { ok: false };
  }
  const nonEmpty = (v: unknown): boolean => typeof v === "string" && v !== "";
  const objectOrAbsent = (v: unknown): boolean => v === undefined || isRecord(v);
  const { op, collection, after, before, key_old } = value as Partial<Record<string, unknown>>;
  const ok =
    (op === "I" || op === "U" || op === "D") &&
    typeof collection === "string" &&
    collection.normalize("NFC") === "tickets" &&
    value["seq"] === seq &&
    nonEmpty(value["doc_id"]) &&
    nonEmpty(value["session"]) &&
    typeof value["lsn"] === "string" &&
    typeof value["commit_ts"] === "string" &&
    (op === "D" || isRecord(after)) &&
    objectOrAbsent(after) &&
    objectOrAbsent(before) &&
    objectOrAbsent(key_old);
  return ok ? { ok: true, value } : { ok: false };
};

const settle = async <T>(
  p: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const expectInvalidResponse = (error: unknown): void => {
  expect(error).toBeInstanceOf(BaerlyError);
  expect((error as BaerlyError).code).toBe("InvalidResponse");
};

const storageWith = async (seq: number, bytes: Uint8Array): Promise<MemoryStorage> => {
  const storage = new MemoryStorage();
  await storage.put(logObjectKey(PREFIX, seq), bytes, { contentType: "application/json" });
  return storage;
};

describe("log decoder mutation fuzz: seed corpus", () => {
  test("seeds from all nine frozen log bodies, each of which decodes unmutated at its slot", async () => {
    expect(CORPUS).toHaveLength(9);
    expect([...BY_SEQ.keys()].toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    for (const { bytes, seq } of CORPUS) {
      const storage = await storageWith(seq, bytes);
      await expect(readLogEntry(storage, logObjectKey(PREFIX, seq))).resolves.toEqual(
        JSON.parse(new TextDecoder().decode(bytes)),
      );
    }
  });
});

describe("log decoder mutation fuzz: stored body → LogEntry", () => {
  fcTest.prop({ body: decoderBody })(
    "readLogEntry decodes faithfully or throws InvalidResponse",
    async ({ body }) => {
      const expected = logEntryOracle(body.bytes, body.seq);
      const outcome = await settle(
        readLogEntry(await storageWith(body.seq, body.bytes), logObjectKey(PREFIX, body.seq)),
      );
      if (expected.ok) {
        expect(outcome.ok).toBe(true);
        expect(outcome.ok && outcome.value).toEqual(expected.value);
      } else {
        expect(outcome.ok).toBe(false);
        expectInvalidResponse(!outcome.ok && outcome.error);
      }
    },
  );

  fcTest.prop({ body: decoderBody })(
    "walkLogRange decodes faithfully or throws InvalidResponse, whatever the slot",
    async ({ body }) => {
      const storage = await storageWith(body.seq, body.bytes);
      for (let seq = 0; seq < body.seq; seq++) {
        await storage.put(logObjectKey(PREFIX, seq), BY_SEQ.get(seq)!, {
          contentType: "application/json",
        });
      }
      const expected = logEntryOracle(body.bytes, body.seq);
      const outcome = await settle(walkLogRange(storage, PREFIX, 0, body.seq + 1));
      if (expected.ok) {
        expect(outcome.ok).toBe(true);
        expect(outcome.ok && outcome.value[body.seq]).toEqual(expected.value);
      } else {
        expect(outcome.ok).toBe(false);
        expectInvalidResponse(!outcome.ok && outcome.error);
      }
    },
  );

  fcTest.prop({ body: decoderBody })(
    "probeTailChunk counts the slot occupied and decodes it, or throws InvalidResponse",
    async ({ body }) => {
      const expected = logEntryOracle(body.bytes, body.seq);
      const outcome = await settle(
        probeTailChunk(await storageWith(body.seq, body.bytes), PREFIX, body.seq),
      );
      if (expected.ok) {
        expect(outcome.ok && outcome.value).toEqual({
          kind: "exact",
          tail: body.seq + 1,
          entries: [expected.value],
        });
      } else {
        expect(outcome.ok).toBe(false);
        expectInvalidResponse(!outcome.ok && outcome.error);
      }
    },
  );
});

type CharMutation =
  | { readonly kind: "replace"; readonly at: number; readonly with: string }
  | { readonly kind: "insert"; readonly at: number; readonly text: string }
  | { readonly kind: "delete"; readonly at: number; readonly len: number };

const lsnChar = fc.oneof(
  fc.constantFrom(..."0123456789abcdefghijklmnopqrstuv_"),
  fc.constantFrom("w", "z", "A", "V", "-", ".", "+", " ", "\u0000", "\ud800", "\u{1f600}", "é"),
);

const charMutation: fc.Arbitrary<CharMutation> = fc.oneof(
  fc.record({ kind: fc.constant("replace" as const), at: fc.nat(), with: lsnChar }),
  fc.record({
    kind: fc.constant("insert" as const),
    at: fc.nat(),
    text: fc.array(lsnChar, { minLength: 1, maxLength: 3 }).map((cs) => cs.join("")),
  }),
  fc.record({
    kind: fc.constant("delete" as const),
    at: fc.nat(),
    len: fc.integer({ min: 1, max: 12 }),
  }),
);

const applyCharMutation = (input: string, m: CharMutation): string => {
  const at = m.at % (input.length + 1);
  switch (m.kind) {
    case "replace": {
      return input.slice(0, at) + m.with + input.slice(at + 1);
    }
    case "insert": {
      return input.slice(0, at) + m.text + input.slice(at);
    }
    case "delete": {
      return input.slice(0, at) + input.slice(at + m.len);
    }
  }
};

const mutatedLsn = fc
  .record({
    lsn: fc.constantFrom(...CORPUS_LSNS),
    mutations: fc.array(charMutation, { minLength: 0, maxLength: 4 }),
  })
  .map(({ lsn, mutations }) => mutations.reduce(applyCharMutation, lsn));

const SEQ_CHARS = Math.ceil(COUNT_BIT_WIDTH / 5);
const SEQ_SEGMENT_RE = new RegExp(`^[0-9a-v]{${SEQ_CHARS}}$`);
const MAX_SEQ = 2 ** COUNT_BIT_WIDTH - 1;

describe("log decoder mutation fuzz: lsnParts", () => {
  fcTest.prop({ lsn: mutatedLsn })(
    "lsnParts rejects malformed seqs and faithfully decodes canonical safe seqs",
    ({ lsn }) => {
      const parts = lsn.split("_");
      const token = parts[2] ?? "";
      const canonical =
        parts.length === 3 &&
        token.length === SEQ_CHARS &&
        SEQ_SEGMENT_RE.test(token) &&
        Number.parseInt(token, 32) <= MAX_SEQ;
      if (!canonical) {
        expect(() => lsnParts(lsn)).toThrow(expect.objectContaining({ code: "InvalidResponse" }));
        return;
      }
      const result = lsnParts(lsn);
      expect(result.session).toBe(parts[1]);
      expect(Number.isSafeInteger(result.seq)).toBe(true);
      expect(result.seq).toBeGreaterThanOrEqual(0);
      expect(countKey(result.seq)).toBe(token);
    },
  );

  fcTest.prop({ lsn: mutatedLsn })(
    "lsnParts round-trips any in-range 11-digit base-32 seq segment",
    ({ lsn }) => {
      const parts = lsn.split("_");
      fc.pre(parts.length === 3 && SEQ_SEGMENT_RE.test(parts[2]!));
      fc.pre(Number.parseInt(parts[2]!, 32) <= MAX_SEQ);
      const { seq } = lsnParts(lsn);
      expect(Number.isSafeInteger(seq)).toBe(true);
      expect(seq).toBeGreaterThanOrEqual(0);
      expect(countKey(seq)).toBe(parts[2]);
    },
  );
});

/**
 * The mutation fuzz above reaches these only by chance: the seq token is
 * 11 of ~40 characters and each case needs one specific edit. Loosening
 * `lsnParts` to accept any of them still passes the fuzz properties above,
 * so each is pinned directly. The lsn shape is `<time>_<session>_<seq>`.
 */
describe("log decoder mutation fuzz: lsnParts non-canonical seqs", () => {
  const lsnWith = (token: string): string => `time_session_${token}`;
  const maxSeqToken = countKey(MAX_SEQ);
  const firstSeqToken = countKey(0);

  test("canonical boundary seqs decode: 0 and the largest safe integer", () => {
    expect(lsnParts(lsnWith(firstSeqToken))).toEqual({ session: "session", seq: 0 });
    expect(lsnParts(lsnWith(maxSeqToken))).toEqual({ session: "session", seq: MAX_SEQ });
  });

  test.each([
    ["extra leading digit", `0${firstSeqToken}`],
    ["extra trailing digit", `${firstSeqToken}0`],
    ["one char short", firstSeqToken.slice(1)],
    ["empty", ""],
    ["uppercase digits", firstSeqToken.toUpperCase()],
    ["letter above v", `${firstSeqToken.slice(0, -1)}w`],
    ["letter z", `${firstSeqToken.slice(0, -1)}z`],
    ["sign", `-${firstSeqToken.slice(1)}`],
    ["plus sign", `+${firstSeqToken.slice(1)}`],
    ["leading space", ` ${firstSeqToken.slice(1)}`],
    ["decimal point", `${firstSeqToken.slice(0, -1)}.`],
    ["exponent", "1e3"],
    ["short canonical-looking", "01"],
    // One past MAX_SEQ decodes to seq -1, a safe integer, so only the
    // sign check refuses it; the all-`v` token decodes far below the
    // safe range.
    ["one past the safe range", (MAX_SEQ + 1).toString(32).padStart(SEQ_CHARS, "0")],
    ["largest 11-char token", "v".repeat(SEQ_CHARS)],
  ])("rejects a non-canonical seq token: %s", (_label, token) => {
    expect(() => lsnParts(lsnWith(token))).toThrow(
      expect.objectContaining({ code: "InvalidResponse" }),
    );
  });

  test.each([
    ["trailing empty segment", `${lsnWith(firstSeqToken)}_`],
    ["extra segment", `${lsnWith(firstSeqToken)}_x`],
    ["missing segment", `session_${firstSeqToken}`],
    ["empty string", ""],
  ])("rejects a wrong segment count: %s", (_label, lsn) => {
    expect(() => lsnParts(lsn)).toThrow(expect.objectContaining({ code: "InvalidResponse" }));
  });
});
