import { fc, test as fcTest } from "@fast-check/vitest";
import { describe, expect, test } from "vitest";

import type { DocumentValue, JSONObject } from "../json.ts";

import { compileWire, matchesWire } from "./matches.ts";
import type { PredicateClause, PredicateWire } from "./wire.ts";

/** One-clause wire. Values are cast so tables can probe validator-forbidden shapes. */
const one = (op: PredicateClause["op"], field: string, value: unknown): PredicateWire =>
  ({ clauses: [{ op, field, value }] }) as PredicateWire;

const asDoc = (value: unknown): JSONObject => value as JSONObject;

type Row = [name: string, wire: PredicateWire, doc: JSONObject, expected: boolean];

describe("matchesWire — equality and traversal", () => {
  const status = one("eq", "status", "open");
  const team = (v: string) => one("eq", "assignee.team", v);
  const nestedDoc = { assignee: { team: "platform", oncall: "a" } };
  const abc = one("eq", "a.b", "c");
  const pair = {
    clauses: [
      { op: "eq", field: "status", value: "open" },
      { op: "eq", field: "priority", value: "p1" },
    ],
  } as PredicateWire;

  test.each<Row>([
    ["top-level hit", status, { status: "open" }, true],
    ["top-level miss", status, { status: "closed" }, false],
    ["missing key", status, {}, false],
    ["dotted hit", team("platform"), nestedDoc, true],
    ["dotted value miss", team("billing"), nestedDoc, false],
    ["dotted key miss", one("eq", "assignee.missing", "platform"), nestedDoc, false],
    ["traversal stops at a string", abc, { a: "literal" }, false],
    ["traversal stops at null", abc, asDoc({ a: null }), false],
    ["traversal stops at an array", abc, { a: [1, 2] }, false],
    ["traversal stops at a number", one("eq", "a.b", 42), asDoc({ a: 42 }), false],
    ["traversal stops at a boolean", one("eq", "a.b", true), asDoc({ a: true }), false],
    ["traversal stops at an absent key", one("eq", "a.b", "x"), {}, false],
    ["3-segment path stops at a string", one("eq", "a.b.c", "x"), { a: "stop-here" }, false],
    ["3-segment path stops at zero", one("eq", "a.b.c", "x"), { a: 0 }, false],
    ["number hit", one("eq", "count", 7), { count: 7 }, true],
    ["number miss", one("eq", "count", 7), { count: 8 }, false],
    ["boolean hit", one("eq", "archived", false), { archived: false }, true],
    ["boolean miss", one("eq", "archived", false), { archived: true }, false],
    ["number vs string is a miss", one("eq", "count", 7), asDoc({ count: "7" }), false],
    [
      "boolean vs string is a miss",
      one("eq", "archived", false),
      asDoc({ archived: "false" }),
      false,
    ],
    ["AND: all clauses hold", pair, { status: "open", priority: "p1" }, true],
    ["AND: one clause fails", pair, { status: "open", priority: "p2" }, false],
    ["empty wire matches {}", { clauses: [] }, {}, true],
    [
      "empty wire matches anything",
      { clauses: [] },
      { a: 1, b: "x", nested: { d: true }, arr: [1, 2, 3] },
      true,
    ],
  ])("%s", (_name, wire, d, expected) => {
    expect(matchesWire(wire, d)).toBe(expected);
  });

  // A dotted field is segment traversal, never a literal top-level key.
  test("dotted field does not match a literal top-level key containing the dot", () => {
    const d = asDoc({ "a.b": "literal", a: { b: "nested" } });
    expect(matchesWire(one("eq", "a.b", "nested"), d)).toBe(true);
    expect(matchesWire(one("eq", "a.b", "literal"), d)).toBe(false);
  });
});

