import assert from "node:assert/strict";
import test from "node:test";
import { PersistenceError } from "../dist/persistence/contracts.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { dump, revisionRow, storeConformance, writeOne } from "./support/persistence/conformance.mjs";

storeConformance(test, { name: "memory store", open: async () => createMemoryStore() });

// The memory store keeps nothing across a restart. A wrapper whose close() only
// ends that handle exercises the reopen part of the suite that durable adapters run.
const handles = new WeakMap();
function handleOn(backing) {
  let closed = false;
  const guard = (method) => async (fn) => {
    if (closed) throw new PersistenceError("unavailable", "the handle is closed");
    return backing[method](fn);
  };
  const handle = { kind: backing.kind, read: guard("read"), transact: guard("transact"), close: async () => { closed = true; } };
  handles.set(handle, backing);
  return handle;
}
storeConformance(test, {
  name: "memory store behind a reopenable handle",
  open: async () => handleOn(createMemoryStore()),
  reopen: async (store) => { await store.close(); return handleOn(handles.get(store)); },
});

test("memory store: kind, and separate stores share nothing", async () => {
  const one = createMemoryStore();
  const two = createMemoryStore();
  assert.equal(one.kind, "memory");
  await one.transact((tx) => writeOne(tx));
  assert.equal((await two.read((r) => r.counts())).revisions, 0);
});

test("memory store: a read inside a transaction sees only committed state, and a commit completes during a read", async () => {
  const store = createMemoryStore();
  await store.read(async (before) => {
    await store.transact(async (tx) => {
      await writeOne(tx);
      assert.equal((await store.read((r) => r.counts())).revisions, 0);
    });
    assert.equal((await before.counts()).revisions, 0);
    assert.equal((await store.read((r) => r.counts())).revisions, 1);
  });
});

test("memory store: a transaction already queued at close still commits, and close waits for it", async () => {
  const store = createMemoryStore();
  let committed = false;
  const pending = store.transact(async (tx) => { await writeOne(tx); }).then(() => { committed = true; });
  await store.close();
  assert.equal(committed, true);
  await pending;
});

test("memory store: rows that are not JSON are integrity errors and leave nothing", async () => {
  const store = createMemoryStore();
  const cyclic = {};
  cyclic.self = cyclic;
  const values = [undefined, NaN, Infinity, 1n, () => 1, new Date(0), new Map(), "\ud800", cyclic, new Array(1)];
  for (const [index, value] of values.entries()) {
    const row = revisionRow(1);
    await assert.rejects(store.transact((tx) => tx.appendRevisions([{ ...row, record: { ...row.record, value } }])),
      { name: "PersistenceError", code: "integrity" }, `value ${index}`);
  }
  for (const row of [null, 1, []]) {
    await assert.rejects(store.transact((tx) => tx.appendEvents([row])), { code: "integrity" });
  }
  assert.deepEqual((await store.read(dump)).counts, { revisions: 0, subjects: 0, operations: 0, events: 0 });
});

test("memory store: the digest is taken over the RFC 8785 form whatever the member order", async () => {
  const store = createMemoryStore();
  const row = revisionRow(1, { extra: { b: [1e21, -0, "\u0001é"], a: { z: null, y: true } } });
  const reordered = Object.fromEntries(Object.entries(row.record).reverse());
  await store.transact((tx) => tx.appendRevisions([{ ...row, record: reordered }]));
  assert.deepEqual(await store.read((r) => r.revision(row.revisionId)), JSON.parse(JSON.stringify(row)));
});
