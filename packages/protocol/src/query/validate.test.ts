import { describe, expect, test } from "vitest";

import { BaerlyError } from "../errors.ts";

import { normalizeObject, normalizePredicateArg } from "./normalize.ts";
import { validateWire } from "./validate.ts";
import type { PredicateWire } from "./wire.ts";

const expectError = (
  fn: () => unknown,
  code: "InvalidConfig" | "UnsatisfiablePredicate",
  snippets: string | readonly string[],
): void => {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(BaerlyError);
  expect((thrown as BaerlyError).code).toBe(code);
  for (const snippet of typeof snippets === "string" ? [snippets] : snippets) {
    expect((thrown as BaerlyError).message).toContain(snippet);
  }
};

const expectInvalidConfig = (fn: () => unknown, snippet: string): void =>
  expectError(fn, "InvalidConfig", snippet);

const w = (...clauses: unknown[]): PredicateWire => ({ clauses }) as unknown as PredicateWire;

describe("validateWire — accepts", () => {
  test("empty wire (matches everything)", () => {
    expect(validateWire({ clauses: [] })).toEqual({ clauses: [] });
  });

  test("returns its input unchanged on success", () => {
    const wire = w({ op: "eq", field: "status", value: "open" });
    expect(validateWire(wire)).toBe(wire);
  });

  test.each<[string, PredicateWire]>([
    ["eq string", w({ op: "eq", field: "status", value: "open" })],
    ["eq number", w({ op: "eq", field: "count", value: 7 })],
    ["eq boolean", w({ op: "eq", field: "archived", value: false })],
    ["eq nested object", w({ op: "eq", field: "x", value: { nested: true } })],
    ["dotted path", w({ op: "eq", field: "assignee.team", value: "platform" })],
    ["deep dotted path", w({ op: "eq", field: "a.b.c.d", value: 1 })],
    ["gt number", w({ op: "gt", field: "x", value: 1 })],
    ["gte number", w({ op: "gte", field: "x", value: 1 })],
    ["lt number", w({ op: "lt", field: "x", value: 1 })],
    ["lte number", w({ op: "lte", field: "x", value: 1 })],
    ["gte string bound", w({ op: "gte", field: "created_at", value: "2026-01-01" })],
    [
      "ISO date interval",
      w(
        { op: "gte", field: "created_at", value: "2026-01-01" },
        { op: "lt", field: "created_at", value: "2026-02-01" },
      ),
    ],
    [
      "number interval",
      w({ op: "gte", field: "count", value: 1 }, { op: "lt", field: "count", value: 10 }),
    ],
    ["in strings", w({ op: "in", field: "priority", value: ["p1", "p2", "p3"] })],
    ["in numbers", w({ op: "in", field: "count", value: [1, 2, 3] })],
    ["in booleans", w({ op: "in", field: "archived", value: [true, false] })],
    ["in nested-object member", w({ op: "in", field: "x", value: [{ nested: true }] })],
  ])("%s", (_name, wire) => {
    expect(() => validateWire(wire)).not.toThrow();
  });
});

