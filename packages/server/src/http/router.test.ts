import {
  BaerlyError,
  CLIENT_RUNTIME_CODES,
  CODE_RESOLUTIONS,
  ERROR_CODES,
  MemoryStorage,
  type BaerlyErrorCode,
  UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS,
  WHERE_ORDER_JSON_RESOLUTION,
  WRITE_BODY_SHAPE_RESOLUTION,
  uuidv7,
} from "@baerly/protocol";
import { reset, type LogRecord, type Sink } from "@logtape/logtape";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Db } from "../db.ts";
import {
  configureObservability,
  createObservabilityContext,
  runWithContext,
  withHttpObservability,
} from "../observability/index.ts";
import { createRouter, MAX_BODY_BYTES, mapError } from "./router.ts";
import { collectingSink } from "../../../../tests/fixtures/collecting-sink.ts";

const buildApp = (): ReturnType<typeof createRouter> => {
  const db = Db.create({
    storage: new MemoryStorage(),
    app: "router-test",
    tenant: "t1",
  });
  return createRouter({ db });
};

describe("mapError", () => {
  let records: LogRecord[];
  let sink: Sink;

  beforeEach(async () => {
    ({ records, sink } = collectingSink());
    await configureObservability({ level: "debug", sink });
  });

  afterEach(async () => {
    await reset();
  });

  test("BaerlyError surfaces with its own code, status, and message", () => {
    const err = new BaerlyError("NotFound", "No such row: doc-42");
    const { status, envelope } = mapError(err);
    expect(status).toBe(404);
    expect(envelope.error).toEqual({
      code: "NotFound",
      message: "No such row: doc-42",
      retriable: false,
      resolution: "No row matches this id; create it first or treat this as a miss.",
    });
  });

  test("upstream storage errors map to 502 with scrubbed messages", () => {
    const err = new BaerlyError(
      "InvalidResponse",
      "GET app/router-test/tenant/t1/manifests/notes/current.json: missing ETag",
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(502);
    expect(envelope.error).toEqual({
      code: "InvalidResponse",
      message: "upstream response error",
      retriable: false,
    });
    expect(envelope.error.message).not.toContain("current.json");
    expect(records).toHaveLength(1);
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.code).toBe("InvalidResponse");
    expect(serialized.message).toContain("current.json");

    const network = mapError(
      new BaerlyError(
        "NetworkError",
        "LIST app/router-test/tenant/t1/manifests/notes: 503 upstream body",
      ),
    );
    expect(network.status).toBe(502);
    expect(network.envelope.error).toEqual({
      code: "NetworkError",
      message: "upstream network error",
      retriable: true,
    });
  });

  test("AccessDenied is scrubbed on the wire but logged in full", () => {
    const err = new BaerlyError(
      "AccessDenied",
      "GET app/router-test/tenant/t1/manifests/notes/current.json: provider denied bucket policy",
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(403);
    expect(envelope.error).toEqual({
      code: "AccessDenied",
      message: "access denied",
      retriable: false,
      resolution: "These credentials are denied for this tenant prefix or bucket policy.",
    });
    expect(envelope.error.message).not.toContain("current.json");
    expect(records).toHaveLength(1);
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.code).toBe("AccessDenied");
    expect(serialized.message).toContain("current.json");
  });

  test("unsatisfiable predicates are caller errors", () => {
    const { status, envelope } = mapError(
      new BaerlyError("UnsatisfiablePredicate", "empty interval"),
    );
    expect(status).toBe(400);
    expect(envelope.error.code).toBe("UnsatisfiablePredicate");
  });

  test("a scrubbed code drops a throw-site resolution for the canonical one", () => {
    const err = new BaerlyError(
      "WriteConflict",
      "Writer: CAS conflict on app/router-test/tenant/t1/manifests/notes/current.json",
      { resolution: "Retry the PUT to app/router-test/tenant/t1/manifests/notes/current.json." },
    );
    expect(mapError(err).envelope.error.resolution).toBe(CODE_RESOLUTIONS.WriteConflict);
  });

  test("every server-side code maps to its HTTP status and code-default retriable", () => {
    const expected: Partial<Record<BaerlyErrorCode, { status: number; retriable: boolean }>> = {
      InvalidConfig: { status: 400, retriable: false },
      NetworkError: { status: 502, retriable: true },
      AccessDenied: { status: 403, retriable: false },
      InvalidResponse: { status: 502, retriable: false },
      Internal: { status: 500, retriable: false },
      SchemaError: { status: 400, retriable: false },
      WriteConflict: { status: 409, retriable: true },
      AlreadyExists: { status: 409, retriable: false },
      AmbiguousCommit: { status: 409, retriable: false },
      CapacityExceeded: { status: 409, retriable: false },
      MaintenancePending: { status: 503, retriable: true },
      CursorExpired: { status: 410, retriable: false },
      Unauthorized: { status: 401, retriable: false },
      NotFound: { status: 404, retriable: false },
      PayloadTooLarge: { status: 413, retriable: false },
      UnsupportedMediaType: { status: 415, retriable: false },
      UnsatisfiablePredicate: { status: 400, retriable: false },
    };
    const actual = Object.fromEntries(
      ERROR_CODES.filter((code) => !CLIENT_RUNTIME_CODES.has(code)).map((code) => {
        const { status, envelope } = mapError(new BaerlyError(code, "x"));
        return [code, { status, retriable: envelope.error.retriable }];
      }),
    );
    expect(actual).toEqual(expected);
  });

  test("MaintenancePending maps to 503 and carries retryAfter on the envelope", () => {
    const err = new BaerlyError("MaintenancePending", "maintenance is catching up on notes", {
      retryAfter: 4,
    });
    const { status, envelope } = mapError(err);
    expect(status).toBe(503);
    expect(envelope.error).toEqual({
      code: "MaintenancePending",
      message: "maintenance is catching up on notes",
      retriable: true,
      resolution: CODE_RESOLUTIONS.MaintenancePending,
      retryAfter: 4,
    });
  });

  test("retryAfter is dropped for other codes", () => {
    const { envelope } = mapError(new BaerlyError("NotFound", "x", { retryAfter: 4 }));
    expect(envelope.error.retryAfter).toBeUndefined();
  });

  test("the router emits 503 and a Retry-After header for MaintenancePending", async () => {
    const app = buildApp();
    app.get("/v1/throw-pending", () => {
      throw new BaerlyError("MaintenancePending", "maintenance is catching up", {
        retryAfter: 2.2,
      });
    });
    const res = await app.fetch(new Request("http://localhost/v1/throw-pending"));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("3");
    const body = (await res.json()) as { error: { code: string; retryAfter: number } };
    expect(body.error.code).toBe("MaintenancePending");
    expect(body.error.retryAfter).toBe(2.2);
  });

  test("WriteConflict is scrubbed and carries the canonical resolution", () => {
    const err = new BaerlyError(
      "WriteConflict",
      "PUT app/router-test/tenant/t1/manifests/notes/current.json: precondition failed",
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(409);
    expect(envelope.error).toEqual({
      code: "WriteConflict",
      message: "write conflict: another write changed this data first; this commit did not land",
      retriable: true,
      resolution: CODE_RESOLUTIONS.WriteConflict,
    });
    expect(records).toHaveLength(1);
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.message).toContain("current.json");
  });

  test("AlreadyExists keeps its caller-facing message", () => {
    const err = new BaerlyError(
      "AlreadyExists",
      'insert: _id "t-1" already exists in collection "tickets"',
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(409);
    expect(envelope.error).toEqual({
      code: "AlreadyExists",
      message: 'insert: _id "t-1" already exists in collection "tickets"',
      retriable: false,
      resolution: CODE_RESOLUTIONS.AlreadyExists,
    });
    expect(records).toHaveLength(0);
  });

  test("AmbiguousCommit scrubs its message but keeps the row _id", () => {
    const err = new BaerlyError(
      "AmbiguousCommit",
      "Writer: the committing create at seq 4 on app/router-test/tenant/t1/manifests/notes/current.json was rejected",
      { _id: "row-7" },
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(409);
    expect(envelope.error).toMatchObject({
      code: "AmbiguousCommit",
      message: "commit outcome is ambiguous; the mutation may or may not have been applied",
      retriable: false,
      _id: "row-7",
    });
  });

  test("InvalidConfig scrubs storage config detail by default", () => {
    const storageError = new BaerlyError(
      "InvalidConfig",
      "LocalFsStorage: resolved path escapes root: app/router-test/tenant/t1/manifests/notes/current.json",
    );
    expect(mapError(storageError).envelope.error).toEqual({
      code: "InvalidConfig",
      message: "invalid server configuration",
      retriable: false,
    });
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.message).toContain("current.json");
  });

  test("Internal BaerlyError is scrubbed on the wire but logged in full", () => {
    // Server-thrown protocol-invariant violations embed bucket-key /
    // log-prefix layout in their message; that detail must never reach
    // the client, only the server-side log.
    const err = new BaerlyError(
      "Internal",
      "compact: snapshot pointer router-test/notes/t1/manifests/notes/snapshot/L0/0000-sha256.json resolves to no body; protocol violation",
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(500);
    // Wire envelope carries no internal layout detail.
    expect(envelope.error).toEqual({
      code: "Internal",
      message: "internal error",
      retriable: false,
    });
    // The full message reaches the structured server-side channel.
    expect(records).toHaveLength(1);
    expect(records[0]!.level).toBe("error");
    expect(records[0]!.category).toEqual(["baerly", "http"]);
    expect(records[0]!.message.join("")).toBe("scrubbed_error");
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.code).toBe("Internal");
    expect(serialized.message).toContain("snapshot/L0/0000-sha256.json");
  });

  test("client-runtime-only BaerlyError codes collapse to Internal on HTTP", () => {
    const err = new BaerlyError(
      "UseQueryAwaitedRecorder",
      "useQuery recorder error should never reach the server",
    );
    const { status, envelope } = mapError(err);
    expect(status).toBe(500);
    expect(envelope.error).toEqual({
      code: "Internal",
      message: "internal error",
      retriable: false,
    });
    expect(records).toHaveLength(1);
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.code).toBe("UseQueryAwaitedRecorder");
  });

  test("unknown thrown value is sanitized and emitted via the observability channel", () => {
    const err = new TypeError("bucket=secret-prod path=/internal/keys.json");
    const { status, envelope } = mapError(err);
    expect(status).toBe(500);
    // No internal detail in the wire envelope.
    expect(envelope.error).toEqual({
      code: "Internal",
      message: "internal error",
      retriable: false,
    });
    // The original error reaches the structured server-side channel
    // at error level on the http category.
    expect(records).toHaveLength(1);
    expect(records[0]!.level).toBe("error");
    expect(records[0]!.category).toEqual(["baerly", "http"]);
    expect(records[0]!.message.join("")).toBe("unhandled_error");
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.code).toBe("Internal");
    expect(serialized.message).toBe("bucket=secret-prod path=/internal/keys.json");
  });

  test("non-Error thrown value is sanitized identically", () => {
    const { status, envelope } = mapError("naked string with /etc/secret");
    expect(status).toBe(500);
    expect(envelope.error).toEqual({
      code: "Internal",
      message: "internal error",
      retriable: false,
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.level).toBe("error");
    const serialized = records[0]!.properties["error"] as { code: string; message: string };
    expect(serialized.message).toContain("/etc/secret");
  });
});