describe("matchesWire — sub-predicate equality (callback-form q.eq(field, object))", () => {
  // The object-form normaliser flattens nested literal sub-predicates to
  // dotted-path eq clauses, so only callback-form `q.eq("nested", { ... })`
  // reaches matchesEq's nested-object branch. The wire is synthesised here.
  const platform = one("eq", "assignee", { team: "platform" });
  const bc = one("eq", "a", { b: "c" });
  const x1 = (field: string) => one("eq", field, { x: 1 });

  test.each<Row>([
    ["open-world match", platform, { assignee: { team: "platform", oncall: "a" } }, true],
    ["value mismatch", platform, { assignee: { team: "billing" } }, false],
    ["doc lacks the key", platform, {}, false],
    ["doc has a string", bc, { a: "literal" }, false],
    ["doc has null", bc, asDoc({ a: null }), false],
    ["doc has an array", bc, { a: [1, 2] }, false],
    ["doc has a number", x1("a"), asDoc({ a: 42 }), false],
    ["doc has a boolean", x1("a"), asDoc({ a: true }), false],
    ["doc has a string (object expected)", x1("a"), asDoc({ a: "hello" }), false],
    ["actual undefined", x1("missing"), {}, false],
  ])("%s", (_name, wire, d, expected) => {
    expect(matchesWire(wire, d)).toBe(expected);
  });

  // An expected sub-key whose value is undefined is skipped, even when the
  // doc holds a concrete value under that key.
  test("undefined-valued sub-key is skipped", () => {
    const expected = Object.assign(Object.create(null) as object, {
      team: "platform",
      ignoredKey: undefined,
    }) as DocumentValue;
    const wire = one("eq", "assignee", expected);
    const present = { team: "platform", oncall: "a", ignoredKey: "present" };
    expect(matchesWire(wire, asDoc({ assignee: present }))).toBe(true);
    expect(matchesWire(wire, { assignee: { team: "platform", oncall: "a" } })).toBe(true);
    expect(matchesWire(wire, asDoc({ assignee: { ...present, team: "billing" } }))).toBe(false);
  });
});