describe("validateWire — rejects as InvalidConfig", () => {
  const RANGE_OPS = ["gt", "gte", "lt", "lte"] as const;
  const cases: Array<[string, unknown, string | string[]]> = [
    // wire shape — the function-with-`.clauses` case is the only input that
    // separates the `typeof wire !== "object"` guard from the array check.
    ["null wire", null, "clauses"],
    ["wire without clauses", {}, "clauses"],
    ["non-array clauses", { clauses: "x" }, "clauses"],
    ["number wire", 42, "clauses"],
    ["string wire", "foo", "clauses"],
    ["function wire with a clauses array", Object.assign(() => {}, { clauses: [] }), "clauses"],
    // clause shape
    ["null clause", w(null), ["must be an object", "index 0"]],
    ["number clause", w(42), "must be an object"],
    ["string clause", w("bad"), "must be an object"],
    ["null clause mid-array", w({ op: "eq", field: "x", value: "a" }, null), "must be an object"],
    // op and field
    ["unsupported op regex", w({ op: "regex", field: "x", value: "foo" }), "unsupported op"],
    [
      "unsupported op BOGUS names the op and lists the vocabulary",
      w({ op: "BOGUS", field: "x", value: "v" }),
      ["unsupported op", "BOGUS", " / "],
    ],
    ["unsupported op ne", w({ op: "ne", field: "x", value: 1 }), "unsupported op"],
    ["empty field", w({ op: "eq", field: "", value: "x" }), "empty"],
    ["non-string field", w({ op: "eq", field: 42, value: "x" }), "empty"],
    ["top-level _id", w({ op: "eq", field: "_id", value: "x" }), "_id"],
    ["nested _id path", w({ op: "eq", field: "_id.x", value: "x" }), "_id"],
    // eq values
    ["eq null", w({ op: "eq", field: "x", value: null }), "null"],
    ["eq undefined", w({ op: "eq", field: "x", value: undefined }), "undefined"],
    ["eq NaN", w({ op: "eq", field: "x", value: NaN }), "NaN"],
    ["eq Symbol", w({ op: "eq", field: "x", value: Symbol("s") }), ["unsupported type", "index 0"]],
    ["eq array", w({ op: "eq", field: "x", value: [1, 2] }), "array"],
    // range bounds, per op: bad bounds must route through range validation
    ...RANGE_OPS.flatMap((op): Array<[string, unknown, string | string[]]> => [
      [
        `${op} boolean`,
        w({ op, field: "x", value: true }),
        ["boolean", "booleans are not ordered"],
      ],
      [`${op} nested object`, w({ op, field: "x", value: { a: 1 } }), "nested object"],
      [`${op} array`, w({ op, field: "x", value: [1, 2] }), "array"],
      [`${op} NaN`, w({ op, field: "x", value: NaN }), "NaN"],
    ]),
    ["gt null", w({ op: "gt", field: "x", value: null }), ["null", "range bound"]],
    ["gt undefined", w({ op: "gt", field: "x", value: undefined }), "undefined"],
    ["gt Infinity", w({ op: "gt", field: "x", value: Infinity }), "Infinity"],
    ["lt -Infinity", w({ op: "lt", field: "x", value: -Infinity }), "Infinity"],
    [
      "gt Symbol",
      w({ op: "gt", field: "x", value: Symbol("s") }),
      ["unsupported type", "clause 0"],
    ],
    // in clauses
    ["in non-array", w({ op: "in", field: "x", value: "x" }), "array"],
    ["in null member", w({ op: "in", field: "x", value: [1, null] }), "null"],
    ["in undefined member", w({ op: "in", field: "x", value: [1, undefined] }), "undefined"],
    [
      "in array member",
      w({ op: "in", field: "x", value: [[1, 2]] }),
      ["array", "index 0", "member 0"],
    ],
    [
      "in Symbol member",
      w({ op: "in", field: "x", value: [Symbol("s")] }),
      ["unsupported type", "member 0"],
    ],
    ["in NaN member", w({ op: "in", field: "x", value: [1, NaN] }), "NaN"],
    ["in NaN sole member", w({ op: "in", field: "x", value: [NaN] }), ["member 0", "NaN"]],
    ["in Infinity member", w({ op: "in", field: "x", value: [1, Infinity] }), "Infinity"],
    ["in -Infinity member", w({ op: "in", field: "x", value: [1, -Infinity] }), "Infinity"],
    // cross-clause
    [
      "conflicting eq on one field",
      w(
        { op: "eq", field: "status", value: "open" },
        { op: "eq", field: "status", value: "closed" },
      ),
      "Conflicting equality",
    ],
  ];

  test.each(cases)("%s", (_name, wire, snippets) => {
    expectError(() => validateWire(wire as PredicateWire), "InvalidConfig", snippets);
  });
});

