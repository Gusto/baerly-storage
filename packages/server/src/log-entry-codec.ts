/**
 * The one decoder for stored `log/<seq>.json` bodies. Every kernel site
 * that turns a fetched log object into a `LogEntry` (the read walk, the
 * forward probes, the writer's tail-find and occupant readback, the
 * `/v1/since` seams, the folds) calls {@link decodeLogObject}, so a new
 * site cannot skip the checks.
 *
 * A `Storage` put is all-or-nothing, so an occupied slot never holds a
 * half-written entry. A slot whose body fails these checks holds bytes
 * no writer of this collection produced at that slot: bit rot, a foreign
 * writer, or a hand edit. That slot is committed but corrupt. Every
 * caller that reads it fails closed: it is never treated as absent,
 * skipped, or taken for a lost race, and nothing repairs it
 * automatically. A fold stops at it, so `log_seq_start` never passes it.
 *
 * Writes stop at it only where they read it. The collection verbs read
 * the live range `[log_seq_start, tail)` before committing, so they
 * refuse. The writer's own tail-find reads only the slots its gallop
 * visits from `max(log_seq_start, tail_hint)`; a bare `Writer` commit
 * does not see a corrupt slot below `tail_hint` or between two visited
 * slots.
 */

import { BaerlyError, type LogEntry } from "@baerly/protocol";

// Fatal, so invalid UTF-8 is corruption rather than U+FFFD in a value.
// A leading BOM is still stripped, as `decodeJsonBytes` does.
const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });

/** `<collection-prefix>/log/<seq>.json`, as `logObjectKey` builds it. */
const LOG_OBJECT_KEY_RE = /^(?:.*\/)?([^/]+)\/log\/(0|[1-9][0-9]*)\.json$/s;

/** A decoded body's fields, each still unchecked. */
type Unchecked = { readonly [K in keyof LogEntry]?: unknown };

const isObject = (value: unknown): value is Unchecked =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * Why `value` is not a log entry stored at slot `seq` of `collection`, or
 * `undefined` when it is one. The checks cover the fields every entry
 * carries (`log-entry-shape.md`): `op`, `collection`, `doc_id`, `session`,
 * `seq`, `lsn`, `commit_ts`, and the `I` / `U` post-image. `lsn` is not
 * cross-checked against `session` / `seq`, and `after._id` not against
 * `doc_id`: released readers accept those divergences
 * (`tests/integration/fold-stage0-compatibility-freeze.test.ts`).
 */
const corruption = (value: unknown, collection: string, seq: number): string | undefined => {
  if (!isObject(value)) {
    return "body is not a JSON object";
  }
  const { op, collection: stored, after } = value;
  if (op !== "I" && op !== "U" && op !== "D") {
    return "op is not I, U or D";
  }
  // A canonically-equivalent spelling is not foreign: `isOwnCollection`
  // at the consuming site refuses it with its own caller-facing error.
  if (
    typeof stored !== "string" ||
    (stored !== collection && stored.normalize("NFC") !== collection.normalize("NFC"))
  ) {
    return "collection does not name the collection that owns the slot";
  }
  if (value.seq !== seq) {
    return "seq does not match the slot";
  }
  if (!isNonEmptyString(value.doc_id)) {
    return "doc_id is not a non-empty string";
  }
  if (!isNonEmptyString(value.session)) {
    return "session is not a non-empty string";
  }
  if (typeof value.lsn !== "string" || typeof value.commit_ts !== "string") {
    return "lsn or commit_ts is not a string";
  }
  if (op !== "D" && !isObject(after)) {
    return `an ${op} entry has no document post-image`;
  }
  for (const field of ["after", "before", "key_old"] as const) {
    if (value[field] !== undefined && !isObject(value[field])) {
      return `${field} is not an object`;
    }
  }
  return undefined;
};

/** Errors {@link decodeLogObject} raised for a corrupt slot. */
const corruptSlotErrors = new WeakSet<BaerlyError>();

/**
 * `true` when `error` is {@link decodeLogObject}'s refusal of a
 * committed-but-corrupt slot, as opposed to a storage or transport
 * failure reading it.
 */
export const isCorruptLogObject = (error: unknown): boolean =>
  error instanceof BaerlyError && corruptSlotErrors.has(error);

/**
 * Decode and validate the stored body of the log object at `key`. The
 * expected collection and slot `seq` are read off the key itself, so a
 * caller cannot pass the wrong ones. Pure: no storage call.
 *
 * The message names the key, the failed check and the body length, never
 * stored values.
 *
 * @throws BaerlyError code="InvalidResponse" — the body is not UTF-8 JSON,
 *   or not a log entry for this collection at this slot
 *   ({@link isCorruptLogObject}).
 * @throws BaerlyError code="Internal" — `key` is not a log-object key.
 */
export const decodeLogObject = (key: string, body: Uint8Array): LogEntry => {
  const match = LOG_OBJECT_KEY_RE.exec(key);
  if (match === null) {
    throw new BaerlyError("Internal", `decodeLogObject: ${key} is not a log-object key`);
  }
  let value: unknown;
  let reason: string | undefined;
  try {
    value = JSON.parse(fatalUtf8.decode(body));
  } catch {
    // The parser's message quotes stored text; drop it (see
    // `storedJsonParseError`).
    reason = "body is not valid UTF-8 JSON";
  }
  reason ??= corruption(value, match[1]!, Number(match[2]));
  if (reason !== undefined) {
    const error = new BaerlyError(
      "InvalidResponse",
      `log object ${key} is committed but corrupt: ${reason} (${body.byteLength} bytes); it is never skipped or repaired automatically`,
    );
    corruptSlotErrors.add(error);
    throw error;
  }
  return value as LogEntry;
};
