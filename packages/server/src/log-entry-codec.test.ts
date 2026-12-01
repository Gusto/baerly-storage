import { encodeJsonBytes, type LogEntry, logObjectKey } from "@baerly/protocol";
import { describe, expect, test } from "vitest";
import { decodeLogObject } from "./log-entry-codec.ts";

const PREFIX = "app/a/tenant/t/manifests/tickets";
const KEY = logObjectKey(PREFIX, 4);

const entry: LogEntry = {
  lsn: "2c12m29vv_capture_7vvvvvvvvvr",
  commit_ts: "2026-08-01T00:00:00.000Z",
  op: "U",
  collection: "tickets",
  doc_id: "row",
  session: "capture",
  seq: 4,
  after: { _id: "row", n: 1 },
};

const bytes = (value: unknown): Uint8Array => encodeJsonBytes(value);
const without = (field: keyof LogEntry): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...entry };
  delete copy[field];
  return copy;
};

describe("decodeLogObject", () => {
  test("returns the entry a writer of the collection stored at the slot", () => {
    expect(decodeLogObject(KEY, bytes(entry))).toEqual(entry);
  });

  test.each([
    ["U+2028 in app", "app/a\u2028b/tenant/t/manifests/tickets"],
    ["U+2029 in app", "app/a\u2029b/tenant/t/manifests/tickets"],
    ["U+2028 in tenant", "app/a/tenant/t\u2028u/manifests/tickets"],
    ["U+2029 in tenant", "app/a/tenant/t\u2029u/manifests/tickets"],
  ])("accepts a valid key with %s", (_label, prefix) => {
    expect(decodeLogObject(logObjectKey(prefix, entry.seq), bytes(entry))).toEqual(entry);
  });

  test("accepts a D without a post-image and unknown fields", () => {
    const del = { ...without("after"), op: "D", future_field: [1] };
    expect(decodeLogObject(KEY, bytes(del))).toEqual(del);
  });

  test("accepts a canonically-equivalent collection spelling, left to isOwnCollection", () => {
    const nfd = "tickét".normalize("NFD");
    const key = logObjectKey("app/a/tenant/t/manifests/tickét", 4);
    expect(decodeLogObject(key, bytes({ ...entry, collection: nfd })).collection).toBe(nfd);
  });

  test.each([
    ["empty body", new Uint8Array(0)],
    ["truncated body", bytes(entry).slice(0, 40)],
    ["invalid UTF-8", Uint8Array.from([0x7b, 0xff, 0x7d])],
    ["a JSON array", bytes([entry])],
    ["JSON null", bytes(null)],
    ["foreign JSON object", bytes({ kind: "metrics" })],
    ["unknown op", bytes({ ...entry, op: "K" })],
    ["another collection", bytes({ ...entry, collection: "other" })],
    ["missing collection", bytes(without("collection"))],
    ["seq of another slot", bytes({ ...entry, seq: 5 })],
    ["string seq", bytes({ ...entry, seq: "4" })],
    ["missing doc_id", bytes(without("doc_id"))],
    ["empty doc_id", bytes({ ...entry, doc_id: "" })],
    ["missing session", bytes(without("session"))],
    ["missing lsn", bytes(without("lsn"))],
    ["missing commit_ts", bytes(without("commit_ts"))],
    ["U without a post-image", bytes(without("after"))],
    ["I with a non-object post-image", bytes({ ...entry, op: "I", after: [1] })],
    ["non-object before", bytes({ ...entry, before: "x" })],
    ["non-object key_old", bytes({ ...entry, key_old: 1 })],
  ])("refuses %s as InvalidResponse, naming the key but no stored value", (_label, body) => {
    let caught: unknown;
    try {
      decodeLogObject(KEY, body);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ name: "BaerlyError", code: "InvalidResponse" });
    expect((caught as Error).message).toContain(KEY);
    expect((caught as Error).message).not.toContain("capture");
  });

  test("a key that is not a log-object key is an Internal caller bug", () => {
    expect(() => decodeLogObject(`${PREFIX}/current.json`, bytes(entry))).toThrow(
      expect.objectContaining({ code: "Internal" }),
    );
  });
});