describe("observability middleware", () => {
  let records: LogRecord[];
  let sink: Sink;

  beforeEach(async () => {
    ({ records, sink } = collectingSink());
    await configureObservability({ level: "debug", sink });
  });

  afterEach(async () => {
    await reset();
  });

  // Filter to the canonical-line records (drops any incidental
  // emissions like the `unhandled_error` event in mapError).
  const canonical = (): LogRecord[] => records.filter((r) => r.message.join("") === "canonical");

  test("successful request emits one canonical INFO line", async () => {
    const app = buildApp();
    const req = new Request("http://localhost/v1/c/things?where=%7B%22clauses%22%3A%5B%5D%7D");
    const res = await withHttpObservability(req, (r) => app.fetch(r));
    expect(res.status).toBe(200);
    const lines = canonical();
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.level).toBe("info");
    expect(line.category).toEqual(["baerly", "http"]);
    const p = line.properties;
    expect(typeof p["request_id"]).toBe("string");
    expect(p["method"]).toBe("GET");
    expect(p["path"]).toBe("/v1/c/things");
    expect(p["status"]).toBe(200);
    expect(p["outcome"]).toBe("read");
    expect(typeof p["duration_ms"]).toBe("number");
    expect(p["duration_ms"] as number).toBeGreaterThanOrEqual(0);
  });

  test("failed request emits one canonical WARN line (WriteConflict → 409)", async () => {
    // Register a route AFTER `createRouter` that throws WriteConflict
    // synthetically. Hono's compose catches the throw and routes it
    // through `onError`; the helper reconstructs the BaerlyError from
    // the wire envelope onto the canonical line's `error` property.
    // A 409 is client-attributable and routine — so the line is `warn`,
    // not `error`: status is authoritative and an attached error does not
    // escalate a 4xx.
    const db = Db.create({
      storage: new MemoryStorage(),
      app: "router-test",
      tenant: "t1",
    });
    const conflictApp = createRouter({ db });
    conflictApp.get("/v1/throw-conflict", () => {
      throw new BaerlyError("WriteConflict", "CAS lost");
    });
    conflictApp.onError((err) => {
      const { status, envelope } = mapError(err);
      return Response.json(envelope, { status });
    });

    const req = new Request("http://localhost/v1/throw-conflict");
    const res = await withHttpObservability(req, (r) => conflictApp.fetch(r));
    expect(res.status).toBe(409);
    const lines = canonical();
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.level).toBe("warning");
    const p = line.properties;
    expect(p["status"]).toBe(409);
    expect(p["outcome"]).toBe("conflict");
    const err = p["error"] as { code: string; message: string };
    expect(err.code).toBe("WriteConflict");
    expect(err.message).toBe(
      "write conflict: another write changed this data first; this commit did not land",
    );
  });

  test("x-request-id header is honoured", async () => {
    const app = buildApp();
    const req = new Request("http://localhost/v1/c/things?where=%7B%22clauses%22%3A%5B%5D%7D", {
      headers: { "x-request-id": "known-id" },
    });
    await withHttpObservability(req, (r) => app.fetch(r));
    const lines = canonical();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.properties["request_id"]).toBe("known-id");
  });

  test("an x-request-id outside the id charset is replaced", async () => {
    const app = buildApp();
    const req = new Request("http://localhost/v1/c/things?where=%7B%22clauses%22%3A%5B%5D%7D", {
      headers: { "x-request-id": "forged id=1" },
    });
    await withHttpObservability(req, (r) => app.fetch(r));
    const lines = canonical();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.properties["request_id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("error path emits one canonical error line", async () => {
    const db = Db.create({
      storage: new MemoryStorage(),
      app: "router-test",
      tenant: "t1",
    });
    const app = createRouter({ db });
    app.get("/v1/throw-internal", () => {
      throw new BaerlyError("Internal", "boom");
    });
    app.onError((err) => {
      const { status, envelope } = mapError(err);
      return Response.json(envelope, { status });
    });
    const req = new Request("http://localhost/v1/throw-internal");
    const res = await withHttpObservability(req, (r) => app.fetch(r));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error).toMatchObject({ code: "Internal", message: "internal error" });
    const lines = canonical();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("error");
  });

  test("router scrubs storage key detail from malformed current.json errors", async () => {
    const storage = new MemoryStorage();
    await storage.put(
      "app/router-test/tenant/t1/manifests/notes/current.json",
      new TextEncoder().encode("{not json"),
    );
    const db = Db.create({
      storage,
      app: "router-test",
      tenant: "t1",
    });
    const app = createRouter({ db });
    const req = new Request("http://localhost/v1/c/notes");
    const res = await withHttpObservability(req, (r) => app.fetch(r));
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error).toEqual({
      code: "InvalidResponse",
      message: "upstream response error",
      retriable: false,
    });
    expect(JSON.stringify(body)).not.toContain("current.json");
    expect(JSON.stringify(body)).not.toContain("router-test");
  });
});