describe("matchesWire — range clauses", () => {
  const dates = {
    clauses: [
      { op: "gte", field: "created_at", value: "2026-01-01" },
      { op: "lt", field: "created_at", value: "2026-02-01" },
    ],
  } as PredicateWire;
  const count = {
    clauses: [
      { op: "gte", field: "count", value: 1 },
      { op: "lt", field: "count", value: 10 },
    ],
  } as PredicateWire;

  test.each<Row>([
    // numeric boundary inclusivity
    ["gt number: equal misses", one("gt", "x", 5), { x: 5 }, false],
    ["gt number: greater hits", one("gt", "x", 5), { x: 6 }, true],
    ["gte number: equal hits", one("gte", "x", 5), { x: 5 }, true],
    ["gte number: lesser misses", one("gte", "x", 5), { x: 4 }, false],
    ["lt number: equal misses", one("lt", "x", 5), { x: 5 }, false],
    ["lt number: lesser hits", one("lt", "x", 5), { x: 4 }, true],
    ["lte number: equal hits", one("lte", "x", 5), { x: 5 }, true],
    ["lte number: greater misses", one("lte", "x", 5), { x: 6 }, false],
    // string boundary inclusivity
    ["gt string: equal misses", one("gt", "x", "b"), { x: "b" }, false],
    ["gt string: greater hits", one("gt", "x", "b"), { x: "c" }, true],
    ["gte string: equal hits", one("gte", "x", "b"), { x: "b" }, true],
    ["gte string: lesser misses", one("gte", "x", "b"), { x: "a" }, false],
    ["gte string: greater hits", one("gte", "x", "apple"), { x: "banana" }, true],
    ["lt string: equal misses", one("lt", "x", "m"), { x: "m" }, false],
    ["lt string: lesser hits", one("lt", "x", "m"), { x: "l" }, true],
    ["lte string: equal hits", one("lte", "x", "m"), { x: "m" }, true],
    ["lte string: greater misses", one("lte", "x", "m"), { x: "n" }, false],
    // ISO date interval
    ["date interval: before", dates, { created_at: "2025-12-31" }, false],
    ["date interval: at lower bound", dates, { created_at: "2026-01-01" }, true],
    ["date interval: inside", dates, { created_at: "2026-01-15" }, true],
    ["date interval: at upper bound", dates, { created_at: "2026-02-01" }, false],
    ["date interval: after", dates, { created_at: "2026-02-15" }, false],
    // AND of two range clauses on one field
    ["count interval: below", count, { count: 0 }, false],
    ["count interval: lower edge", count, { count: 1 }, true],
    ["count interval: upper inside", count, { count: 9 }, true],
    ["count interval: upper edge", count, { count: 10 }, false],
    // dotted path
    ["dotted path hit", one("gte", "meta.count", 5), { meta: { count: 7 } }, true],
    ["dotted path miss", one("gte", "meta.count", 10), { meta: { count: 7 } }, false],
    // absent actual
    ["missing key", one("gte", "x", 1), {}, false],
    ["null actual", one("gte", "x", 1), asDoc({ x: null }), false],
  ])("%s", (_name, wire, d, expected) => {
    expect(matchesWire(wire, d)).toBe(expected);
  });

  // Range ops are type-strict. Each row is a case JS coercion would match
  // (`5 > "3"`, `"50" <= 100`, `true > "0"`), so a dropped typeof guard
  // flips it to true.
  test.each<[string, PredicateClause["op"], unknown, unknown]>([
    ["number actual vs string bound (gt)", "gt", "3", 5],
    ["number actual vs string bound (gte)", "gte", "2", 10],
    ["boolean actual vs string bound (gt)", "gt", "0", true],
    ["number actual vs string bound (lt)", "lt", "3", 0],
    ["number actual vs string bound (lte)", "lte", "2", 1],
    ["boolean actual vs string bound (lt)", "lt", "2", true],
    ["string actual vs number bound (lte)", "lte", 100, "50"],
    ["string actual vs number bound (lt)", "lt", 5, "1"],
    ["string actual vs number bound (gte)", "gte", 1, "1"],
    ["boolean actual vs number bound (lte)", "lte", 2, true],
    ["number actual vs string bound (gte, 1 vs a)", "gte", "a", 1],
  ])("type-strict: %s misses", (_name, op, bound, actual) => {
    expect(matchesWire(one(op, "x", bound), asDoc({ x: actual }))).toBe(false);
  });

  // Bounds the validator forbids: the matcher still misses defensively
  // (JS coercion would give `5 >= true`, `-1 < null`).
  test.each<[string, PredicateClause["op"], unknown, unknown]>([
    ["gte true", "gte", true, 5],
    ["gt false", "gt", false, 0],
    ["gt true vs true", "gt", true, true],
    ["gte null", "gte", null, 5],
    ["gt null", "gt", null, 1],
    ["lte true", "lte", true, 0],
    ["lt true", "lt", true, 0],
    ["lte false", "lte", false, -1],
    ["lt null", "lt", null, -1],
    ["lte null", "lte", null, 0],
  ])("validator-forbidden bound: %s misses", (_name, op, bound, actual) => {
    expect(matchesWire(one(op, "x", bound), asDoc({ x: actual }))).toBe(false);
  });
});

describe("matchesWire — in clauses", () => {
  const platformOrBilling = one("in", "assignee", [{ team: "platform" }, { team: "billing" }]);
  const mixed = one("in", "assignee", [{ team: "platform" }, "unassigned"]);
  const withNull = one("in", "x", [null, "y"]);

  test.each<Row>([
    ["string member hit", one("in", "priority", ["p1", "p2"]), { priority: "p1" }, true],
    ["string member miss", one("in", "priority", ["p1", "p2"]), { priority: "p3" }, false],
    ["number member hit", one("in", "x", [1, 2, 3]), { x: 2 }, true],
    ["number member miss", one("in", "x", [1, 2, 3]), { x: 4 }, false],
    [
      "sub-predicate member, open-world",
      platformOrBilling,
      { assignee: { team: "platform", oncall: "a" } },
      true,
    ],
    ["second sub-predicate member", platformOrBilling, { assignee: { team: "billing" } }, true],
    ["no sub-predicate member", platformOrBilling, { assignee: { team: "growth" } }, false],
    ["mixed members: object hit", mixed, { assignee: { team: "platform", oncall: "a" } }, true],
    ["mixed members: primitive hit", mixed, { assignee: "unassigned" }, true],
    ["mixed members: object miss", mixed, { assignee: { team: "billing" } }, false],
    // null members route through matchesEq, which never matches a null actual
    ["null member never matches null", withNull, asDoc({ x: null }), false],
    ["null member leaves other members live", withNull, { x: "y" }, true],
    ["null member: non-member misses", withNull, { x: "z" }, false],
  ])("%s", (_name, wire, d, expected) => {
    expect(matchesWire(wire, d)).toBe(expected);
  });
});

