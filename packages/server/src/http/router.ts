/**
 * HTTP dispatcher. A small Hono `app` that implements the
 * five locked CRUD routes from `contract.ts`. Mounted into both
 * adapters (`@baerly/adapter-cloudflare` and `@baerly/adapter-node`);
 * the router itself is platform-agnostic — it accepts a single
 * `Request`, dispatches against a per-request `Db`, and returns a
 * `Response` whose body follows the `HttpOkEnvelope` /
 * `HttpErrorEnvelope` shapes.
 *
 * The anonymous `GET /v1/healthz` liveness probe is served by the
 * adapters directly (see `worker.ts` / `server.ts`) — keeping it
 * upstream of the router avoids spending a `Db.create` on every
 * load-balancer probe.
 *
 * `GET /v1/since` is appended to the same factory (see `./since.ts`
 * for the long-poll core). No adapter caches responses: every read
 * this router serves, on every host, reaches storage.
 */

import { Hono } from "hono/tiny";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type BaerlyConfig,
  BaerlyError,
  CAPACITY_WARNING_HEADER,
  type DocumentData,
  type BaerlyErrorCode,
  EMPTY_PREDICATE_WIRE,
  isUuidV7,
  type MergePatch,
  type OrderSpec,
  UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS,
  type PredicateWire,
  validateWire,
  WHERE_ORDER_JSON_RESOLUTION,
  WRITE_BODY_SHAPE_RESOLUTION,
} from "@baerly/protocol";
import { CAPACITY_WARNING_FIELD } from "../capacity.ts";
import { isCallerFacing, markCallerFacing } from "../caller-facing-error.ts";
import type { Db } from "../db.ts";
import { collectionReadContext } from "../db-read-seams.ts";
import {
  errorEnvelope,
  type HttpErrorEnvelope,
  type HttpOkEnvelope,
  type HttpReadMissEnvelope,
  type HttpStatus,
  type SinceResponse,
} from "../contract.ts";
import { serializeError } from "../observability/canonical.ts";
import { CATEGORY, getCurrentContext, getLogger } from "../observability/index.ts";
import { requestArrivalMs } from "../observability/context.ts";
import { type ReadResult, runAllWithMeta, runByIdWithMeta, runInsert } from "../query.ts";
import { longPollSince, sinceCursorAt } from "./since.ts";

/**
 * Options for {@link createRouter}.
 *
 * - `db` — single-tenant `Db` instance. The CF/Node adapters build a
 *   fresh `Db` per request (after the Verifier resolves the tenant)
 *   and hand it to a freshly-constructed router. The router itself
 *   is stateless and per-request — `app.fetch(req)` is the only
 *   entry point. The Verifier runs in the adapter (see `worker.ts` /
 *   `server.ts`) before `createRouter` is called; the router itself
 *   has no auth seam, so it serves every request it receives as the
 *   `db`'s tenant. A custom adapter authenticates first, derives the
 *   tenant from the verified identity, and builds the `Db` from it.
 */
export interface CreateRouterOptions {
  readonly db: Db<BaerlyConfig>;
  /** Override the long-poll budget. Forwarded to `longPollSince`. */
  readonly sinceTimeoutMs?: number;
  /** Override the long-poll inner-poll cadence. Forwarded to `longPollSince`. */
  readonly sincePollIntervalMs?: number;
}