describe("router is silent without a wrapping observability scope", () => {
  // The router no longer mounts its own observability middleware
  // (Mode A/B logic was extracted into `withHttpObservability`).
  // Production adapters open their own scope BEFORE calling
  // `app.fetch`; standalone callers use the helper. A bare
  // `app.fetch(req)` call must NOT emit a canonical line by itself —
  // otherwise adapters that already manage their scope would
  // double-emit.

  let records: LogRecord[];
  let sink: Sink;

  beforeEach(async () => {
    ({ records, sink } = collectingSink());
    await configureObservability({ level: "debug", sink });
  });

  afterEach(async () => {
    await reset();
  });

  const canonical = (): LogRecord[] => records.filter((r) => r.message.join("") === "canonical");

  const makeApp = (): ReturnType<typeof createRouter> => {
    const db = Db.create({
      storage: new MemoryStorage(),
      app: "router-test",
      tenant: "t1",
    });
    return createRouter({ db });
  };

  test("bare app.fetch under an outer scope emits no router-owned canonical line", async () => {
    const app = makeApp();
    const outerCtx = createObservabilityContext({
      request_id: "outer-id",
    });

    let resStatus: number | undefined;
    await runWithContext(outerCtx, async () => {
      const res = await app.request(
        "http://localhost/v1/c/things?where=%7B%22clauses%22%3A%5B%5D%7D",
      );
      resStatus = res.status;
    });

    expect(resStatus).toBe(200);
    expect(canonical()).toHaveLength(0);
  });

  test("bare app.fetch with no outer scope still emits no router-owned canonical line", async () => {
    const app = makeApp();
    const res = await app.request(
      "http://localhost/v1/c/things?where=%7B%22clauses%22%3A%5B%5D%7D",
    );
    expect(res.status).toBe(200);
    expect(canonical()).toHaveLength(0);
  });
});

