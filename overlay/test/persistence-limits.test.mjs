import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeRecordJson, validateRecordSet } from "../dist/contracts/canonical/index.js";
import { PersistenceError } from "../dist/persistence/contracts.js";
import {
  DEFAULT_LIMITS, checkJsonText, checkRecordSize, checkValidationRecords, checkWriteRequest,
  measureCanonicalBytes, resolveLimits,
} from "../dist/persistence/limits.js";

const root = new URL("../", import.meta.url);
const CAP = 1_000_000;
const DEPTH = 64;

// The text of these values is canonical apart from member order, which does not change its length.
const size = (value) => Buffer.byteLength(JSON.stringify(value));
const nested = (depth) => {
  let value = [];
  for (let i = 1; i < depth; i++) value = i % 2 ? { a: value } : [value];
  return value;
};
const exceeds = (limit, max, actual = max + 1) => (error) => {
  assert.ok(error instanceof PersistenceError, String(error));
  assert.equal(error.code, "limit-exceeded");
  assert.equal(error.status, "invalid");
  assert.deepEqual(error.details, { limit, max, actual });
  return true;
};
const invalid = { name: "PersistenceError", code: "invalid-request" };
/** Fails if anything reads an element or property of the wrapped value beyond `allowed`. */
const untouchable = (target, allowed = []) => new Proxy(target, {
  get: (object, name) => allowed.includes(name) ? object[name] : assert.fail(`read ${String(name)}`),
  getOwnPropertyDescriptor: (_, name) => assert.fail(`read ${String(name)}`),
  ownKeys: () => assert.fail("listed the keys"),
});

test("defaults are the documented ones and frozen", () => {
  assert.deepEqual(DEFAULT_LIMITS, {
    maxRequestBytes: 1048576, maxRecordsPerOperation: 256, maxRecordBytes: 262144,
    maxDepth: 64, maxValidationRecords: 4096,
  });
  assert.ok(Object.isFrozen(DEFAULT_LIMITS));
  const guide = readFileSync(new URL("docs/persistence/limits.md", root), "utf8");
  const rows = [...guide.matchAll(/^\| `(\w+)` \| (\d+) \|/gm)].map(([, name, value]) => [name, Number(value)]);
  assert.deepEqual(Object.fromEntries(rows), DEFAULT_LIMITS);
});