/**
 * Build a Hono `app` that serves the CRUD routes:
 *
 *  - `GET    /v1/c/:collection/:id` → read one document.
 *  - `GET    /v1/c/:collection?where=<json>&order=<json>&limit=<n>` → list rows
 *    matching a predicate, optionally ordered and capped.
 *  - `POST   /v1/c/:collection` → insert. Body: `{ doc, mintedId?, resend?, elapsedMs? }`. → `201 { _id }`.
 *  - `PATCH  /v1/c/:collection/:id` → merge-patch. Body: `{ patch }`. → `200 { modified }`.
 *  - `PUT    /v1/c/:collection/:id` → whole-doc replace. Body: `{ doc }`. → `200 { modified }`.
 *  - `DELETE /v1/c/:collection/:id` → delete row by id. → `204`.
 *  - `GET    /v1/count?collection=<name>&where=<json>&limit=<n>` → scalar `{ count: N }`, cut by `limit`.
 *  - `GET    /v1/since?collection=<name>&cursor=<opaque>` → long-poll log.
 *
 * Routes are matched at `/v1/...`: strip any mount prefix from the
 * request URL before `app.fetch(req)`. Bare `createRouter` adds no
 * auth, no `/v1/healthz` or `/v1/spec`, and no canonical log line;
 * writes still run write-tick maintenance, under the default profile
 * rather than the one a stock adapter selects for its host.
 *
 * @example
 * ```ts
 * import { Db, MemoryStorage } from "@gusto/baerly-storage";
 * import { createRouter } from "@gusto/baerly-storage/http";
 *
 * // Tests and local tools only: every request is served as tenant "acme".
 * const db = Db.create({ storage: new MemoryStorage(), app: "tickets", tenant: "acme" });
 * const app = createRouter({ db });
 * const res = await app.fetch(new Request("http://localhost/v1/c/tickets"));
 * ```
 *
 * For a gated, per-request router see `dist/RECIPES.md` →
 * "Recipe — authoring a gated adapter".
 */