describe("request-path 400s carry a resolution hint", () => {
  test("flat-body 400 teaches the wrap-it resolution", async () => {
    const app = buildApp();
    const res = await app.request("/v1/c/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "hi" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      readonly error: { readonly code: string; readonly resolution?: string };
    };
    expect(body.error.code).toBe("SchemaError");
    expect(body.error.resolution).toBe(WRITE_BODY_SHAPE_RESOLUTION);
  });

  test("invalid ?where= JSON teaches the URL-encoded-JSON resolution", async () => {
    const app = buildApp();
    const res = await app.request("/v1/c/notes?where=not-json");
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      readonly error: { readonly code: string; readonly resolution?: string };
    };
    expect(body.error.resolution).toBe(WHERE_ORDER_JSON_RESOLUTION);
  });

  test("predicate InvalidConfig from ?where= keeps caller-facing guidance", async () => {
    const app = buildApp();
    const where = encodeURIComponent(
      JSON.stringify({ clauses: [{ op: "eq", field: "_id", value: "x" }] }),
    );
    const res = await app.request(`/v1/c/notes?where=${where}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      readonly error: { readonly code: string; readonly message: string };
    };
    expect(body.error.code).toBe("InvalidConfig");
    expect(body.error.message).toContain('Predicates may not key on "_id"');
  });
});

describe("POST mintedId: SDK-minted insert replay", () => {
  const post = async (app: ReturnType<typeof createRouter>, body: unknown): Promise<Response> =>
    await app.request("/v1/c/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const expectBodyShape400 = async (res: Response): Promise<void> => {
    expect(res.status).toBe(400);
    const env = (await res.json()) as {
      readonly error: { readonly code: string; readonly resolution?: string };
    };
    expect(env.error.code).toBe("SchemaError");
    expect(env.error.resolution).toBe(WRITE_BODY_SHAPE_RESOLUTION);
  };

  test("a flagged identical resend returns 201 with the original _id", async () => {
    const app = buildApp();
    const id = uuidv7();
    const first = await post(app, { doc: { _id: id, title: "t" }, mintedId: id });
    expect(first.status).toBe(201);
    const again = await post(app, { doc: { title: "t", _id: id }, mintedId: id });
    expect(again.status).toBe(201);
    await expect(again.json()).resolves.toEqual({ _id: id });
  });

  test("an unflagged identical resend stays 409", async () => {
    const app = buildApp();
    const id = uuidv7();
    const flagged = await post(app, { doc: { _id: id, title: "t" }, mintedId: id });
    expect(flagged.status).toBe(201);
    const unflagged = await post(app, { doc: { _id: id, title: "t" } });
    expect(unflagged.status).toBe(409);
  });

  test("mintedId different from doc._id is 400", async () => {
    await expectBodyShape400(
      await post(buildApp(), { doc: { _id: uuidv7(), title: "t" }, mintedId: uuidv7() }),
    );
  });

  test("mintedId without a doc._id is 400", async () => {
    await expectBodyShape400(await post(buildApp(), { doc: { title: "t" }, mintedId: uuidv7() }));
  });

  test("a human-chosen mintedId is 400", async () => {
    await expectBodyShape400(
      await post(buildApp(), { doc: { _id: "migration-x", done: true }, mintedId: "migration-x" }),
    );
  });

  test.each([42, null, true, { id: "x" }])("a non-string mintedId (%j) is 400", async (bad) => {
    await expectBodyShape400(await post(buildApp(), { doc: { _id: "x", t: 1 }, mintedId: bad }));
  });

  test("a resend after a peer delete is 201 and writes nothing", async () => {
    const app = buildApp();
    const id = uuidv7();
    const doc = { _id: id, title: "t" };
    await expect(post(app, { doc, mintedId: id })).resolves.toHaveProperty("status", 201);
    await expect(app.request(`/v1/c/notes/${id}`, { method: "DELETE" })).resolves.toHaveProperty(
      "status",
      204,
    );
    const again = await post(app, { doc, mintedId: id, resend: true, elapsedMs: 10 });
    expect(again.status).toBe(201);
    await expect(again.json()).resolves.toEqual({ _id: id });
    await expect(app.request(`/v1/c/notes/${id}`)).resolves.toHaveProperty("status", 404);
  });

  test("a resend after a peer update to a different body is 201 and keeps the update", async () => {
    const app = buildApp();
    const id = uuidv7();
    const doc = { _id: id, title: "t" };
    await expect(post(app, { doc, mintedId: id })).resolves.toHaveProperty("status", 201);
    const patched = await app.request(`/v1/c/notes/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch: { title: "edited" } }),
    });
    expect(patched.status).toBe(200);
    await expect(
      post(app, { doc, mintedId: id, resend: true, elapsedMs: 10 }),
    ).resolves.toHaveProperty("status", 201);
    const read = await app.request(`/v1/c/notes/${id}`);
    await expect(read.json()).resolves.toMatchObject({ data: { _id: id, title: "edited" } });
  });

  test("resend without a mintedId is 400", async () => {
    await expectBodyShape400(
      await post(buildApp(), { doc: { _id: uuidv7() }, resend: true, elapsedMs: 0 }),
    );
  });

  test.each([false, "true", 1, null])("a resend that is not true (%j) is 400", async (bad) => {
    const id = uuidv7();
    await expectBodyShape400(
      await post(buildApp(), { doc: { _id: id }, mintedId: id, resend: bad, elapsedMs: 0 }),
    );
  });

  test("resend without elapsedMs is 400", async () => {
    const id = uuidv7();
    await expectBodyShape400(
      await post(buildApp(), { doc: { _id: id }, mintedId: id, resend: true }),
    );
  });

  test("elapsedMs without resend is 400", async () => {
    const id = uuidv7();
    await expectBodyShape400(
      await post(buildApp(), { doc: { _id: id }, mintedId: id, elapsedMs: 5 }),
    );
  });

  test.each([-1, 1.5, "10", null, Number.MAX_SAFE_INTEGER + 2])(
    "an elapsedMs that is not a non-negative integer (%j) is 400",
    async (bad) => {
      const id = uuidv7();
      await expectBodyShape400(
        await post(buildApp(), { doc: { _id: id }, mintedId: id, resend: true, elapsedMs: bad }),
      );
    },
  );

  test("a UUIDv4 mintedId is 400", async () => {
    const v4 = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
    await expectBodyShape400(await post(buildApp(), { doc: { _id: v4 }, mintedId: v4 }));
  });
});

