import assert from "node:assert/strict";
import test from "node:test";
import { canonicalBytes, canonicalDigest, canonicalize, parseCanonical, sha256Hex } from "../dist/persistence/jcs.js";
import { PersistenceError } from "../dist/persistence/contracts.js";

const rejected = (fn, code = "invalid-request") => assert.throws(fn, (error) => error instanceof PersistenceError && error.code === code);

test("RFC 8785 Appendix B number formatting and ECMAScript cutovers", () => {
  const cases = [
    [333333333.33333329, "333333333.3333333"], [1e30, "1e+30"], [4.50, "4.5"],
    [2e-3, "0.002"], [1e-27, "1e-27"], [-0, "0"], [1e21, "1e+21"],
    [1e20, "100000000000000000000"], [1e-6, "0.000001"], [1e-7, "1e-7"],
    [Number.MIN_VALUE, "5e-324"], [Number.MAX_VALUE, "1.7976931348623157e+308"],
  ];
  for (const [value, expected] of cases) assert.equal(canonicalize(value), expected);
});

test("sorts member names by UTF-16 code units without Unicode normalization", () => {
  const value = { "😂": 1, "\ue000": 2, "😀": 3, "e\u0301": 4, "é": 5 };
  assert.equal(canonicalize(value), '{"é":4,"é":5,"😀":3,"😂":1,"":2}');
  assert.equal(canonicalize({ "€": 1, "\r": 2, "\u0080": 3, "ö": 4, "דּ": 5, "😂": 6, "1": 7 }),
    '{"\\r":2,"1":7,"":3,"ö":4,"דּ":5,"€":1,"😂":6}');
});

test("escapes only required code points and keeps valid non-ASCII literal", () => {
  assert.equal(canonicalize("\b\t\n\f\r\"\\\u0000\u001f\u2028\u2029é"),
    '"\\b\\t\\n\\f\\r\\\"\\\\\\u0000\\u001f\u2028\u2029é"');
  rejected(() => canonicalize("\ud800"));
  rejected(() => canonicalize({ "\udc00": 1 }));
});

test("rejects values outside the JSON data model", () => {
  const cycle = {}; cycle.self = cycle;
  for (const value of [undefined, () => 1, Symbol("x"), 1n, NaN, Infinity, -Infinity, new Date(), new Map(), new Number(2), new Uint8Array([1]), cycle, [,]])
    rejected(() => canonicalize(value));
  rejected(() => canonicalize({ x: undefined }));
  rejected(() => canonicalize([undefined]));
  rejected(() => canonicalize(Object.create({ inherited: true })));
  rejected(() => canonicalize(Object.defineProperty({}, "x", { get() { throw new Error("must not run"); }, enumerable: true })));
});

test("canonical bytes and SHA-256 digest are stable", () => {
  assert.deepEqual([...canonicalBytes({ b: 2, a: 1 })], [...new TextEncoder().encode('{"a":1,"b":2}')]);
  assert.equal(sha256Hex("{}"), "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  assert.equal(canonicalDigest({}), sha256Hex("{}"));
});

test("parseCanonical round trips canonical JSON and rejects duplicate keys at every depth", () => {
  const text = '{"a":[null,true,0.000001,{"__proto__":"safe"}],"z":"😂"}';
  assert.equal(canonicalize(parseCanonical(text)), text);
  assert.equal(Object.getPrototypeOf(parseCanonical('{"__proto__":1}')), null);
  for (const input of ['{"a":1,"a":2}', '{"a":{"x":1,"x":2}}', '{"a":1, "b":2}', '{"n":1e0}', '"\\ud800"', '01', '[] trailing'])
    rejected(() => parseCanonical(input), "archive-invalid");
});