export function createRouter(options: CreateRouterOptions): Hono {
  const { db, sinceTimeoutMs, sincePollIntervalMs } = options;
  const app = new Hono();

  // The router intentionally does NOT mount an observability
  // middleware. Production adapters (`@baerly/adapter-cloudflare`,
  // `@baerly/adapter-node`) open their own `ObservabilityContext`
  // BEFORE calling `createRouter().fetch` so verifier and storage work
  // share the request's canonical line. Standalone callers wrap
  // their request via `withHttpObservability` from
  // `@baerly/server`. Either way, one unit-of-work → exactly one
  // canonical line.

  // Every `/v1/*` response, success or error, is `no-store`. An
  // `Authorization` header keeps shared caches off a response by
  // default, but a cookie-authenticated session does not, and one
  // user's data must never be served to another. Set before `next()`
  // so the header rides along on `onError` and not-found responses.
  app.use("/v1/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });

  // Read one — GET /v1/c/:collection/:id
  app.get("/v1/c/:collection/:id", async (c) => {
    const { collection, id } = c.req.param();
    const read = await runByIdWithMeta(collectionReadContext(db, collection), id);
    const row = read.rows[0];
    if (row === undefined) {
      // The miss is a read like any other: it carries the `_meta` a
      // subscription seeds its poll from.
      const { status, envelope } = mapError(new BaerlyError("NotFound", `No such row: ${id}`));
      return c.json(
        { ...envelope, _meta: readMeta(read) } satisfies HttpReadMissEnvelope,
        status as ContentfulStatusCode,
      );
    }
    return c.json(
      {
        data: row,
        _meta: readMeta(read),
      } satisfies HttpOkEnvelope<DocumentData>,
      200,
    );
  });

  // List — GET /v1/c/:collection?where=<urlencoded-json>
  app.get("/v1/c/:collection", async (c) => {
    const { collection } = c.req.param();
    const wire = parseWhereParam(c);
    const order = parseOrder(c.req.query("order"));
    const limit = parseLimit(c.req.query("limit"));
    const read = await runAllWithMeta(collectionReadContext(db, collection), {
      wire,
      order,
      limit,
    });
    return c.json(
      {
        data: read.rows,
        _meta: readMeta(read),
      } satisfies HttpOkEnvelope<ReadonlyArray<DocumentData>>,
      200,
    );
  });

  // Insert — POST /v1/c/:collection  Body: { doc, mintedId?, resend?, elapsedMs? }  → 201 { _id }
  // Drives `runInsert` directly (as the reads drive their runners) so the
  // internal `mintedId` replay flag can reach it; `Collection.insert`
  // carries no such option.
  app.post("/v1/c/:collection", async (c) => {
    // A resend dates its first attempt from here: before the body read.
    const arrivedAtMs = requestArrivalMs();
    const { collection } = c.req.param();
    const body = await readJsonBody(c, MAX_BODY_BYTES);
    const doc = assertJsonBodyField(body, "doc");
    const mintedId = readMintedId(body, doc);
    const resend = readResend(body, mintedId);
    const { _id } = await runInsert(
      collectionReadContext(db, collection),
      doc as Partial<DocumentData> & DocumentData,
      mintedId === undefined
        ? undefined
        : { mintedId, ...(resend !== undefined && { resend: { ...resend, arrivedAtMs } }) },
    );
    stampCapacityWarning(c);
    return c.json({ _id }, 201);
  });

  // Patch — PATCH /v1/c/:collection/:id  Body: { patch }
  app.patch("/v1/c/:collection/:id", async (c) => {
    const { collection, id } = c.req.param();
    const body = await readJsonBody(c, MAX_BODY_BYTES);
    const patch = assertJsonBodyField(body, "patch");
    const { modified } = await db
      .collection(collection)
      .update(id, patch as MergePatch<DocumentData>);
    if (modified === 0) {
      throw new BaerlyError("NotFound", `No such row: ${id}`);
    }
    stampCapacityWarning(c);
    return c.json({ modified }, 200);
  });

  // Replace — PUT /v1/c/:collection/:id  Body: { doc }
  // Whole-document overwrite (NOT merge-patch). Missing row → 404
  // (kernel throws `NotFound` directly via `runReplaceById`); row
  // matches → emits one `op:"U"` log entry with the post-image,
  // dropping fields absent from `doc`.
  app.put("/v1/c/:collection/:id", async (c) => {
    const { collection, id } = c.req.param();
    const body = await readJsonBody(c, MAX_BODY_BYTES);
    const doc = assertJsonBodyField(body, "doc");
    await db.collection(collection).replace(id, doc as DocumentData);
    stampCapacityWarning(c);
    return c.json({ modified: 1 }, 200);
  });

  // Delete — DELETE /v1/c/:collection/:id  → 204
  app.delete("/v1/c/:collection/:id", async (c) => {
    const { collection, id } = c.req.param();
    const { deleted } = await db.collection(collection).delete(id);
    if (deleted === 0) {
      throw new BaerlyError("NotFound", `No such row: ${id}`);
    }
    stampCapacityWarning(c);
    return c.body(null, 204);
  });

  // Count — GET /v1/count?collection=<name>&where=<json>&limit=<n>
  //
  // Returns a scalar row count for the matching predicate. Avoids the
  // client downloading every row just to take `.length` (silent egress
  // burn). The engine counts matches without materialising rows.
  app.get("/v1/count", async (c) => {
    const collection = c.req.query("collection");
    if (collection === undefined || collection.length === 0) {
      throw new BaerlyError("SchemaError", "GET /v1/count requires ?collection=<name>", {
        resolution: "Add ?collection=<name> to the request URL.",
      });
    }
    const wire = parseWhereParam(c);
    const limit = parseLimit(c.req.query("limit"));
    const read = await runAllWithMeta(
      collectionReadContext(db, collection),
      {
        wire,
        order: undefined,
        limit,
      },
      { countOnly: true },
    );
    return c.json(
      {
        data: { count: read.count },
        _meta: readMeta(read),
      } satisfies HttpOkEnvelope<{ count: number }>,
      200,
    );
  });

  // Long-poll — GET /v1/since?collection=<name>&cursor=<opaque>
  app.get("/v1/since", async (c) => {
    // The router does NOT set `c.var.db`; the adapter resolves the
    // Verifier BEFORE `createRouter` is called and the resulting `db`
    // is captured in this closure. The handler reads it from the
    // outer scope, not from `c.var`.
    const collection = c.req.query("collection");
    if (typeof collection !== "string" || collection.length === 0 || collection.includes("/")) {
      throw new BaerlyError(
        "SchemaError",
        "GET /v1/since requires a non-empty `collection` query parameter without `/`",
      );
    }
    const cursor = c.req.query("cursor") ?? "";
    const result = await longPollSince({
      db,
      collection,
      cursor,
      signal: c.req.raw.signal,
      timeoutMs: sinceTimeoutMs,
      pollIntervalMs: sincePollIntervalMs,
    });
    // 200 covers both "new events present" and "timeout idle" —
    // see `./since.ts` module JSDoc for why we don't use 304.
    return c.json(result satisfies SinceResponse, 200);
  });

  app.onError((err, c) => mapToResponse(c, err));

  return app;
}

/**
 * Hard cap on request-body bytes. 1 MiB — matches `S3HttpStorage`'s
 * conformance-suite default. Over-cap → `413 PayloadTooLarge`.
 *
 * The Node adapter (`@baerly/adapter-node`) imports this constant
 * and passes it to `applyBodyCap`, which wraps the request body
 * with a counting `TransformStream` so chunked uploads trip the cap
 * mid-stream and the upstream `IncomingMessage` is drained. The
 * router's `readJsonBody` enforces the same cap on every host
 * (Content-Length pre-check, then a counted streaming read), which is
 * the only cap on Workers.
 *
 * @internal — exported for tests and for the Node adapter's
 *   `applyBodyCap` helper. Promote to
 *   `packages/protocol/src/constants.ts` only on a third cross-
 *   package consumer.
 */
export const MAX_BODY_BYTES = 1 << 20; // 1 MiB; matches `S3HttpStorage`'s conformance-suite default.

/**
 * Assert that `body[field]` is a plain object (not undefined / null /
 * array / primitive). Returns the value typed as
 * `Record<string, unknown>` so the caller's next cast doesn't need
 * another guard. Throws `BaerlyError{code:"SchemaError"}` with the
 * locked wording `"Request body must be { <field>: object }"`.
 *
 * Used by POST `/v1/c/:collection` (`doc`), PATCH `/v1/c/:collection/:id`
 * (`patch`), and PUT `/v1/c/:collection/:id` (`doc`).
 *
 * @internal
 */
const assertJsonBodyField = (body: unknown, field: string): Record<string, unknown> => {
  const value =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)[field]
      : undefined;
  if (value === undefined || typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BaerlyError("SchemaError", `Request body must be { ${field}: object }`, {
      resolution: WRITE_BODY_SHAPE_RESOLUTION,
    });
  }
  return value as Record<string, unknown>;
};