describe("collection-segment validation closes the traversal bypass", () => {
  type ErrorEnvelope = { error: { code: string; message: string } };

  // `GET /v1/since?collection=..` — the handler's inline reject only
  // catches empty / `/`; `..` slips past it into `longPollSince` →
  // `getCurrentJson` / `getLogEntry`. Without the db-layer guard
  // this reaches storage with an unvalidated traversal segment. The
  // synchronous `assertPathSegment` throw fires before any poll, so no
  // timeout wiring is needed.
  test("GET /v1/since?collection=.. is rejected InvalidConfig (no storage reach)", async () => {
    const app = buildApp();
    const res = await app.request("http://localhost/v1/since?collection=..");
    expect(res.status).toBe(400);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope.error.code).toBe("InvalidConfig");
  });

  // `GET /v1/since?collection=<control char>` — same path; the inline
  // reject doesn't screen control bytes either.
  test("GET /v1/since?collection=<NUL> is rejected InvalidConfig", async () => {
    const app = buildApp();
    const res = await app.request("http://localhost/v1/since?collection=a%00b");
    expect(res.status).toBe(400);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope.error.code).toBe("InvalidConfig");
  });

  // `GET /v1/c/:collection` param. A literal `..` segment is collapsed
  // by the URL layer before routing, so we send the percent-encoded
  // form. EMPIRICAL (pinned, not assumed): under Hono a *bare*
  // `%2e%2e` is normalized to `..` and the path-traversal collapse
  // makes the `:collection` route fail to match entirely → 404, the
  // handler never runs. So a bare `%2e%2e` can't reach storage.
  test("GET /v1/c/%2e%2e never matches the :collection route (Hono collapses it → 404)", async () => {
    const app = buildApp();
    const res = await app.request("http://localhost/v1/c/%2e%2e");
    expect(res.status).toBe(404);
  });

  // The variants that DO survive Hono's normalization and reach the
  // handler decode to a `..`-bearing / control-bearing segment. These
  // are the real regression pins: confirm the HTTP layer doesn't mangle
  // the segment into something that bypasses `assertKeySegment`. Each
  // is rejected InvalidConfig by the strengthened `assertKeySegment` guard inside
  // `collectionReadContext`, and the route surfaces that rejection.
  // (Kept as a regression pin.)
  test.each([
    ["http://localhost/v1/c/%2e%2e%2fx?where=%7B%22clauses%22%3A%5B%5D%7D", ".. → ../x"],
    ["http://localhost/v1/c/a%00b?where=%7B%22clauses%22%3A%5B%5D%7D", "NUL byte"],
  ])("GET %s reaches the handler and is rejected InvalidConfig (%s)", async (url) => {
    const app = buildApp();
    const res = await app.request(url);
    expect(res.status).toBe(400);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope.error.code).toBe("InvalidConfig");
  });

  // `cafe%CC%81` decodes to NFD "cafe\u0301", canonically equivalent
  // to NFC "caf\u00e9" (`caf%C3%A9`). R2 would store both under one
  // prefix, so the route refuses the non-NFC spelling for reads and
  // writes alike.
  test.each([
    ["GET", "http://localhost/v1/c/cafe%CC%81?where=%7B%22clauses%22%3A%5B%5D%7D"],
    ["POST", "http://localhost/v1/c/cafe%CC%81"],
  ])("%s on a non-NFC collection name is rejected InvalidConfig", async (method, url) => {
    const app = buildApp();
    const res = await app.request(url, {
      method,
      ...(method === "POST" && {
        body: JSON.stringify({ doc: { title: "x" } }),
        headers: { "content-type": "application/json" },
      }),
    });
    expect(res.status).toBe(400);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope.error.code).toBe("InvalidConfig");
  });

  test("the NFC spelling of the same collection name is accepted", async () => {
    const app = buildApp();
    const res = await app.request(
      "http://localhost/v1/c/caf%C3%A9?where=%7B%22clauses%22%3A%5B%5D%7D",
    );
    expect(res.status).toBe(200);
  });
});

