import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { PersistenceError } from "../dist/persistence/contracts.js";
import { canonicalBytes, canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { createOperations, requestDigest } from "../dist/persistence/operations.js";

const base = JSON.parse(readFileSync(new URL("../fixtures/canonical/artifact/valid/minimal.json", import.meta.url)));
const actor = { id: "editor" };
const grant = { id: "all", actorId: actor.id, actions: ["records.create", "records.revise"], recordTypes: "*" };
const scoped = { ...grant, id: "one", subjects: ["__proto__"] };
const other = { ...grant, id: "second", actorId: "another" };
const authorizer = createAuthorizer([grant, scoped, other]);
const clock = () => "2026-01-02T03:04:05.000Z";
const service = (store, limits) => createOperations({ store, authorizer, clock, limits });
const write = (api, request, options) => api.write(actor, grant, request, options);
const artifact = (n, artifactId = "__proto__", previous) => ({
  ...base, artifactId, revisionId: base.revisionId.slice(0, -1) + n,
  ...(previous ? { previousRevisionId: previous.revisionId } : {}),
});
const first = artifact(1);
const second = artifact(2, "other");
const request = (operationRef, ...records) => ({
  operationRef, records, type: records[0]?.previousRevisionId ? "records.revise" : "records.create",
  expectedHeads: Object.fromEntries(records.map(r => [r.artifactId, r.previousRevisionId ?? null])),
});
const create = request("begin", first);
const counts = store => store.read(reader => reader.counts());
const history = store => store.read(reader => reader.listEvents(0, 100));

test("opaque keys, ordered receipt, minimal history, normalized digest and replay after revision", async () => {
  const store = createMemoryStore();
  const api = service(store);
  const batch = request("batch", first, second);
  const result = await write(api, batch);
  assert.equal(result.status, "succeeded");
  assert.equal(result.replayed, false);
  const { receipt } = result;
  assert.deepEqual(receipt.events, { first: 1, last: 2 });
  assert.equal(receipt.requestDigest, canonicalDigest({ actorId: actor.id, request: { ...batch, evidenceRef: null } }));
  assert.equal(receipt.requestDigest, requestDigest(actor.id, batch));
  const next = artifact(3, first.artifactId, first);
  const change = { ...request("update", next), evidenceRef: "urn:proof:3" };
  const revised = await write(api, change);
  assert.equal(revised.status, "succeeded");
  assert.deepEqual(await history(store), [first, second, next].map((record, i) => ({
    sequence: i + 1, operationRef: i === 2 ? "update" : "batch", actorId: actor.id, capabilityId: grant.id,
    type: i === 2 ? "record.revised" : "record.created", at: clock(), outcome: "succeeded",
    target: { subjectId: record.artifactId, revisionId: record.revisionId, recordType: "artifact",
      previousRevisionId: record.previousRevisionId ?? null },
    evidenceRef: i === 2 ? change.evidenceRef : null,
  })));
  const restarted = service(store);
  const reordered = { evidenceRef: null, ...batch, expectedHeads: { other: null, ["__proto__"]: null } };
  assert.deepEqual(await write(restarted, reordered), { ...result, replayed: true });
  assert.deepEqual(await restarted.status("batch"), { status: "succeeded", receipt });
  for (const changed of [request("batch", second, first), { ...batch, evidenceRef: "urn:changed" }]) {
    assert.equal((await write(api, changed)).error.code, "operation-ref-reused");
  }
  assert.equal((await api.write({ id: other.actorId }, other, batch)).status, "conflict");
  assert.equal((await write(api, request("duplicate", first))).error.code, "revision-exists");
  assert.deepEqual(await counts(store), { revisions: 3, subjects: 2, events: 3, operations: 2 });
});

test("two services serialize competing branches, stale batch cannot move another head", async () => {
  const store = createMemoryStore();
  const api = service(store);
  await write(api, request("initial", first, second));
  const branches = [3, 4].map(n => artifact(n, first.artifactId, first));
  const results = await Promise.all(branches.map((r, i) => write(service(store), request("branch" + i, r))));
  assert.deepEqual(results.map(r => r.status).sort(), ["conflict", "succeeded"]);
  const winner = branches[results.findIndex(r => r.status === "succeeded")];
  const stale = await write(api, request("late", artifact(5, "other", second), artifact(6, first.artifactId, first)));
  assert.equal(stale.error.code, "stale-revision");
  assert.deepEqual(stale.error.details, { index: 1, expected: first.revisionId, actual: winner.revisionId });
  assert.equal((await store.read(r => r.head("other"))).revisionId, second.revisionId);
  assert.equal((await counts(store)).events, 3);
});

test("deny the entire batch before any storage access, including replay", async () => {
  const store = createMemoryStore();
  const batch = request("mixed", first, second);
  let calls = 0;
  const api = service({ ...store, transact(fn) { calls++; return store.transact(fn); } });
  for (const capability of [null, { ...grant }, scoped]) {
    assert.equal((await api.write(actor, capability, batch)).status, "denied");
  }
  assert.equal(calls, 0);
  assert.equal((await counts(store)).events, 0);
  assert.equal((await write(api, batch)).status, "succeeded");
  assert.equal((await api.write(actor, scoped, batch)).error.details.reason, "subject-out-of-scope");
  assert.equal(calls, 1);
});

test("reject malformed requests, duplicate identities and invalid predecessors before storage", async () => {
  const store = createMemoryStore();
  const api = service(store);
  for (const bad of [null, { ...create, operationRef: "!" }, { ...create, unexpected: 1 }, request("empty"),
    { ...create, expectedHeads: {} }, { ...create, evidenceRef: "bad" }, { ...create, type: "records.revise" },
    { ...create, expectedHeads: { ...create.expectedHeads, extra: null } },
    request("subject", first, artifact(2)), request("id", first, artifact(1, "other")),
    { ...request("wrong", artifact(4, first.artifactId, first)), expectedHeads: { ["__proto__"]: second.revisionId } },
  ]) {
    assert.equal((await write(api, bad)).error.code, "invalid-request");
  }
  const invalid = await write(api, { ...create, records: [{ ...first, revisionId: "bad" }] });
  assert.equal(invalid.error.code, "invalid-record");
  assert.ok(invalid.error.details.issues.some(issue => issue.path === "/records/0/revisionId"));
  assert.equal((await counts(store)).operations, 0);
});

test("exact UTF-8 request, record and count boundaries through write", async () => {
  const batch = request("size", first, artifact(2, "😀".repeat(10)));
  const limits = { maxRecordsPerOperation: 2, maxRequestBytes: canonicalBytes(batch).length,
    maxRecordBytes: canonicalBytes(batch.records[1]).length };
  const store = createMemoryStore();
  for (const limit of Object.keys(limits)) {
    const api = service(store, { ...limits, [limit]: limits[limit] - 1 });
    const result = await write(api, batch);
    assert.equal(result.error.code, "limit-exceeded");
    assert.equal(result.error.details.limit, limit);
  }
  assert.equal((await counts(store)).events, 0);
  assert.equal((await write(service(store, limits), batch)).status, "succeeded");
});

test("timeout and abort leave pending work intact and isolate caller mutations", async () => {
  for (const abort of [true, false]) {
    const store = createMemoryStore();
    const gate = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const api = service({ ...store, async transact(fn) {
      await gate.promise;
      const result = await store.transact(fn);
      finished.resolve();
      return result;
    } });
    const input = structuredClone(create);
    const controller = new AbortController();
    const writing = write(api, input, abort ? { signal: controller.signal } : { timeoutMs: 1 });
    input.records[0].artifactId = "changed";
    if (abort) controller.abort();
    assert.equal((await writing).status, "timeout");
    assert.equal((await api.status("begin")).status, "pending");
    assert.equal((await write(api, create)).status, "pending");
    assert.equal((await write(api, request("begin", second))).status, "conflict");
    assert.equal((await api.write(actor, null, create)).status, "denied");
    gate.resolve();
    await finished.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await api.status("begin")).status, "succeeded");
    assert.deepEqual((await store.read(r => r.revision(first.revisionId))).record, first);
  }
});