/**
 * Read the optional `mintedId` of a `POST /v1/c/:collection` body. An SDK
 * that minted the doc's `_id` itself sends it in both `doc._id` and
 * `mintedId`; the flag lets a resend of the same insert replay as the
 * original `201 { _id }` (see `runInsert`). A server that predates the
 * field reads only `doc`, so it treats the id as caller-supplied and a
 * resend gets strict `409 AlreadyExists`, never a duplicate row.
 *
 * Validated before any I/O: `mintedId` must be a string with the
 * canonical UUIDv7 shape (`isUuidV7`, which also satisfies the `_id`
 * key-segment rule `assertDocId` applies) and must equal `doc._id`. The
 * UUIDv7 rule keeps a human-chosen id such as `"migration-x"` from
 * opting into replay. Absent → `undefined`.
 *
 * @throws BaerlyError code="SchemaError" — `mintedId` is present and
 *   fails any of those checks.
 *
 * @internal
 */
const readMintedId = (body: unknown, doc: Record<string, unknown>): string | undefined => {
  const raw = (body as Record<string, unknown>)["mintedId"];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string" || !isUuidV7(raw) || doc["_id"] !== raw) {
    throw new BaerlyError(
      "SchemaError",
      "Request body mintedId must be a UUIDv7 string equal to doc._id",
      { resolution: WRITE_BODY_SHAPE_RESOLUTION },
    );
  }
  return raw;
};