describe("request body cap", () => {
  type ErrorEnvelope = { error: { code: string } };
  // A chunked body with no Content-Length that passes the cap and then
  // stalls. Reading it to the end would never finish, so a 413 proves
  // the router stops reading as soon as the running size passes the cap.
  const stalledOversizedBody = (): ReadableStream<Uint8Array> => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_BODY_BYTES) {
          return new Promise<void>(() => {});
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        return undefined;
      },
    });
  };

  test.each([
    ["POST", "/v1/c/notes"],
    ["PATCH", `/v1/c/notes/${uuidv7()}`],
    ["PUT", `/v1/c/notes/${uuidv7()}`],
  ])("%s with a chunked body past the cap returns 413 mid-stream", async (method, path) => {
    const app = buildApp();
    const res = await app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: stalledOversizedBody(),
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    );
    expect(res.status).toBe(413);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope.error.code).toBe("PayloadTooLarge");
  });

  // Whitespace is invalid JSON, so a body that gets past the cap
  // answers 400 SchemaError from the parser.
  const chunkedWhitespace = (bytes: number): ReadableStream<Uint8Array> => {
    const chunkSize = 64 * 1024;
    let left = bytes;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left === 0) {
          controller.close();
          return;
        }
        const n = Math.min(chunkSize, left);
        left -= n;
        controller.enqueue(new Uint8Array(n).fill(0x20));
      },
    });
  };

  test.each([
    [MAX_BODY_BYTES, 400, "SchemaError"],
    [MAX_BODY_BYTES + 1, 413, "PayloadTooLarge"],
  ])("a chunked body of %i bytes returns %i %s", async (bytes, status, code) => {
    const app = buildApp();
    const res = await app.fetch(
      new Request("http://localhost/v1/c/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: chunkedWhitespace(bytes),
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    );
    expect(res.status).toBe(status);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope.error.code).toBe(code);
  });

  test("a chunked body under the cap is read and committed", async () => {
    const app = buildApp();
    const bytes = new TextEncoder().encode(JSON.stringify({ doc: { title: "streamed" } }));
    const res = await app.fetch(
      new Request("http://localhost/v1/c/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 5));
            controller.enqueue(bytes.subarray(5));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    );
    expect(res.status).toBe(201);
  });
});

