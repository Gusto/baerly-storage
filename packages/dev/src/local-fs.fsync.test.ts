/**
 * `LocalFsStorage` durability order: a put fsyncs its staged temp before
 * publishing it (link for create-only, rename otherwise) and fsyncs the
 * destination directory after, so an acknowledged put survives power loss
 * with its full body. `node:fs/promises` is wrapped to record the order;
 * this lives in its own file because `vi.mock` hoists to module scope.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type * as FsPromises from "node:fs/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LocalFsStorage } from "./local-fs.ts";

const shim = vi.hoisted(() => ({
  events: [] as string[],
  /** When set, opening a directory for fsync fails with this errno code. */
  dirOpenError: undefined as string | undefined,
  beforeSync: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const name = (p: unknown): string =>
    typeof p === "string" && basename(p).startsWith(".baerly-tmp-") ? "<temp>" : String(p);
  const wrapped = {
    ...real,
    open: (async (path: string, ...rest: never[]) => {
      if (shim.dirOpenError !== undefined && rest[0] === "r") {
        throw Object.assign(new Error(`${shim.dirOpenError}: directory fsync`), {
          code: shim.dirOpenError,
        });
      }
      const handle = await (real.open as (...a: unknown[]) => Promise<FsPromises.FileHandle>)(
        path,
        ...rest,
      );
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await shim.beforeSync?.(path);
        await sync();
        shim.events.push(`sync ${name(path)}`);
      };
      return handle;
    }) as typeof real.open,
    link: (async (from: string, to: string) => {
      await real.link(from, to);
      shim.events.push(`link ${name(from)} -> ${to}`);
    }) as typeof real.link,
    rename: (async (from: string, to: string) => {
      await real.rename(from, to);
      shim.events.push(`rename ${name(from)} -> ${to}`);
    }) as typeof real.rename,
  };
  return { ...wrapped, default: wrapped };
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "baerly-localfs-fsync-"));
});
afterEach(() => {
  shim.dirOpenError = undefined;
  shim.beforeSync = undefined;
  rmSync(root, { recursive: true, force: true });
});

const body = new TextEncoder().encode('{"ok":true}');

/** Events of `put`, after a warm-up put has stamped the format marker and created `a/b/log/`. */
const putEvents = async (put: (storage: LocalFsStorage) => Promise<unknown>): Promise<string[]> => {
  const storage = new LocalFsStorage({ root });
  await storage.put("a/b/log/warm.json", body);
  shim.events.length = 0;
  await put(storage);
  return [...shim.events];
};

test.each([
  ["create-only", { ifNoneMatch: "*" } as const, "link"],
  ["unconditional", undefined, "rename"],
] as const)(
  "a %s put fsyncs the temp, publishes, then fsyncs the directory",
  async (_label, opts, publish) => {
    const events = await putEvents((storage) => storage.put("a/b/log/0.json", body, opts));
    expect(events).toHaveLength(3);
    const [syncTemp, published, syncDir] = events as [string, string, string];
    expect(syncTemp).toBe("sync <temp>");
    expect(published.startsWith(`${publish} <temp> -> `)).toBe(true);
    const destination = published.slice(published.indexOf(" -> ") + 4);
    expect(syncDir).toBe(`sync ${dirname(destination)}`);
  },
);

test("an ifMatch put follows the same order", async () => {
  const events = await putEvents(async (storage) => {
    const first = await storage.put("a/cas.json", body);
    shim.events.length = 0;
    await storage.put("a/cas.json", body, { ifMatch: first.etag });
  });
  expect(events.slice(-3).map((e) => e.split(" ")[0])).toEqual(["sync", "rename", "sync"]);
});

test("a create-only put that loses to an existing key publishes nothing", async () => {
  const events = await putEvents(async (storage) => {
    await storage.put("a/x.json", body, { ifNoneMatch: "*" });
    shim.events.length = 0;
    await expect(storage.put("a/x.json", body, { ifNoneMatch: "*" })).rejects.toMatchObject({
      code: "WriteConflict",
    });
  });
  expect(events.at(-1)).toBe("sync <temp>");
  expect(events.every((event) => event.startsWith("sync "))).toBe(true);
});