describe("validateWire — rejects as UnsatisfiablePredicate", () => {
  test.each<[string, PredicateWire, string]>([
    ["empty in() array", w({ op: "in", field: "priority", value: [] }), "empty value array"],
    [
      "empty interval (lo > hi)",
      w({ op: "gt", field: "x", value: 10 }, { op: "lt", field: "x", value: 5 }),
      "empty interval",
    ],
    [
      "strict tie ($gt:5, $lte:5)",
      w({ op: "gt", field: "x", value: 5 }, { op: "lte", field: "x", value: 5 }),
      "empty interval",
    ],
    [
      "eq below the lower bound",
      w({ op: "eq", field: "x", value: 1 }, { op: "gt", field: "x", value: 5 }),
      "excluded by lower bound",
    ],
    [
      "eq above the upper bound",
      w({ op: "eq", field: "x", value: 10 }, { op: "lt", field: "x", value: 5 }),
      "excluded by upper bound",
    ],
    [
      "eq not present in an in() set",
      w({ op: "eq", field: "x", value: "z" }, { op: "in", field: "x", value: ["a", "b"] }),
      "not present in in()",
    ],
    [
      "two in() clauses with empty intersection",
      w({ op: "in", field: "x", value: ["a", "b"] }, { op: "in", field: "x", value: ["c", "d"] }),
      "empty in() intersection",
    ],
  ])("%s", (_name, wire, snippet) => {
    expectError(() => validateWire(wire), "UnsatisfiablePredicate", snippet);
  });
});

describe("normalizeObject — rejections (object-form pre-walk)", () => {
  // The pre-redesign `validatePredicate` rejected $-keys on the way in.
  // Post-redesign, `validateWire` never sees a $-key (it ingests
  // already-flat wire clauses), so the rejection lifted into the
  // normaliser. These tests pin that the normaliser surface still
  // catches every shape the old validator did.

  test('rejects "$"-prefixed operator at top level', () => {
    expectInvalidConfig(() => normalizeObject({ $or: "x" }, []), '"$or"');
    expectInvalidConfig(() => normalizeObject({ $or: "x" }, []), "operator vocabulary");
    expectInvalidConfig(() => normalizeObject({ $gt: 1 }, []), '"$gt"');
    expectInvalidConfig(() => normalizeObject({ $in: "x" }, []), '"$in"');
    expectInvalidConfig(() => normalizeObject({ $regex: "x" }, []), '"$regex"');
  });

  test('rejects "$"-prefixed operator nested under a sub-predicate', () => {
    expectInvalidConfig(() => normalizeObject({ a: { $or: "x" } }, []), '"$or"');
    expectInvalidConfig(() => normalizeObject({ a: { b: { $regex: "x" } } }, []), '"$regex"');
  });

  test("rejects null / undefined values", () => {
    expectInvalidConfig(() => normalizeObject({ x: null as unknown as string }, []), "null");
    expectInvalidConfig(
      () => normalizeObject({ x: undefined as unknown as string }, []),
      "undefined",
    );
  });

  test("rejects array values", () => {
    expectInvalidConfig(() => normalizeObject({ x: [1, 2] as unknown as string }, []), "array");
  });

  test("rejects __proto__ / constructor / prototype keys", () => {
    // Object literal `{ __proto__: ... }` is a prototype-setter, not an
    // own key — `Object.keys` won't see it. Use `JSON.parse` so
    // `__proto__` becomes an actual own property, mirroring how a
    // malicious payload would arrive.
    expectInvalidConfig(() => normalizeObject(JSON.parse('{"__proto__":"x"}'), []), "__proto__");
    expectInvalidConfig(() => normalizeObject({ constructor: "x" }, []), "constructor");
    expectInvalidConfig(() => normalizeObject({ prototype: "x" }, []), "prototype");
  });

  test("rejects NaN / Infinity values", () => {
    expectInvalidConfig(() => normalizeObject({ x: NaN }, []), "NaN");
    expectInvalidConfig(() => normalizeObject({ x: Infinity }, []), "Infinity");
    expectInvalidConfig(() => normalizeObject({ x: -Infinity }, []), "Infinity");
  });

  test("normalizePredicateArg threads $-key rejections", () => {
    // Surfaces the same throws when called via the public dispatch.
    expectInvalidConfig(() => normalizePredicateArg({ $or: "x" } as never), "$or");
  });
});