describe("request Content-Type", () => {
  test("the 415 message echoes at most UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS of the type", async () => {
    const app = buildApp();
    const long = `text/${"x".repeat(UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS * 10)}`;
    const res = await app.request("/v1/c/notes", {
      method: "POST",
      headers: { "content-type": long },
      body: JSON.stringify({ doc: { title: "x" } }),
    });
    expect(res.status).toBe(415);
    const body = (await res.json()) as { readonly error: { readonly message: string } };
    expect(body.error.message).toContain(`${long.slice(0, UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS)}…`);
    expect(body.error.message).not.toContain(long.slice(0, UNSUPPORTED_MEDIA_TYPE_ECHO_CHARS + 1));
  });

  test("a short refused type is echoed whole", async () => {
    const app = buildApp();
    const res = await app.request("/v1/c/notes", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ doc: { title: "x" } }),
    });
    expect(res.status).toBe(415);
    const body = (await res.json()) as { readonly error: { readonly message: string } };
    expect(body.error.message).toBe("POST bodies must be sent as application/json; got text/plain");
  });
});

describe("Cache-Control on /v1/*", () => {
  test("a success response is no-store", async () => {
    const app = buildApp();
    const res = await app.request("/v1/c/notes");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a mapped error response is no-store", async () => {
    const app = buildApp();
    const res = await app.request("/v1/c/notes/missing-id");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("an unmatched /v1 path is no-store", async () => {
    const app = buildApp();
    const res = await app.request("/v1/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a /v1/since response is no-store", async () => {
    const db = Db.create({ storage: new MemoryStorage(), app: "router-test", tenant: "t1" });
    const app = createRouter({ db, sinceTimeoutMs: 50, sincePollIntervalMs: 10 });
    const res = await app.request("/v1/since?collection=notes&cursor=");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a /v1/since error response is no-store", async () => {
    const app = buildApp();
    const res = await app.request("/v1/since?collection=..");
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
