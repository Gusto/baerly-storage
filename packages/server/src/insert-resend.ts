/**
 * Resend recognition for SDK-minted inserts: before a resent insert
 * commits, look for an earlier commit of its `_id` in the log entries
 * since its first attempt was sent. Called by `runInsert` (`./query.ts`) only
 * when the insert is marked as a resend and its check read found no live
 * row. Spec: `docs/spec/sync-protocol.md` §"Insert: the first `I` wins".
 */

import {
  BaerlyError,
  CODE_RESOLUTIONS,
  certifiedDeleteFloor,
  currentRequestLedger,
  type CurrentJson,
  decodeJsonBytes,
  GUARDED_COMMIT_REQUESTS,
  INSERT_RESEND_CLOCK_MARGIN_MILLIS,
  INSERT_RESEND_LOOKBACK_MAX_READS,
  type LogEntry,
  logObjectKey,
  logSeqStartOf,
  MAX_PARALLEL_LOG_READS,
  type Storage,
  STORAGE_RETRY_MAX_ATTEMPTS,
  storedJsonParseError,
} from "@baerly/protocol";
import { isOwnCollection } from "./collection-alias.ts";
import { isStorageRefusal } from "./log-tail.ts";

/** What {@link findResendPriorEntry} searches. */
export interface ResendLookback {
  readonly storage: Storage;
  /** The manifest prefix (`<…>/manifests/<collection>`). */
  readonly collectionPrefix: string;
  readonly collection: string;
  readonly docId: string;
  /** The `current.json` the check read folded over. */
  readonly head: CurrentJson;
  /** The check read's tail entries, `[log_seq_start, T0)`, in seq order. */
  readonly tail: readonly LogEntry[];
  /** The `_id`'s UUIDv7 mint time (`uuidv7MintMillis`), on the client's clock. */
  readonly mintedAtMs: number;
  /**
   * Milliseconds between the first attempt's send and this resend's,
   * using the larger of client wall and monotonic elapsed times (the
   * body's `elapsedMs`).
   */
  readonly elapsedMs: number;
  /** This server's `Date.now()` when the resend arrived. */
  readonly arrivedAtMs: number;
}

/**
 * The `commit_ts` below which an entry predates the resend's first
 * attempt: the earlier of the client's mint time and the server-clock
 * time of the first send (`arrivedAtMs - elapsedMs`), less
 * {@link INSERT_RESEND_CLOCK_MARGIN_MILLIS}. A client clock ahead of the
 * servers' raises only the first term, which the second then undercuts,
 * and one behind lowers it; either way the floor can only move earlier.
 */
export const resendCommitFloorMs = (
  args: Pick<ResendLookback, "mintedAtMs" | "elapsedMs" | "arrivedAtMs">,
): number =>
  Math.min(args.mintedAtMs, args.arrivedAtMs - args.elapsedMs) - INSERT_RESEND_CLOCK_MARGIN_MILLIS;

/**
 * The newest log entry for `docId` committed since the resend's first
 * attempt, or `undefined` when the log back to that attempt proves there
 * is none.
 *
 * The search runs newest first and stops at the first entry whose
 * `commit_ts` is earlier than {@link resendCommitFloorMs}, or at seq 0. It
 * reads the check read's tail entries first, at no storage cost; only
 * when they all postdate that floor does it GET the folded entries below
 * `log_seq_start`, one slot at a time and then in chunks of
 * {@link MAX_PARALLEL_LOG_READS}: at most
 * {@link INSERT_RESEND_LOOKBACK_MAX_READS} GETs, and never more than the
 * request ledger has room for at full retries
 * (`STORAGE_RETRY_MAX_ATTEMPTS` per GET) once the commit's own cost
 * ({@link GUARDED_COMMIT_REQUESTS}) is set aside.
 *
 * @throws BaerlyError code="AmbiguousCommit" — the search would have to
 *   go below the certified delete floor (log retention deleted the
 *   range), found a retained slot missing, or ran out of its GET budget
 *   or of the request ledger's room.
 *   Whether the first attempt committed is unknown; nothing was written.
 *   `err._id` is `docId`.
 * @throws BaerlyError code="InvalidResponse" — a folded entry is not JSON.
 */
export const findResendPriorEntry = async (args: ResendLookback): Promise<LogEntry | undefined> => {
  const { storage, collectionPrefix, collection, docId, head, tail } = args;
  const floorMs = resendCommitFloorMs(args);
  const ours = (e: LogEntry): boolean =>
    e.doc_id === docId && isOwnCollection(e.collection, collection);
  const predatesFirstAttempt = (e: LogEntry): boolean => Date.parse(e.commit_ts) < floorMs;

  for (let i = tail.length - 1; i >= 0; i--) {
    const e = tail[i]!;
    if (ours(e)) {
      return e;
    }
    if (predatesFirstAttempt(e)) {
      return undefined;
    }
  }

  const deleteFloor = certifiedDeleteFloor(head);
  const ambiguous = (detail: string): BaerlyError =>
    new BaerlyError(
      "AmbiguousCommit",
      `insert: a resend of _id ${JSON.stringify(docId)} in collection ${JSON.stringify(collection)} found no live row, and ${detail}, so whether its first attempt committed is unknown; nothing was written`,
      { resolution: CODE_RESOLUTIONS.AmbiguousCommit, _id: docId },
    );
  let reads = 0;
  for (let seq = logSeqStartOf(head) - 1; seq >= 0;) {
    if (seq < deleteFloor) {
      throw ambiguous("log retention has deleted the log back to its first attempt");
    }
    // GETs this request can still afford at full retries, leaving the
    // commit's own cost unspent.
    const room = Math.floor(
      ((currentRequestLedger()?.storageRemaining() ?? Infinity) - GUARDED_COMMIT_REQUESTS) /
        STORAGE_RETRY_MAX_ATTEMPTS,
    );
    if (reads >= INSERT_RESEND_LOOKBACK_MAX_READS || room < 1) {
      throw ambiguous(
        "the log back to its first attempt is longer than the entries this request may read",
      );
    }
    // One slot first: a fold rarely absorbed more than a few entries
    // since the mint, so the first GET usually ends the search.
    const size =
      reads === 0
        ? 1
        : Math.min(
            MAX_PARALLEL_LOG_READS,
            INSERT_RESEND_LOOKBACK_MAX_READS - reads,
            seq - deleteFloor + 1,
            room,
          );
    const seqs = Array.from({ length: size }, (_, i) => seq - i);
    let bodies;
    try {
      bodies = await Promise.all(seqs.map((s) => storage.get(logObjectKey(collectionPrefix, s))));
    } catch (error) {
      // The request ledger refused a GET (a retry spent the room): the
      // search could not finish, which is as ambiguous as the budget.
      if (isStorageRefusal(error)) {
        throw ambiguous("this request ran out of storage calls before the log was read");
      }
      throw error;
    }
    reads += size;
    for (let i = 0; i < size; i++) {
      const got = bodies[i];
      if (got === null || got === undefined) {
        throw ambiguous(`its log slot ${seqs[i]!} is missing`);
      }
      let e: LogEntry;
      try {
        e = decodeJsonBytes<LogEntry>(got.body);
      } catch {
        throw storedJsonParseError(
          `insert: malformed log entry at seq ${seqs[i]!}`,
          got.body.byteLength,
        );
      }
      if (ours(e)) {
        return e;
      }
      if (predatesFirstAttempt(e)) {
        return undefined;
      }
    }
    seq -= size;
  }
  return undefined;
};
