import {
  BaerlyError,
  CODE_RESOLUTIONS,
  type DocumentData,
  isUuidV7,
  jsonValueEqual,
} from "@baerly/protocol";
import { markCallerFacing } from "./caller-facing-error.ts";
import { getCurrentContext } from "./observability/context.ts";
import { assertNfcSegment, assertPathSegment, assertWellFormedSegment } from "./path-segment.ts";

/**
 * Resolution for a non-NFC `_id`. A row stored under one by an earlier
 * release stays readable and deletable, so it is migrated by copy.
 */
const DOC_ID_NFC_RESOLUTION =
  'Pass id.normalize("NFC") for a new _id. To migrate a stored non-NFC row, insert a copy under a fresh NFC id that is not canonically equivalent to the original (for example, omit _id for a UUID), then delete the original.';

/**
 * Resolution for an `_id` with an unpaired surrogate. A row stored under
 * one by an earlier release stays readable and deletable in-process, so it
 * is migrated by copy.
 */
const DOC_ID_WELL_FORMED_RESOLUTION =
  "Pass an _id with no unpaired UTF-16 surrogate (id.isWellFormed() is true), or omit _id for a UUID. To migrate a stored row with such an _id, read it by _id, remove _id from the copy so insert generates a fresh UUID, then delete the original.";

/**
 * Resolution for a point read whose id no row can be stored under.
 */
const READ_ID_RESOLUTION =
  'Pass the _id string of a stored row. A valid _id is non-empty, at most 256 UTF-8 bytes, has no "/" or control characters, does not start with "_", and is not "." or "..".';

/**
 * Guard an `_id` a write is about to store a row under: an insert, a
 * replace, an update, or any `I` / `U` commit. The `_id` analogue of
 * `assertKeySegment` (`db.ts`).
 *
 * Applies {@link assertStoredDocId}, then requires the id to be
 * well-formed UTF-16 (no unpaired surrogate, which no URL or S3 key can
 * carry) and in Unicode Normalization Form C (`id === id.normalize("NFC")`),
 * so each canonical-equivalence class (NFC `é` and NFD `e` + U+0301) has one
 * spelling and one byte form. R2 stores canonically-equivalent keys as one
 * object, so any object a future format keys by `_id` (an index-aware
 * snapshot, say) would otherwise merge two rows whose ids differ only by
 * normalization; the rule keeps that door open, and loosening it later is
 * not a breaking change. Case and compatibility variants (`A` / `a`, `ﬁ` / `fi`)
 * are distinct NFC strings and stay distinct ids.
 *
 * @throws BaerlyError code="InvalidConfig" — the id breaks the key-segment
 *   rule, holds an unpaired surrogate, or is not NFC.
 */
export const assertDocId = (id: string): void => {
  assertStoredDocId(id);
  assertWellFormedSegment(id, "_id", "", DOC_ID_WELL_FORMED_RESOLUTION);
  assertNfcSegment(id, "_id", "", DOC_ID_NFC_RESOLUTION);
};

/**
 * Guard an `_id` that names an existing row: the `doc_id` of a delete.
 * Only the key-segment rule applies (the single shared
 * {@link assertPathSegment}: empty / `"/"` / `"."`|`".."` / C0-C1 control
 * chars / leading `"_"` (ADR-003) / overlong, all as
 * `BaerlyError{code:"InvalidConfig"}`), so a row stored under a non-NFC
 * id, or an id with an unpaired surrogate, before {@link assertDocId}
 * refused them can still be deleted.
 */
export const assertStoredDocId = (id: string): void => {
  assertPathSegment(id, "_id");
};

/**
 * Guard the `id` of a point read (`Collection.get`, `GET
 * /v1/c/:collection/:id`) before any I/O. Applies the stored-id rule
 * ({@link assertStoredDocId}), not the NFC or well-formed write rules, so
 * a row an earlier release stored under such an id stays readable. The error is marked
 * caller-facing so HTTP returns its message with the 400.
 *
 * @throws BaerlyError code="InvalidConfig" — `id` is not a string or breaks
 *   the key-segment rule.
 */
export const assertReadDocId = (id: string): void => {
  let message: string | undefined;
  if (typeof id !== "string") {
    message = `get: _id must be a string, got ${typeof id}`;
  } else {
    try {
      assertPathSegment(id, "_id", "get");
    } catch (error) {
      if (!(error instanceof BaerlyError)) {
        throw error;
      }
      message = error.message;
    }
  }
  if (message !== undefined) {
    throw markCallerFacing(
      new BaerlyError("InvalidConfig", message, { resolution: READ_ID_RESOLUTION }),
    );
  }
};

/**
 * The `AlreadyExists` an insert throws when a live row holds `docId`.
 * Shared by `runInsert`'s check read (`./query.ts`) and the writer's
 * insert guard (`./writer.ts`), so a caller sees one error whichever
 * side caught the collision. Not retriable; `err._id` is `docId`.
 */