test("rollback after staged events and ledger preserves earlier history across service restart", async () => {
  const store = createMemoryStore();
  await write(service(store), create);
  const before = await history(store);
  for (const [status, error] of [["failed", new Error("sensitive")],
    ["unavailable", new PersistenceError("unavailable", "Disconnected")]]) {
    const api = service({ ...store, transact: fn => store.transact(async tx => {
      await fn(tx);
      throw error;
    }) });
    const result = await write(api, request("later", second));
    assert.equal(result.status, status);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
    assert.deepEqual(await service(store).status("later"), { status: "unknown" });
    assert.deepEqual(await history(store), before);
    assert.deepEqual(await counts(store), { revisions: 1, subjects: 1, operations: 1, events: 1 });
  }
  assert.equal((await write(service(store), request("later", second))).status, "succeeded");
});

test("lost commit response reconciles by receipt, missing effects report partial", async () => {
  const store = createMemoryStore();
  const api = service({ ...store, async transact(fn) {
    await store.transact(fn);
    throw new PersistenceError("unavailable", "Lost acknowledgement");
  } });
  const result = await write(api, create);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(await write(service(store), create), { ...result, replayed: true });
  assert.equal((await counts(store)).events, 1);
  for (const missing of [{ listEvents: async () => [] }, { existingRevisions: async () => new Set() }]) {
    const broken = service({ ...store, read: fn => store.read(reader => fn({ ...reader, ...missing })) });
    assert.equal((await broken.status("begin")).status, "partial");
  }
});