// ---------------------------------------------------------------------
// Property laws — the matcher's algebraic contract. Small bounded pools
// (mirrors query/merge.test.ts). These hold for any wire, validated or
// not: the laws are structural over the clause loop.
// ---------------------------------------------------------------------

const keyArb = fc.constantFrom("a", "b", "c", "d");
const valArb = fc.oneof(
  fc.string({ minLength: 0, maxLength: 4 }),
  fc.integer({ min: -3, max: 3 }),
  fc.boolean(),
);
// number | string only — the type space where range ops are defined.
const orderedValArb = fc.oneof(
  fc.string({ minLength: 0, maxLength: 4 }),
  fc.integer({ min: -3, max: 3 }),
);

const opClauseArb: fc.Arbitrary<PredicateClause> = fc.oneof(
  fc
    .tuple(keyArb, valArb)
    .map(([k, v]) => ({ op: "eq" as const, field: k, value: v as DocumentValue })),
  fc
    .tuple(keyArb, fc.integer({ min: -3, max: 3 }))
    .map(([k, v]) => ({ op: "gt" as const, field: k, value: v as DocumentValue })),
  fc
    .tuple(keyArb, fc.integer({ min: -3, max: 3 }))
    .map(([k, v]) => ({ op: "lt" as const, field: k, value: v as DocumentValue })),
  fc
    .tuple(keyArb, fc.array(valArb, { minLength: 1, maxLength: 3 }))
    .map(([k, vs]) => ({ op: "in" as const, field: k, value: vs as ReadonlyArray<DocumentValue> })),
);

const wireArb: fc.Arbitrary<PredicateWire> = fc
  .array(opClauseArb, { maxLength: 4 })
  .map((clauses) => ({ clauses }));

const docArb: fc.Arbitrary<JSONObject> = fc
  .array(fc.tuple(keyArb, valArb), { maxLength: 4 })
  .map((pairs) => {
    const out: Record<string, DocumentValue> = {};
    for (const [k, v] of pairs) {
      out[k] = v as DocumentValue;
    }
    return out as JSONObject;
  });

describe("matchesWire — property laws", () => {
  fcTest.prop({ a: wireArb, b: wireArb, doc: docArb })(
    "AND-decomposition: matches(a ++ b) === matches(a) && matches(b)",
    ({ a, b, doc }) => {
      const joined: PredicateWire = { clauses: [...a.clauses, ...b.clauses] };
      expect(matchesWire(joined, doc)).toBe(matchesWire(a, doc) && matchesWire(b, doc));
    },
  );

  fcTest.prop({ doc: docArb })("empty wire matches every document", ({ doc }) => {
    expect(matchesWire({ clauses: [] }, doc)).toBe(true);
  });

  fcTest.prop({ field: keyArb, value: orderedValArb, doc: docArb })(
    "eq(f,v) ⟺ gte(f,v) ∧ lte(f,v) for ordered (number/string) values",
    ({ field, value, doc }) => {
      const viaEq = matchesWire({ clauses: [{ op: "eq", field, value }] }, doc);
      const viaRange = matchesWire(
        {
          clauses: [
            { op: "gte", field, value },
            { op: "lte", field, value },
          ],
        },
        doc,
      );
      expect(viaEq).toBe(viaRange);
    },
  );

  fcTest.prop({ field: keyArb, value: valArb, doc: docArb })(
    "in(f,[v]) ⟺ eq(f,v)",
    ({ field, value, doc }) => {
      const viaIn = matchesWire({ clauses: [{ op: "in", field, value: [value] }] }, doc);
      const viaEq = matchesWire({ clauses: [{ op: "eq", field, value }] }, doc);
      expect(viaIn).toBe(viaEq);
    },
  );

  fcTest.prop({ field: keyArb, value: orderedValArb, actual: orderedValArb })(
    "gt/lte duality: with a present, same-typed field, exactly one of gt / lte holds",
    ({ field, value, actual }) => {
      // Same-typed only — the matcher is type-strict, so a cross-type
      // actual misses both bounds (the duality is vacuous there).
      if (typeof actual !== typeof value) {
        return;
      }
      const doc = { [field]: actual } as JSONObject;
      const gt = matchesWire({ clauses: [{ op: "gt", field, value }] }, doc);
      const lte = matchesWire({ clauses: [{ op: "lte", field, value }] }, doc);
      expect(gt).toBe(!lte);
    },
  );
});