test("overrides are merged, frozen and validated", () => {
  assert.deepEqual(resolveLimits(), DEFAULT_LIMITS);
  const limits = resolveLimits({ maxDepth: 1, maxRequestBytes: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(limits, { ...DEFAULT_LIMITS, maxDepth: 1, maxRequestBytes: Number.MAX_SAFE_INTEGER });
  assert.ok(Object.isFrozen(limits));
  assert.deepEqual(resolveLimits(limits), limits);
  for (const name of Object.keys(DEFAULT_LIMITS)) {
    for (const value of [0, -1, 1.5, NaN, Infinity, 2 ** 53, "10", 10n, null, undefined]) {
      assert.throws(() => resolveLimits({ [name]: value }), RangeError, `${name}: ${String(value)}`);
    }
  }
  for (const overrides of [
    { maxRecords: 1 }, { toString: 1 }, JSON.parse('{"__proto__": 1}'), { [Symbol("maxDepth")]: 1 },
    null, [], 5, new Map(), Object.create({ maxDepth: 1 }),
  ]) assert.throws(() => resolveLimits(overrides), RangeError);
});

test("an unusable limit never disables a check", () => {
  for (const bad of [NaN, Infinity, undefined, 0]) {
    assert.throws(() => measureCanonicalBytes(1, bad, DEPTH), RangeError);
    assert.throws(() => measureCanonicalBytes(1, CAP, bad), RangeError);
    assert.throws(() => checkJsonText("1", bad, DEPTH), RangeError);
    assert.throws(() => checkJsonText("1", CAP, bad), RangeError);
    for (const name of Object.keys(DEFAULT_LIMITS)) {
      const limits = { ...DEFAULT_LIMITS, [name]: bad };
      if (name === "maxValidationRecords") assert.throws(() => checkValidationRecords([1], limits), RangeError);
      else assert.throws(() => checkWriteRequest({ records: [1] }, limits), RangeError);
    }
  }
});

const VALUES = {
  "scalars": [null, true, false, 0, -1, "", "a"],
  "numbers": [-0, 1e21, 1e-7, 0.000001, 123456789012345680000, 5e-324, Number.MAX_VALUE, -1.5, 333333333.3333332],
  "empty containers": [[], {}, [[]], { a: {} }],
  "every short and long escape": Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i)),
  "quote, backslash, solidus, delete": ['"', "\\", "/", "\u007f", '\\"'],
  "code points at each encoded length": ["\u007f", "\u0080", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{10ffff}"],
  "separators, emoji and combining marks": ["\u2028\u2029", "😂👩‍👩‍👧", "e\u0301", "дом 家"],
  "escaped and multibyte member names": { '"\\\n\u0001': 1, "é": 2, "€": 3, "😂": { "": null } },
  "special member names": JSON.parse('{"__proto__": {"toString": 1}, "toJSON": 2, "length": 3}'),
  "no prototype": Object.assign(Object.create(null), { b: 1, a: [2] }),
};

for (const [name, value] of Object.entries(VALUES)) {
  test(`measures exactly: ${name}`, () => {
    const parts = Array.isArray(value) ? [value, ...value] : [value];
    for (const part of parts) {
      const bytes = size(part);
      assert.equal(measureCanonicalBytes(part, CAP, DEPTH), bytes);
      assert.equal(measureCanonicalBytes(part, bytes, DEPTH), bytes);
      // Every cap below the size reports exactly cap + 1.
      for (let cap = 1; cap < bytes; cap++) assert.equal(measureCanonicalBytes(part, cap, DEPTH), cap + 1);
    }
  });
}

test("a shared, acyclic value counts each time it appears", () => {
  const shared = { a: 1 };
  assert.equal(measureCanonicalBytes([shared, shared], CAP, DEPTH), size([shared, shared]));
});

test("values JSON cannot hold are invalid, wherever they appear", () => {
  const cycle = { a: [] };
  cycle.a.push(cycle);
  let ran = false;
  const bad = [
    undefined, () => 1, Symbol("s"), 1n, NaN, Infinity, -Infinity, "\ud800", "\udc00", "a\ud800b", "\ud800\ud800", "\udc00\ud800",
    new Date(0), new Map(), new Uint8Array(1), new Number(1), new String("a"), new (class A {})(), new (class B extends Array {})(),
    [,], [1, , 2], cycle, { get a() { ran = true; return 1; } }, { "\ud800": 1 },
  ];
  for (const value of bad) {
    for (const wrapped of [value, [value], { a: value }]) {
      assert.throws(() => measureCanonicalBytes(wrapped, CAP, DEPTH), invalid);
    }
  }
  assert.equal(ran, false, "no getter runs");
});

test("depth: below, at and above the limit", () => {
  for (const depth of [1, 2, 5, 64]) {
    assert.equal(measureCanonicalBytes(nested(depth), CAP, depth), size(nested(depth)));
    if (depth > 1) measureCanonicalBytes(nested(depth - 1), CAP, depth);
    assert.throws(() => measureCanonicalBytes(nested(depth + 1), CAP, depth), exceeds("maxDepth", depth));
  }
  assert.equal(measureCanonicalBytes("scalar", CAP, 1), 8);
  assert.throws(() => checkRecordSize(nested(65), DEFAULT_LIMITS), exceeds("maxDepth", 64));
});

test("pathological nesting stops at the limit and cannot exhaust the stack", () => {
  const deep = nested(200_000);
  assert.throws(() => measureCanonicalBytes(deep, CAP, DEPTH), exceeds("maxDepth", DEPTH));
  // Even with depth effectively unlimited only the byte cap ends the walk.
  assert.equal(measureCanonicalBytes(deep, 10_000_000, 1_000_000), 100_000 * 2 + 100_000 * 6);
  assert.equal(measureCanonicalBytes(deep, 50, 1_000_000), 51);
  // Exponential expansion of a small shared graph is bounded by the byte cap.
  let bomb = ["x"];
  for (let i = 0; i < 60; i++) bomb = [bomb, bomb];
  assert.equal(measureCanonicalBytes(bomb, 10_000, DEPTH), 10_001);
});

test("oversized containers and strings are rejected without being walked", () => {
  assert.equal(measureCanonicalBytes(new Array(2 ** 32 - 1), CAP, DEPTH), CAP + 1);
  // n items take at least 2n + 1 bytes.
  assert.equal(measureCanonicalBytes(untouchable([1, 1, 1], ["length"]), 6, DEPTH), 7);
  // The first value is already too large; the second, which would throw, is never reached.
  assert.equal(measureCanonicalBytes(["x".repeat(100), undefined], 50, DEPTH), 51);
  assert.equal(measureCanonicalBytes({ ["k".repeat(100)]: undefined }, 50, DEPTH), 51);
  assert.equal(measureCanonicalBytes("x".repeat(100) + "\ud800", 50, DEPTH), 51);
});

const limitsWith = (overrides) => resolveLimits({ maxRequestBytes: 10_000, maxRecordBytes: 1_000, ...overrides });
const request = (records, expectedHeads = {}) => ({ operationRef: "op-1", type: "records.create", records, expectedHeads });

test("request bytes: below, at and above, with multibyte and escaped content", () => {
  for (const text of ["", "aaaa", "€€", "😂", '"\\\n', "\u0001", "\u2028"]) {
    const value = request([{ id: text }], { [text]: null });
    const bytes = size(value);
    checkWriteRequest(value, limitsWith({ maxRequestBytes: bytes + 1 }));
    checkWriteRequest(value, limitsWith({ maxRequestBytes: bytes }));
    assert.throws(() => checkWriteRequest(value, limitsWith({ maxRequestBytes: bytes - 1 })), exceeds("maxRequestBytes", bytes - 1));
  }
});

test("default request and record limits hold at their exact boundaries", () => {
  const record = (bytes) => ({ a: "é".repeat((bytes - 8) / 2) });
  assert.equal(checkRecordSize(record(262144), DEFAULT_LIMITS), 262144);
  assert.equal(checkRecordSize(record(262142), DEFAULT_LIMITS), 262142);
  assert.throws(() => checkRecordSize({ a: record(262144).a + "x" }, DEFAULT_LIMITS), exceeds("maxRecordBytes", 262144));

  const full = request(Array.from({ length: 4 }, () => record(200_000)));
  full.evidenceRef = "";
  full.evidenceRef = "x".repeat(200_000);
  full.records.push({ a: "" });
  full.records[4].a = "y".repeat(1048576 - size(full));
  assert.equal(size(full), 1048576);
  checkWriteRequest(full, DEFAULT_LIMITS);
  full.records[4].a += "y";
  assert.throws(() => checkWriteRequest(full, DEFAULT_LIMITS), exceeds("maxRequestBytes", 1048576));
});

test("record count and expected heads: below, at and above", () => {
  const heads = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => ["s" + i, null]));
  for (const max of [3, 256]) {
    const limits = resolveLimits({ maxRecordsPerOperation: max });
    for (const n of [0, max - 1, max]) checkWriteRequest(request(Array(n).fill({}), heads(n)), limits);
    assert.throws(() => checkWriteRequest(request(Array(max + 1).fill({})), limits), exceeds("maxRecordsPerOperation", max));
    assert.throws(() => checkWriteRequest(request([], heads(max + 1)), limits), exceeds("maxRecordsPerOperation", max));
  }
  // The count is checked before any record is read.
  assert.throws(() => checkWriteRequest(request(untouchable(Array(9).fill(0), ["length"])), limitsWith({ maxRecordsPerOperation: 3 })),
    exceeds("maxRecordsPerOperation", 3, 9));
});