test("a put fsyncs each ancestor before publishing into new directories", async () => {
  const events = await putEvents((storage) => storage.put("x/y/z.json", body));
  // `x` into the root, `y` into `x`, then the put itself.
  expect(events.slice(-5).map((e) => (e.startsWith("sync <temp>") ? e : e.split(" ")[0]))).toEqual([
    "sync",
    "sync",
    "sync <temp>",
    "rename",
    "sync",
  ]);
  expect(events.at(-5)).toBe(`sync ${root}`);
  expect(events.at(-4)!.startsWith(`sync ${root}/`)).toBe(true);
});

test("a put persists every newly created ancestor of a missing bucket root", async () => {
  const bucket = join(root, "new", "bucket");
  const storage = new LocalFsStorage({ root: bucket });
  shim.events.length = 0;
  await storage.put("item.json", body);
  const published = shim.events.findIndex((event) => event.startsWith("rename "));
  expect(shim.events.slice(0, published)).toContain(`sync ${root}`);
  expect(shim.events.slice(0, published)).toContain(`sync ${join(root, "new")}`);
});

test.each(["same instance", "separate instance"])(
  "a concurrent put through the %s persists ancestors while their creator is paused before fsync",
  async (instance) => {
    const storage = new LocalFsStorage({ root });
    await storage.put("warm.json", body);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    shim.beforeSync = async (path) => {
      if (path === root) {
        shim.beforeSync = undefined;
        entered.resolve();
        await resume.promise;
      }
    };
    const creator = storage.put("x/y/first.json", body);
    try {
      await entered.promise;
      shim.events.length = 0;
      const concurrent = instance === "same instance" ? storage : new LocalFsStorage({ root });
      await concurrent.put("x/y/second.json", body);
      expect(shim.events).toContain(`sync ${root}`);
      expect(shim.events).toContain(`sync ${join(root, "x")}`);
    } finally {
      resume.resolve();
      await creator;
    }
  },
);

test("a retry persists directories left behind by a failed ancestor fsync", async () => {
  const storage = new LocalFsStorage({ root });
  await storage.put("warm.json", body);
  shim.beforeSync = async (path) => {
    if (path === root) {
      shim.beforeSync = undefined;
      throw Object.assign(new Error("ancestor fsync failed"), { code: "EIO" });
    }
  };
  await expect(storage.put("x/y/first.json", body)).rejects.toBeInstanceOf(Error);
  shim.events.length = 0;
  await storage.put("x/y/retry.json", body);
  expect(shim.events).toContain(`sync ${root}`);
  expect(shim.events).toContain(`sync ${join(root, "x")}`);
});

test.each(["EINVAL", "EBADF", "ENOTSUP", "EPERM", "EACCES", "EISDIR"])(
  "a filesystem that cannot fsync directories (%s) still completes the put",
  async (code) => {
    const storage = new LocalFsStorage({ root });
    await storage.put("a/warm.json", body);
    shim.dirOpenError = code;
    await expect(storage.put("a/x.json", body, { ifNoneMatch: "*" })).resolves.toBeDefined();
    await expect(storage.put("b/new/y.json", body)).resolves.toBeDefined();
    shim.dirOpenError = undefined;
    await expect(storage.get("a/x.json")).resolves.toMatchObject({ body });
    await expect(storage.get("b/new/y.json")).resolves.toMatchObject({ body });
  },
);

test("a real I/O error from a directory fsync fails the put", async () => {
  const storage = new LocalFsStorage({ root });
  await storage.put("a/warm.json", body);
  shim.dirOpenError = "EIO";
  await expect(storage.put("a/x.json", body)).rejects.toBeInstanceOf(Error);
});

test("fsync: false publishes the same way without any sync", async () => {
  const storage = new LocalFsStorage({ root, fsync: false });
  shim.events.length = 0;
  await storage.put("p/q/r.json", body, { ifNoneMatch: "*" });
  await storage.put("p/q/r.json", body);
  expect(events().filter((e) => e.startsWith("sync"))).toEqual([]);
  expect(events().map((e) => e.split(" ")[0])).toEqual(["link", "link", "rename"]);
  await expect(storage.get("p/q/r.json")).resolves.toMatchObject({ body });
});

const events = (): string[] => [...shim.events];