/**
 * Read the optional `resend` and `elapsedMs` of a `POST /v1/c/:collection`
 * body. An SDK sets `resend: true` on every attempt after the first of an
 * insert it minted the `_id` for, with `elapsedMs`: the milliseconds since
 * it sent the first attempt, using its larger wall and monotonic elapsed
 * times. The server treats any entry for the `_id` since that attempt as
 * its commit (see
 * `runInsert`). The first attempt omits both. A server that predates the
 * fields ignores them, as it ignores any body key it does not read.
 *
 * Validated before any I/O: the two come together, with a valid
 * `mintedId`; `resend` must be `true` and `elapsedMs` a non-negative safe
 * integer. Both absent → `undefined`.
 *
 * @throws BaerlyError code="SchemaError" — either field breaks those rules.
 *
 * @internal
 */
const readResend = (
  body: unknown,
  mintedId: string | undefined,
): { readonly elapsedMs: number } | undefined => {
  const raw = (body as Record<string, unknown>)["resend"];
  const elapsedMs = (body as Record<string, unknown>)["elapsedMs"];
  if (raw === undefined && elapsedMs === undefined) {
    return undefined;
  }
  if (
    raw !== true ||
    mintedId === undefined ||
    typeof elapsedMs !== "number" ||
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0
  ) {
    throw new BaerlyError(
      "SchemaError",
      "Request body resend must be true and come with a mintedId and a non-negative integer elapsedMs",
      { resolution: WRITE_BODY_SHAPE_RESOLUTION },
    );
  }
  return { elapsedMs };
};

/**
 * Parse the `?where=<urlencoded JSON>` query-string param. Absent or
 * empty → {@link EMPTY_PREDICATE_WIRE} (match-all). Malformed JSON →
 * `BaerlyError{code:"SchemaError"}` with the locked wording
 * `"Invalid JSON in ?where="`. Returns the validated wire form
 * ({@link PredicateWire}).
 *
 * Wire-only validation: any clause with `field === "_id"` rejects
 * with `BaerlyError{code:"InvalidConfig"}` — agents zero-shot
 * writing `?where={"clauses":[{"op":"eq","field":"_id","value":"x"}]}`
 * against the list route get pointed at `GET /v1/c/:collection/:id`
 * instead. Kernel-internal `_id` wire construction
 * (`./collection.ts:byId`, `runByIdWithMeta`, `runInsert`) bypasses this
 * layer by design — those paths never come back through `?where=`
 * parsing.
 *
 * @internal
 */
const parseWhereParam = (c: Context): PredicateWire => {
  const whereParam = c.req.query("where");
  if (whereParam === undefined || whereParam.length === 0) {
    return EMPTY_PREDICATE_WIRE;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(whereParam);
  } catch {
    throw new BaerlyError("SchemaError", "Invalid JSON in ?where=", {
      resolution: WHERE_ORDER_JSON_RESOLUTION,
    });
  }
  try {
    return validateWire(parsed as PredicateWire);
  } catch (error) {
    throw markCallerFacingInvalidConfig(error);
  }
};

/**
 * Parse `?limit=<n>` as a non-negative safe integer. Returns
 * `undefined` when absent. Rejects floats, NaN, negatives, and
 * non-numeric input with `SchemaError`.
 *
 * @internal
 */