test("record bytes: below, at and above, in any position", () => {
  const record = { a: "€\n😂", b: [1.5, "\u0000"] };
  const bytes = size(record);
  assert.equal(checkRecordSize(record, limitsWith({ maxRecordBytes: bytes + 1 })), bytes);
  assert.equal(checkRecordSize(record, limitsWith({ maxRecordBytes: bytes })), bytes);
  assert.throws(() => checkRecordSize(record, limitsWith({ maxRecordBytes: bytes - 1 })), exceeds("maxRecordBytes", bytes - 1));
  checkWriteRequest(request([{}, record]), limitsWith({ maxRecordBytes: bytes }));
  assert.throws(() => checkWriteRequest(request([{}, record]), limitsWith({ maxRecordBytes: bytes - 1 })), exceeds("maxRecordBytes", bytes - 1));
});

test("write requests of the wrong shape or with non-JSON content are invalid", () => {
  for (const value of [null, undefined, 1, "x", [], {}, { records: {} }, { records: "abc" }, new Map(), Object.create({ records: [] }),
    { get records() { return assert.fail("getter ran"); } }, request([1n]), request([,]), { ...request([]), extra: undefined }]) {
    assert.throws(() => checkWriteRequest(value, DEFAULT_LIMITS), invalid);
  }
});