// ---------------------------------------------------------------------
// compileWire ≡ matchesWire. The compiled form splits each dotted path
// once; it must agree with the per-call evaluator on every document,
// including paths that miss, run through arrays, primitives or `null`,
// and segments that are empty or `__proto__`.
// ---------------------------------------------------------------------

const segmentArb = fc.constantFrom("a", "b", "c", "", "__proto__");
const pathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 3 })
  .map((segments) => segments.join("."));

const { tree: treeArb } = fc.letrec<{ tree: unknown }>((tie) => ({
  tree: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.constantFrom<unknown>("x", "", 0, 1, -1, true, false, null),
    fc.array(tie("tree"), { maxLength: 3 }),
    fc
      .array(fc.tuple(segmentArb, tie("tree")), { maxLength: 3 })
      .map((pairs) => Object.fromEntries(pairs)),
  ),
}));
const treeDocArb: fc.Arbitrary<JSONObject> = fc
  .array(fc.tuple(segmentArb, treeArb), { maxLength: 4 })
  .map((pairs) => Object.fromEntries(pairs) as JSONObject);

const clauseValueArb = fc.oneof(
  fc.constantFrom<unknown>("x", "", 0, 1, -1, true, false),
  fc
    .array(fc.tuple(segmentArb, fc.constantFrom<unknown>("x", 0, true)), { maxLength: 2 })
    .map((pairs) => Object.fromEntries(pairs)),
);
const anyClauseArb: fc.Arbitrary<PredicateClause> = fc.oneof(
  fc
    .tuple(fc.constantFrom("eq", "gt", "gte", "lt", "lte"), pathArb, clauseValueArb)
    .map(([op, field, value]) => ({ op, field, value }) as PredicateClause),
  fc
    .tuple(pathArb, fc.array(clauseValueArb, { minLength: 1, maxLength: 3 }))
    .map(([field, value]) => ({ op: "in", field, value }) as PredicateClause),
);

describe("compileWire", () => {
  fcTest.prop({
    clauses: fc.array(anyClauseArb, { minLength: 1, maxLength: 3 }),
    docs: fc.array(treeDocArb, { minLength: 8, maxLength: 16 }),
  })("agrees with matchesWire on every document", ({ clauses, docs }) => {
    const wire: PredicateWire = { clauses };
    const compiled = compileWire(wire);
    for (const doc of docs) {
      expect(compiled(doc)).toBe(matchesWire(wire, doc));
    }
  });

  test("dotted paths miss through arrays, primitives and null", () => {
    const wire: PredicateWire = { clauses: [{ op: "eq", field: "a.b", value: 1 }] };
    const compiled = compileWire(wire);
    for (const doc of [{ a: [{ b: 1 }] }, { a: 1 }, { a: null }, {}] as JSONObject[]) {
      expect(compiled(doc)).toBe(false);
      expect(matchesWire(wire, doc)).toBe(false);
    }
    expect(compiled({ a: { b: 1 } })).toBe(true);
  });
});
