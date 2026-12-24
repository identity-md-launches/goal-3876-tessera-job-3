import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ARCHIVE_FILES, canonicalBytes, createArchiveService, createAuthorizer, createMemoryStore,
  createOperations, openPostgresStore, readArchive, readArchiveDir, requestDigest, writeArchiveDir,
} from "../dist/persistence/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const fixture = JSON.parse(await readFile(new URL("../fixtures/canonical/artifact/valid/minimal.json", import.meta.url)));
const subjects = ["__proto__", "a\u0000😀"];
const actor = { id: "editor" };
const edit = { id: "edit", actorId: actor.id, recordTypes: ["artifact"], subjects,
  actions: ["records.create", "records.revise"] };
const backup = { id: "backup", actorId: actor.id, recordTypes: "*", actions: ["archive.export", "archive.import"] };
const clock = () => "2026-03-01T10:00:00.000Z";
const authorizer = createAuthorizer([edit, backup]);
const operations = store => createOperations({ store, authorizer, clock });
const archives = store => createArchiveService({ store, authorizer, clock });
const write = (api, request) => api.write(actor, edit, request);
const counts = store => store.read(reader => reader.counts());
const empty = { subjects: 0, revisions: 0, operations: 0, events: 0 };
const complete = { subjects: 2, revisions: 3, operations: 2, events: 3 };

function artifact(n, previous) {
  return { ...fixture, artifactId: previous?.artifactId ?? subjects[n - 1],
    revisionId: fixture.revisionId.slice(0, -1) + n,
    ...(previous && { previousRevisionId: previous.revisionId }) };
}
const records = [artifact(1), artifact(2)];
const initial = { operationRef: "create", type: "records.create", records,
  expectedHeads: Object.fromEntries(subjects.map(id => [id, null])) };
const branches = [3, 4].map(n => ({
  operationRef: "revision-" + n, type: "records.revise", records: [artifact(n, records[0])],
  expectedHeads: { [subjects[0]]: records[0].revisionId }, evidenceRef: "urn:review:" + n,
}));

// Run all writes in the real transaction, then fail before control returns to COMMIT.
function interrupt(store, observation) {
  return { ...store, transact: fn => store.transact(async tx => {
    await fn(tx);
    observation.staged = await tx.counts();
    throw new Error("interrupted before commit");
  }) };
}

async function exportFrom(store) {
  const result = await archives(store).exportArchive(actor, backup);
  assert.equal(result.status, "succeeded");
  return result.archive;
}