test("concurrent retries through separate services publish one receipt and one event", async () => {
  const store = createMemoryStore();
  const results = await Promise.all([write(service(store), create), write(service(store), create)]);
  assert.deepEqual(results.map(r => r.replayed).sort(), [false, true]);
  assert.deepEqual(results[0].receipt, results[1].receipt);
  assert.deepEqual(await counts(store), { revisions: 1, subjects: 1, operations: 1, events: 1 });
});

test("matching predecessor cannot change a subject's type, and changes have no predecessor", async () => {
  const model = JSON.parse(readFileSync(new URL("../fixtures/canonical/model/valid/minimal.json", import.meta.url)));
  const change = JSON.parse(readFileSync(new URL("../fixtures/canonical/change/valid/correction.json", import.meta.url)));
  const store = createMemoryStore();
  const api = service(store);
  const batch = { operationRef: "mixed-types", type: "records.create", records: [model, change],
    expectedHeads: { [model.modelId]: null, [change.changeId]: null } };
  assert.equal((await write(api, batch)).status, "succeeded");
  const collision = request("collision", artifact(4, model.modelId, model));
  assert.equal((await write(api, collision)).error.code, "stale-revision");
  const revise = { operationRef: "revise-change", type: "records.revise", records: [change],
    expectedHeads: { [change.changeId]: change.revisionId } };
  assert.equal((await write(api, revise)).error.code, "invalid-request");
  assert.equal((await counts(store)).events, 2);
});

test("grant expiry while queued prevents publication", async () => {
  const store = createMemoryStore();
  const expiring = { ...grant, expiresAt: "2026-01-02T03:04:06.000Z" };
  let now = clock();
  const api = createOperations({
    store: { ...store, transact(fn) { now = expiring.expiresAt; return store.transact(fn); } },
    authorizer: createAuthorizer([expiring]), clock: () => now,
  });
  assert.equal((await api.write(actor, expiring, create)).status, "denied");
  assert.equal((await counts(store)).revisions, 0);
});

test("size preflight rejects dynamic data and never calls request iterators", async () => {
  const store = createMemoryStore();
  const api = service(store, { maxRecordBytes: canonicalBytes(first).length });
  let calls = 0;
  const dynamic = new Proxy(first, {
    get(target, key) { calls++; return target[key]; },
  });
  const records = [first];
  records[Symbol.iterator] = function* () { calls++; };
  for (const list of [[dynamic], records]) {
    assert.equal((await write(api, { ...create, records: list })).error.code, "invalid-request");
  }
  assert.equal(calls, 0);
  assert.equal((await counts(store)).revisions, 0);
});

test("status and ambiguous commit reconciliation require consistent events and record bytes", async () => {
  for (const change of [{ actorId: "another" }, { evidenceRef: "urn:other" },
    { at: "2026-01-01T00:00:00.000Z" }, { outcome: "failed" }, null]) {
    const store = createMemoryStore();
    const api = service({ ...store,
      async transact(fn) {
        await store.transact(fn);
        throw new PersistenceError("unavailable", "Lost acknowledgement");
      },
      read: fn => store.read(reader => fn({
        ...reader,
        async listEvents(...args) {
          return (await reader.listEvents(...args)).map(event => ({ ...event, ...change }));
        },
        async listRevisions(...args) {
          return (await reader.listRevisions(...args)).map(row => change ? row : { ...row, record: second });
        },
      })),
    });
    assert.equal((await write(api, create)).status, "partial");
    assert.equal((await api.status("begin")).status, "partial");
    assert.equal((await counts(store)).events, 1);
  }
});
