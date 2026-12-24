import assert from "node:assert/strict";
import test from "node:test";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { MAX_CAPABILITY_SUBJECTS } from "../dist/persistence/contracts.js";

const at = "2026-01-01T00:00:00.000Z";
const end = "2026-01-01T00:00:00.001Z";
const model = { recordType: "model", subjectId: "a" };
const source = { recordType: "source", subjectId: "b" };
const grant = (overrides = {}) => ({
  id: "grant:1", actorId: "alice", actions: ["records.create"], recordTypes: ["model"], ...overrides,
});

function fixture(capability = grant(), grants = [capability]) {
  const { authorize } = createAuthorizer(grants);
  const check = (changes = {}) => authorize({
    actor: { id: "alice" }, capability, action: "records.create", targets: [model], at, ...changes,
  });
  function deny(reason, changes) {
    const result = check(changes);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, reason);
    assert.ok(result.message);
  }
  function allow(changes) {
    assert.deepEqual(check(changes), { allowed: true, actorId: "alice", capabilityId: "grant:1" });
  }
  return { allow, deny };
}

test("only configured handles work, even with identical grants from another issuer", () => {
  const cap = grant();
  const { allow, deny } = fixture(cap);
  allow();
  fixture(cap, []).deny("unknown-capability");
  fixture(grant()).deny("unknown-capability", { capability: cap });
  deny("unknown-capability", { capability: structuredClone(cap) });
  deny("unknown-capability", { capability: grant({ recordTypes: "*" }) });
  deny("unknown-capability", { capability: grant({ id: "other" }) });
  deny("no-actor", { actor: undefined, capability: undefined });
  deny("no-actor", { actor: { id: "bad id" } });
  deny("no-capability", { capability: null });
  deny("no-capability", { capability: undefined });
  deny("actor-mismatch", { actor: { id: "Alice" }, action: "records.revise" });
  deny("action-not-granted", { action: "records.revise" });
});

test("editing the configuration or nested grant lists cannot expand authority", () => {
  const cap = grant({ subjects: ["a"] });
  const grants = [cap];
  const { allow, deny } = fixture(cap, grants);
  grants[0] = grant({ recordTypes: "*" });
  deny("unknown-capability", { capability: grants[0] });
  allow();
  cap.subjects.push("b");
  deny("unknown-capability");
  cap.subjects.pop();
  cap.actions.push("records.revise");
  deny("unknown-capability", { action: "records.revise" });
  cap.actions.pop();
  cap.recordTypes.push("source");
  deny("unknown-capability");
  cap.actorId = "bob";
  deny("unknown-capability", { actor: { id: "bob" } });
});

for (const action of ["records.create", "records.revise"]) {
  test(`${action} checks all types before subject denials across a batch`, () => {
    const { allow, deny } = fixture(grant({
      actions: [action], recordTypes: ["model", "source"], subjects: ["a", "b"],
    }));
    allow({ action, targets: [model, source] });
    const wrong = { ...source, subjectId: "B" };
    deny("subject-out-of-scope", { action, targets: [model, wrong] });
    deny("type-out-of-scope", { action, targets: [wrong, { ...model, recordType: "artifact" }] });
    deny("malformed", { action, targets: [] });
    deny("action-not-granted", { action: "archive.export", targets: [] });
  });
}

for (const action of ["archive.import", "archive.export"]) {
  test(`${action} needs explicit unrestricted permission`, () => {
    const request = { action, targets: [] };
    const cap = grant({ actions: [action], recordTypes: "*" });
    const { allow, deny } = fixture(cap);
    allow(request);
    deny("action-not-granted", { ...request, action: action === "archive.import" ? "archive.export" : "archive.import" });
    deny("action-not-granted");
    deny("malformed", { action });
    fixture({ ...cap, subjects: ["a"] }).deny("subject-out-of-scope", request);
    fixture({ ...cap, recordTypes: ["model"] }).deny("type-out-of-scope", request);
  });
}

test("validity uses the supplied clock and a half-open interval", () => {
  const { allow, deny } = fixture(grant({ notBefore: at, expiresAt: end }));
  allow();
  deny("not-yet-valid", { at: "2025-12-31T23:59:59.999Z" });
  deny("expired", { at: end });
  deny("malformed", { at: "2026-02-30T00:00:00.000Z" });
});

test("malformed policy fails at configuration and is denied on presentation", () => {
  const { deny } = fixture();
  assert.throws(() => createAuthorizer([grant(), grant()]), TypeError);
  for (const invalid of [
    { id: "" }, { actorId: "?" }, { actions: [] }, { actions: ["records.delete"] },
    { actions: ["records.create", "records.create"] }, { recordTypes: [] },
    { recordTypes: ["model", "model"] }, { recordTypes: ["constructor"] },
    { subjects: [] }, { subjects: ["a", "a"] }, { subjects: ["\ud800"] },
    { subjects: undefined }, { subjects: [1] }, { extra: true },
    { notBefore: at, expiresAt: at }, { notBefore: end, expiresAt: at },
    { expiresAt: "2026-02-30T00:00:00.000Z" }, { notBefore: "today" },
  ]) {
    const capability = grant(invalid);
    assert.throws(() => createAuthorizer([capability]), TypeError);
    deny("malformed", { capability });
  }
});

test("subject limits, opaque identifiers and wildcard type checks", () => {
  const subjects = Array.from({ length: MAX_CAPABILITY_SUBJECTS }, (_, i) => String(i));
  subjects[0] = "__proto__\0😀";
  const { allow, deny } = fixture(grant({ subjects, recordTypes: "*" }));
  allow({ targets: [{ recordType: "artifact", subjectId: subjects[0] }] });
  deny("type-out-of-scope", { targets: [{ ...model, recordType: "constructor" }] });
  const huge = new Proxy(new Array(MAX_CAPABILITY_SUBJECTS + 1), {
    get(target, key) { assert.equal(key, "length"); return target.length; },
  });
  deny("malformed", { capability: grant({ subjects: huge }) });
});

test("unexpected runtime inputs fail closed without leaking exceptions", () => {
  const { authorize } = createAuthorizer([]);
  for (const request of [undefined, null, 1, { get actor() { throw Error(); } }]) {
    assert.equal(authorize(request).allowed, false);
  }
  const { deny } = fixture();
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  deny("no-actor", { actor: proxy });
  deny("malformed", { capability: proxy });
  deny("malformed", { targets: [proxy] });
  deny("malformed", { targets: new Array(1) });
  deny("malformed", { capability: { ...grant(), get actions() { throw Error(); } } });
});