test("nothing from the input appears in an error, and the input is not changed", () => {
  const value = Object.freeze(request(Object.freeze([Object.freeze({ secret: "hunter2".repeat(200) })])));
  assert.throws(() => checkWriteRequest(value, limitsWith({ maxRequestBytes: 900 })), (error) => {
    assert.ok(!JSON.stringify([error.toInfo(), error.stack]).includes("hunter2"));
    return true;
  });
});

test("JSON text size: below, at and above, as text and as bytes", () => {
  for (const text of ['{"a":1}', '"€😂é"', ' [ "\\u20ac" ] ']) {
    const encoded = new TextEncoder().encode(text);
    for (const input of [text, encoded, Buffer.from(encoded)]) {
      checkJsonText(input, encoded.length + 1, DEPTH);
      checkJsonText(input, encoded.length, DEPTH);
      assert.throws(() => checkJsonText(input, encoded.length - 1, DEPTH), exceeds("maxRequestBytes", encoded.length - 1));
    }
  }
  assert.throws(() => checkJsonText("x".repeat(500), 10, DEPTH, "maxArchiveLineBytes"), exceeds("maxArchiveLineBytes", 10));
});

test("JSON text depth ignores brackets in strings and stops before a parser would recurse", () => {
  for (const depth of [1, 2, 64]) {
    for (const encode of [(text) => text, Buffer.from]) {
      checkJsonText(encode(JSON.stringify(nested(depth))), CAP, depth);
      assert.throws(() => checkJsonText(encode(JSON.stringify(nested(depth + 1))), CAP, depth), exceeds("maxDepth", depth));
    }
  }
  for (const value of ["[[[[{{{{", '"[[[', "\\", '\\"[[[', '\\\\"[[[', "€[[[😂{{{"]) {
    const text = JSON.stringify([value, { [value]: value }]);
    checkJsonText(text, CAP, 2);
    checkJsonText(Buffer.from(text), CAP, 2);
    assert.throws(() => checkJsonText(text, CAP, 1), exceeds("maxDepth", 1));
  }
  checkJsonText("[[],[],{},[]]", CAP, 2);
  // Job 2's decoder recurses once per level. Text this deep is refused here without parsing it; the
  // decoder is deliberately not run on it, since overflowing a stack is not safe to do on every host.
  const deep = "[".repeat(100_000) + "]".repeat(100_000);
  assert.throws(() => checkJsonText(deep, CAP, DEPTH), exceeds("maxDepth", DEPTH));
  assert.throws(() => checkJsonText(Buffer.from(deep), CAP, DEPTH), exceeds("maxDepth", DEPTH));
  // What passes the default depth check is decoded without trouble.
  const allowed = "[".repeat(DEPTH) + "]".repeat(DEPTH);
  checkJsonText(allowed, CAP, DEPTH);
  assert.deepEqual(decodeRecordJson(allowed), JSON.parse(allowed));
});

test("record sets are bounded before Job 2 validates and sorts them", () => {
  const artifact = JSON.parse(readFileSync(new URL("fixtures/canonical/artifact/valid/minimal.json", root), "utf8"));
  const set = (n) => Array.from({ length: n }, (_, i) => ({
    ...artifact, artifactId: "a" + i, revisionId: `urn:tessera:revision:${String(i).padStart(8, "0")}-0000-4000-8000-000000000003`,
  }));
  const limits = resolveLimits({ maxValidationRecords: 3 });
  for (const n of [2, 3]) {
    checkValidationRecords(set(n), limits);
    assert.equal(validateRecordSet(set(n)).valid, true);
  }
  assert.throws(() => checkValidationRecords(set(4), limits), exceeds("maxValidationRecords", 3));
  assert.throws(() => checkValidationRecords(untouchable(Array(9).fill(0), ["length"]), limits), exceeds("maxValidationRecords", 3, 9));

  checkValidationRecords(Array(4096).fill(artifact), DEFAULT_LIMITS);
  assert.throws(() => checkValidationRecords(Array(4097).fill(artifact), DEFAULT_LIMITS), exceeds("maxValidationRecords", 4096));

  const bytes = size(artifact);
  checkValidationRecords([artifact], resolveLimits({ maxRecordBytes: bytes }));
  assert.throws(() => checkValidationRecords([artifact], resolveLimits({ maxRecordBytes: bytes - 1 })), exceeds("maxRecordBytes", bytes - 1));
  for (const value of [null, {}, "abc", [,], [undefined]]) assert.throws(() => checkValidationRecords(value, DEFAULT_LIMITS), invalid);
});