function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new BaerlyError(
      "SchemaError",
      `?limit= must be a non-negative integer; got ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

/**
 * Parse the `?order=<json>` query param. Mirrors the `?where=` parser
 * shape: undefined → no order, malformed JSON → `SchemaError`. The
 * engine (`runAllWithMeta` → `orderRows`) validates the shape
 * itself, so this only handles the wire-level JSON decode.
 *
 * @internal
 */
function parseOrder(raw: string | undefined): OrderSpec<DocumentData> | undefined {
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BaerlyError("SchemaError", "Invalid JSON in ?order=", {
      resolution: WHERE_ORDER_JSON_RESOLUTION,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BaerlyError("SchemaError", "?order= must encode a JSON object", {
      resolution: WHERE_ORDER_JSON_RESOLUTION,
    });
  }
  return parsed as OrderSpec<DocumentData>;
}

// Exported as the single source of truth for the error-code → HTTP-status
// mapping: the runtime router (below) and the build-time spec generator
// (`spec/ir.ts`, reached via the `_internal/spec-gen` subpath) both read it,
// so the served `/v1/spec` contract cannot drift from real router behaviour —
// that drift gate is the point. Deliberately NOT re-exported from the
// `@baerly/server/http` barrel, so the published package surface is unchanged.
export const ERROR_TO_STATUS: ReadonlyMap<BaerlyErrorCode, HttpStatus> = new Map<
  BaerlyErrorCode,
  HttpStatus
>([
  ["Unauthorized", 401],
  ["AccessDenied", 403],
  ["NotFound", 404],
  ["WriteConflict", 409],
  ["AlreadyExists", 409],
  ["AmbiguousCommit", 409],
  ["CapacityExceeded", 409],
  ["MaintenancePending", 503],
  ["CursorExpired", 410],
  ["PayloadTooLarge", 413],
  ["UnsupportedMediaType", 415],
  ["SchemaError", 400],
  ["InvalidConfig", 400],
  ["UnsatisfiablePredicate", 400],
  ["NetworkError", 502],
  ["InvalidResponse", 502],
  // Internal → 500
]);

/**
 * Machine-visible policy for whether an error code's thrown message is
 * safe to copy into the HTTP envelope. This is code-level metadata.
 * `InvalidConfig` is the one contextual code: predicate-wire validation
 * errors are caller-facing, but storage/adapter config errors may carry
 * internal layout.
 *
 * Deliberately NOT re-exported from the `@baerly/server/http` barrel.
 */
export type ErrorMessagePolicy = "public" | "scrubbed" | "contextual";

type ErrorCodePolicy =
  | { readonly messagePolicy: "public" }
  | {
      readonly messagePolicy: "scrubbed";
      readonly scrubbedMessage: string;
    }
  | {
      readonly messagePolicy: "contextual";
      readonly scrubbedMessage: string;
      readonly shouldExpose: (err: BaerlyError) => boolean;
    };

const ERROR_CODE_POLICY = {
  AccessDenied: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "access denied",
  },
  AlreadyExists: {
    messagePolicy: "public",
  },
  CapacityExceeded: {
    messagePolicy: "public",
  },
  MaintenancePending: {
    messagePolicy: "public",
  },
  CursorExpired: {
    messagePolicy: "public",
  },
  AmbiguousCommit: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "commit outcome is ambiguous; the mutation may or may not have been applied",
  },
  Internal: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "internal error",
  },
  InvalidConfig: {
    messagePolicy: "contextual",
    scrubbedMessage: "invalid server configuration",
    shouldExpose: (err) => isCallerFacing(err),
  },
  InvalidResponse: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "upstream response error",
  },
  MutationFailed: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "internal error",
  },
  NetworkError: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "upstream network error",
  },
  NotFound: {
    messagePolicy: "public",
  },
  PayloadTooLarge: {
    messagePolicy: "public",
  },
  UnsupportedMediaType: {
    messagePolicy: "public",
  },
  SchemaError: {
    messagePolicy: "public",
  },
  Unauthorized: {
    messagePolicy: "public",
  },
  UnexpectedWriteInQuery: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "internal error",
  },
  UnsatisfiablePredicate: {
    messagePolicy: "public",
  },
  UseQueryAwaitedRecorder: {
    messagePolicy: "scrubbed",
    scrubbedMessage: "internal error",
  },
  WriteConflict: {
    messagePolicy: "scrubbed",
    scrubbedMessage:
      "write conflict: another write changed this data first; this commit did not land",
  },
} as const satisfies Record<BaerlyErrorCode, ErrorCodePolicy>;

export const errorMessagePolicyFor = (code: BaerlyErrorCode): ErrorMessagePolicy =>
  ERROR_CODE_POLICY[code].messagePolicy;

const markCallerFacingInvalidConfig = (err: unknown): unknown => {
  if (err instanceof BaerlyError && err.code === "InvalidConfig") {
    markCallerFacing(err);
  }
  return err;
};

const shouldExposeErrorMessage = (err: BaerlyError): boolean => {
  const policy = ERROR_CODE_POLICY[err.code];
  if (policy.messagePolicy === "public") {
    return true;
  }
  if (policy.messagePolicy === "scrubbed") {
    return false;
  }
  return policy.shouldExpose(err);
};

const scrubbedMessageFor = (code: BaerlyErrorCode): string => {
  const policy = ERROR_CODE_POLICY[code];
  return policy.messagePolicy === "public" ? "internal error" : policy.scrubbedMessage;
};

const logScrubbedError = (err: BaerlyError, status: HttpStatus): void => {
  const ctx = getCurrentContext();
  getLogger(CATEGORY.http).error("scrubbed_error", {
    error: serializeError(err),
    status,
    ...(ctx !== undefined ? { request_id: ctx.request_id } : {}),
  });
};

/**
 * Map an unknown thrown value onto the wire envelope plus an HTTP
 * status code. The mapping is keyed by `BaerlyError.code` so any future
 * code addition forces a re-check here. Unmapped server-side codes fall
 * through to 500 by design — currently only `Internal`.
 *
 * Public via `@gusto/baerly-storage/http` for the embed-by-hand recipe
 * (your own Hono / Express / Fastify app calling `Db` directly).
 * The `HttpErrorEnvelope` shape is locked; do not mutate it.
 */
export function mapError(err: unknown): { status: HttpStatus; envelope: HttpErrorEnvelope } {
  if (err instanceof BaerlyError) {
    const mappedStatus = ERROR_TO_STATUS.get(err.code);
    const status = mappedStatus ?? 500;
    const wireCode: BaerlyErrorCode = mappedStatus === undefined ? "Internal" : err.code;
    // Do not use HTTP status as the "safe to expose" signal: storage
    // and protocol errors mapped to 4xx/502 often carry physical bucket
    // keys, ETags, upstream response bodies, or provider binding text.
    // Preserve caller-facing messages, scrub server/storage diagnostics,
    // and keep the full detail in the server-side log.
    if (wireCode !== err.code || !shouldExposeErrorMessage(err)) {
      logScrubbedError(err, status);
      return {
        status,
        envelope: errorEnvelope(wireCode, scrubbedMessageFor(wireCode), {
          // The row id is caller-owned data, not a storage diagnostic, so
          // it survives the message scrub.
          _id: wireCode === err.code ? err._id : undefined,
        }),
      };
    }
    return {
      status,
      envelope: errorEnvelope(err.code, err.message, {
        issues: err.issues,
        resolution: err.resolution,
        _id: err._id,
        retryAfter: err.retryAfter,
      }),
    };
  }
  // Unknown thrown value: the message may carry internal detail
  // (file paths, bucket names, upstream response bodies). Log on the
  // server side via the observability channel (replaces the legacy
  // bare `console.error`) and return a generic envelope to the
  // client. The mapped-error wire shape itself is locked and does
  // NOT change here.
  getLogger(CATEGORY.http).error("unhandled_error", { error: serializeError(err) });
  return { status: 500, envelope: errorEnvelope("Internal", "internal error") };
}

/**
 * The `_meta` of a read response: the manifest pointer, freshness, and
 * the `/v1/since` cursor for exactly the state the read folded, minted
 * from the `current.json` and tail it already holds (no storage call).
 */
const readMeta = (read: ReadResult<DocumentData>): HttpOkEnvelope<unknown>["_meta"] => ({
  manifest_pointer: read.manifestPointer,
  fresh: read.fresh,
  since_cursor: sinceCursorAt(read.head, read.tail),
});

// Early capacity warning: a write the capacity check admitted
// near the host's refusal point stamped its text on the request's
// canonical-line fields; surface it as a response header on the success
// path. A refusal already carries its own envelope.
function stampCapacityWarning(c: Context): void {
  const warning = getCurrentContext()?.fields.get(CAPACITY_WARNING_FIELD);
  if (typeof warning === "string") {
    c.header(CAPACITY_WARNING_HEADER, warning);
  }
}

// Hono-context shortcut used by every handler's catch block.
function mapToResponse(c: Context, err: unknown): Response {
  const { status, envelope } = mapError(err);
  // `mapError` only returns 4xx/5xx — all of which are
  // `ContentfulStatusCode`. The cast bridges the locked `HttpStatus`
  // union (which also includes 204/304 for the wider contract) to
  // Hono's narrower body-bearing subset.
  const { retryAfter } = envelope.error;
  if (retryAfter !== undefined) {
    c.header("Retry-After", String(Math.ceil(retryAfter)));
  }
  return c.json(envelope, status as ContentfulStatusCode);
}

/**
 * Read and parse the JSON request body. Returns the parsed value
 * (an `unknown` — caller narrows). Throws `BaerlyError`:
 *
 *   - `"UnsupportedMediaType"` (→ 415), before any read, unless the
 *     `Content-Type` is `application/json` or a `+json` type
 *     (parameters such as `charset` allowed). Requiring it keeps every
 *     write route off the CORS-simple request list, so another origin
 *     cannot forge a write under ambient auth (`auth: "none"`, cookie
 *     sessions).
 *   - `"PayloadTooLarge"` (→ 413) when the body exceeds `maxBytes`:
 *     up front from `Content-Length`, else as soon as the running size
 *     of a chunked body passes the cap. The read stops there and the
 *     stream is cancelled, so no host buffers more than `maxBytes`
 *     (workerd has no platform cap). A `BaerlyError` surfaced by an
 *     upstream pump (the Node adapter's `applyBodyCap`) is re-thrown
 *     verbatim.
 *   - `"SchemaError"` (→ 400) for empty bodies, JSON parse failures,
 *     and any other read failure.
 *
 * Hono's `app.onError` sink routes the throw through `mapToResponse`.
 */
async function readJsonBody(c: Context, maxBytes: number): Promise<unknown> {
  const [typeAndSubtype = ""] = (c.req.header("content-type") ?? "").split(";");
  const mediaType = typeAndSubtype.trim().toLowerCase();
  if (mediaType !== "application/json" && !/^[a-z0-9.+-]+\/[a-z0-9.+-]+\+json$/.test(mediaType)) {
    let got = mediaType === "" ? "no Content-Type" : mediaType;
    if (got.length > UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS) {
      got = `${got.slice(0, UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS)}…`;
    }
    throw new BaerlyError(
      "UnsupportedMediaType",
      `${c.req.method} bodies must be sent as application/json; got ${got}`,
    );
  }
  const tooLarge = (): BaerlyError =>
    new BaerlyError("PayloadTooLarge", `Body exceeds ${maxBytes} bytes`);
  const lenHeader = c.req.header("content-length");
  if (lenHeader !== undefined && Number.parseInt(lenHeader, 10) > maxBytes) {
    throw tooLarge();
  }
  let raw = "";
  try {
    const body = c.req.raw.body;
    if (body !== null) {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > maxBytes) {
          reader.cancel().catch(() => {});
          throw tooLarge();
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    }
  } catch (error) {
    if (error instanceof BaerlyError) {
      throw error;
    }
    throw new BaerlyError(
      "SchemaError",
      `Failed to read request body: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw.length === 0) {
    throw new BaerlyError("SchemaError", "Empty request body", {
      resolution: WRITE_BODY_SHAPE_RESOLUTION,
    });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new BaerlyError("SchemaError", "Invalid JSON in request body", {
      resolution: WRITE_BODY_SHAPE_RESOLUTION,
    });
  }
}