test("authorized writes, recovery and portable history through the public API", async t => {
  const root = await mkdtemp(join(tmpdir(), "tessera-integration-"));
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await rm(root, { recursive: true, force: true });
  });
  async function disk(name, migrate = true) {
    const client = await openPglite(join(root, name));
    clients.push(client);
    return openPostgresStore({ client, ownsClient: true, migrate });
  }

  const store = await disk("source");
  const api = operations(store);
  assert.equal((await api.write(actor, { ...edit }, initial)).status, "denied");
  assert.equal((await archives(store).exportArchive(actor, edit)).status, "denied");
  assert.deepEqual(await counts(store), empty);

  // Independent services bypass the local pending map. Either may win.
  const pair = await Promise.all([write(api, initial), write(operations(store), { ...initial, evidenceRef: null })]);
  assert.deepEqual(pair.map(r => r.status), ["succeeded", "succeeded"]);
  assert.deepEqual(pair.map(r => r.replayed).sort(), [false, true]);
  const { receipt } = pair[0];
  assert.deepEqual(pair[1].receipt, receipt);
  assert.equal(receipt.requestDigest, requestDigest(actor.id, initial));
  const writeFailure = {};
  assert.equal((await write(operations(interrupt(store, writeFailure)), branches[0])).status, "failed");
  assert.deepEqual(writeFailure.staged, complete);
  await store.close();
  assert.equal((await write(api, initial)).status, "unavailable");

  const reopened = await disk("source", false);
  const resumed = operations(reopened);
  assert.deepEqual(await counts(reopened), { ...complete, revisions: 2, events: 2, operations: 1 });
  assert.deepEqual(await resumed.status(branches[0].operationRef), { status: "unknown" });
  assert.deepEqual(await resumed.status(initial.operationRef), { status: "succeeded", receipt });
  assert.deepEqual(await write(resumed, initial), { ...pair[0], replayed: true });
  const changed = await write(resumed, { ...initial, evidenceRef: "urn:changed" });
  assert.equal(changed.error.code, "operation-ref-reused");

  const race = await Promise.all(branches.map(request => write(operations(reopened), request)));
  assert.deepEqual(race.map(r => r.status).sort(), ["conflict", "succeeded"]);
  assert.equal(race.find(r => r.status === "conflict").error.code, "stale-revision");
  const index = race.findIndex(r => r.status === "succeeded");
  const winner = branches[index];
  const history = await reopened.read(async reader => {
    assert.deepEqual(await reader.counts(), complete);
    assert.equal((await reader.head(subjects[0])).revisionId, winner.records[0].revisionId);
    return reader.listEvents(0, 10);
  });
  assert.deepEqual(history, [...receipt.revisions, ...race[index].receipt.revisions].map((target, i) => ({
    sequence: i + 1, actorId: actor.id, capabilityId: edit.id, target, at: clock(), outcome: "succeeded",
    operationRef: i < 2 ? initial.operationRef : winner.operationRef,
    type: i < 2 ? "record.created" : "record.revised", evidenceRef: i < 2 ? null : winner.evidenceRef,
  })));
  const archive = await exportFrom(reopened);
  await reopened.close();

  const dir = await mkdtemp(join(root, "export-"));
  await writeArchiveDir(dir, archive);
  const offline = await readArchiveDir(dir);
  assert.deepEqual(offline, archive);
  assert.deepEqual(canonicalBytes(readArchive(offline).events), canonicalBytes(history));

  const memory = createMemoryStore();
  assert.equal((await archives(memory).importArchive(actor, backup, offline)).status, "succeeded");
  const portable = await exportFrom(memory);
  assert.deepEqual(portable, archive);
  await memory.close();

  const target = await disk("restore");
  assert.equal((await archives(target).importArchive(actor, edit, portable)).status, "denied");
  const importFailure = {};
  const interrupted = archives(interrupt(target, importFailure));
  assert.equal((await interrupted.importArchive(actor, backup, portable)).status, "failed");
  assert.deepEqual(importFailure.staged, complete);
  assert.deepEqual(await counts(target), empty);
  await target.close();

  const restored = await disk("restore", false);
  assert.deepEqual(await counts(restored), empty);
  const restore = () => archives(restored).importArchive(actor, backup, portable);
  const imported = await restore();
  assert.equal(imported.status, "succeeded");
  assert.deepEqual({ ...imported.counts }, complete);
  assert.equal((await restore()).error.code, "store-not-empty");
  assert.deepEqual(await write(operations(restored), winner), { ...race[index], replayed: true });
  assert.deepEqual(await exportFrom(restored), archive);
  await restored.close();
});

test("write and archive use the same inclusive byte and count limits", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const limits = { maxRequestBytes: canonicalBytes(initial).length, maxRecordsPerOperation: 2,
    maxRecordBytes: Math.max(...records.map(r => canonicalBytes(r).length)) };
  const options = { store, authorizer, limits, clock };
  for (const name of Object.keys(limits)) {
    const smaller = { ...limits, [name]: limits[name] - 1 };
    const result = await write(createOperations({ ...options, limits: smaller }), initial);
    assert.equal(result.error.code, "limit-exceeded");
    assert.equal(result.error.details.limit, name);
  }
  assert.deepEqual(await counts(store), empty);
  assert.equal((await write(createOperations(options), initial)).status, "succeeded");
  const result = await createArchiveService(options).exportArchive(actor, backup);
  assert.equal(result.status, "succeeded");
  const parsed = readArchive(result.archive, limits);
  assert.deepEqual(parsed.manifest.files.map(f => f.name), ARCHIVE_FILES);
  assert.deepEqual(canonicalBytes(parsed.revisions.map(r => r.record)), canonicalBytes(records));
});
