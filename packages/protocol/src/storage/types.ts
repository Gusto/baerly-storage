/**
 * Object-storage abstraction. The protocol kernel writes through
 * this and only this. Implementations: in-memory (testing), S3 HTTP
 * and native GCS HTTP (production), R2 binding (production), local-fs
 * (dev).
 *
 * Cancellation: every method accepts an optional AbortSignal.
 * Implementations should respect it where feasible; consumers may
 * ignore it. We thread it through from the start so we don't have
 * to retrofit cancellation later.
 *
 * Encoding: bodies are `Uint8Array` (works in Workers + Node 26+),
 * not `Buffer`. Result types are `readonly` — the kernel doesn't
 * mutate what storage returns.
 *
 * Not-found is signalled by `null` (single discriminator), not by
 * throwing. Other failure modes throw `BaerlyError`.
 */
export interface Storage {
  /**
   * Fetch a single object. Returns `null` on not-found (404
   * semantics). Every read is unconditional and returns the current
   * version. Other failure modes throw `BaerlyError`.
   */
  get(key: string, opts?: StorageGetOptions): Promise<StorageGetResult | null>;

  /**
   * Write a single object. Returns the new ETag and, when the
   * underlying transport surfaces it, the server's response time
   * as `serverDate` (see {@link StoragePutResult.serverDate}); impls
   * may return `undefined` if no server clock is available. Use `ifMatch` for
   * compare-and-swap (write only if the current ETag matches), or
   * `ifNoneMatch: "*"` for create-only (write only if no object
   * exists). A rejected precondition throws
   * `BaerlyError{code:"WriteConflict"}` (HTTP 412 semantics).
   *
   * All-or-nothing: a put, conditional or not, either installs the whole
   * `body` or leaves the key as it was. No reader ever observes a partial
   * body, including after a crash, a cancelled `signal`, or a failure
   * thrown mid-call; a crash before the put completes leaves no new
   * object. S3, GCS and Azure document single-PUT atomicity and the R2
   * binding behaves the same way; `LocalFsStorage` stages, fsyncs and
   * renames. The kernel therefore reads an occupied key whose body does
   * not decode as corrupt (bit rot, a foreign writer, a hand edit), never
   * as a torn write.
   *
   * A create-only put that rejects with `AccessDenied` or `InvalidConfig`
   * must guarantee that no attempt of that call can still land. An
   * implementation that retries internally reports a rejection that
   * follows an attempt of unknown outcome as `NetworkError` instead; the
   * writer resolves `NetworkError` by reading the slot back. A create-only
   * put's `NetworkError` whose `cause.notApplied` is `true` must guarantee
   * that no attempt of that call was applied or can still apply (for example,
   * every attempt was definitively throttled before applying). The writer
   * still reads the slot back to resolve an occupant, but an empty or failed readback
   * preserves the original retriable `NetworkError`. Build it with
   * `new BaerlyError("NetworkError", msg, { cause: { notApplied: true } })`:
   * the detail object goes under `cause`, never as the options object.
   */
  put(key: string, body: Uint8Array, opts?: StoragePutOptions): Promise<StoragePutResult>;

  /**
   * Delete a single object. Idempotent: deleting a missing key is
   * not an error.
   */
  delete(key: string, opts?: { signal?: AbortSignal }): Promise<void>;

  /**
   * Lex-asc enumeration of keys with the given prefix. Pagination is
   * implementation-internal; consumers iterate until exhaustion or
   * `maxKeys`. `startAfter` (exclusive) is a strict-greater cursor.
   */
  list(
    prefix: string,
    opts?: { startAfter?: string; maxKeys?: number; signal?: AbortSignal },
  ): AsyncIterable<StorageListEntry>;
}

export interface StorageGetOptions {
  readonly signal?: AbortSignal;
}

export interface StorageGetResult {
  readonly body: Uint8Array;
  readonly etag: string;
}

export interface StoragePutResult {
  readonly etag: string;
  /**
   * Server-reported write time: the response `Date` header on
   * HTTP-backed impls, `R2Object.uploaded` on the R2 binding, and the
   * local wall clock on in-memory and local-fs impls; `undefined` when
   * no clock signal is available. The kernel does not read it:
   * `LogEntry.commit_ts` comes from the writer's local clock. It is
   * part of the adapter contract for callers that need storage-server
   * time provenance.
   */
  readonly serverDate?: Date;
}

/** Options for {@link Storage.put}. Every put is all-or-nothing, with or without them. */
export interface StoragePutOptions {
  /** CAS guard: write only if ETag matches. */
  readonly ifMatch?: string;
  /** Create-only guard: write only if no object exists. */
  readonly ifNoneMatch?: "*";
  readonly contentType?: string;
  /** Cancel mid-flight; impls should respect when feasible. */
  readonly signal?: AbortSignal;
}

/**
 * A listed object. `key` + `etag` only — deliberately not a mirror of
 * whatever the backend's LIST response happens to carry.
 *
 * There is no `lastModified`. One existed, populated from server-side
 * headers by the S3/GCS/R2 adapters and omitted by the clock-less
 * impls. Its only consumer anchored GC's `due_at` on it, which made
 * the grace period `max(0, grace − object age)` on exactly the
 * adapters that populated it — see `computeDueAt` in `gc.ts`. With
 * that anchor corrected the field had no reader, and a server clock
 * per listed entry is not something the protocol should carry
 * speculatively. Wall-clock needs are served by
 * {@link StoragePutResult.serverDate} (the write-time server clock)
 * or by reading
 * `LogEntry.commit_ts`, which is what `baerly admin usage` does and
 * documents as the cross-backend-uniform choice.
 */
export interface StorageListEntry {
  readonly key: string;
  readonly etag: string;
}