export const insertAlreadyExists = (collection: string, docId: string): BaerlyError =>
  new BaerlyError(
    "AlreadyExists",
    `insert: _id ${JSON.stringify(docId)} already exists in collection ${JSON.stringify(collection)}`,
    { resolution: CODE_RESOLUTIONS.AlreadyExists, _id: docId },
  );

/**
 * `true` when the stored live row `stored` is the row an insert of `body`
 * would have written: structurally equal after the JSON round-trip the
 * write path's encoder applies (key order ignored, `undefined` properties
 * dropped). `body` is the insert's post-image `{ ...doc, _id }`; the
 * stored row carries no other server-stamped field (log metadata lives on
 * the `LogEntry`, not in `after`).
 *
 * The `"minted"` arm of {@link priorInsertDecision}.
 */
const insertReplaysRow = (body: DocumentData, stored: DocumentData | undefined): boolean =>
  stored !== undefined && jsonValueEqual(JSON.parse(JSON.stringify(body)), stored);

/**
 * Who chose an insert's `_id`, which decides how the insert treats an
 * earlier entry for it:
 *
 * - `"caller"`: the caller chose it (`Collection.insert`, or an HTTP body
 *   without `mintedId`). A live row is `AlreadyExists`; after a `D` the
 *   insert commits again.
 * - `"minted"`: an SDK minted it (`mintedId`) and this is its first
 *   attempt. A live row equal to the body replays; any other is
 *   `AlreadyExists`. A `D` replays: the SDK mints a fresh UUIDv7 per
 *   call, so a delete of this `_id` means the insert's own `I` already
 *   committed (through a resend that overtook this attempt) and a peer
 *   deleted it.
 * - `"resend"`: an SDK minted it and is resending the insert
 *   (`mintedId` plus `resend`). Any entry for the `_id` since its first attempt is
 *   the first attempt's commit, or a peer's later write over it.
 */
export type InsertIdentity = "caller" | "minted" | "resend";

/** The {@link InsertIdentity} of an insert from its two flags. */
export const insertIdentity = (minted: boolean, resend: boolean): InsertIdentity => {
  if (resend) {
    return "resend";
  }
  return minted ? "minted" : "caller";
};

/**
 * The decision an insert takes on the newest entry for its `_id`: commit
 * (`"absent"`), answer `{ _id }` and write nothing (`"replay"`), or throw
 * `AlreadyExists` (`"exists"`).
 *
 * The one rule the check read (a live row is an `I`), the resend
 * lookback (`./insert-resend.ts`) and the writer's insert guard
 * (`./writer.ts`) all apply, so whichever of them sees the entry, the
 * insert decides the same way. A resend replays on any entry: a `D` or a
 * `U` after its first attempt's `I` proves that `I` committed, so
 * committing again would re-insert a row a peer deleted or overwrite a
 * peer's update. A minted first attempt replays on a `D` for the same
 * reason: the minted `_id` is the insert's idempotency key and the log is
 * its dedupe record, so a `D` of it means this insert already committed.
 * Only a caller-chosen `_id` treats a `D` as absence and re-inserts.
 */
export const priorInsertDecision = (
  identity: InsertIdentity,
  prior: { readonly op: "I" | "U" | "D"; readonly after?: DocumentData },
  body: DocumentData,
): "absent" | "replay" | "exists" => {
  if (identity === "resend") {
    return "replay";
  }
  if (prior.op === "D") {
    return identity === "minted" ? "replay" : "absent";
  }
  return identity === "minted" && insertReplaysRow(body, prior.after) ? "replay" : "exists";
};

/**
 * The Unix-millisecond mint time a canonical UUIDv7 carries in its first
 * 48 bits (RFC 9562 §5.7), as `uuidv7` in `@baerly/protocol` writes it.
 * The clock is the minting client's.
 *
 * @throws BaerlyError code="InvalidConfig" — `id` is not a canonical
 *   UUIDv7 (`isUuidV7`).
 */
export const uuidv7MintMillis = (id: string): number => {
  if (!isUuidV7(id)) {
    throw new BaerlyError("InvalidConfig", `${JSON.stringify(id)} is not a canonical UUIDv7`);
  }
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
};

/**
 * Count an SDK-minted insert answered as a replay of its stored row on
 * `db.write.insert_replayed_total` (labelled by `collection`). A replay
 * commits nothing and records no write metric, so without this counter it
 * is invisible on the canonical line. Shared by `runInsert`'s check read
 * and the writer's insert guard, the two places a replay is decided.
 */
export const recordInsertReplay = (collection: string): void => {
  getCurrentContext()?.recorder.counter("db.write.insert_replayed_total", 1, { collection });
};
