import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { id, sample } from "./support/canonical/index.mjs";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { ARCHIVE_FILES, PersistenceError, maxArchiveLineBytes } from "../dist/persistence/contracts.js";
import { createArchiveService, readArchive, readArchiveDir, writeArchiveDir } from "../dist/persistence/export.js";
import { canonicalDigest, canonicalize } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";

const [REV, OPS, EVT] = ARCHIVE_FILES;
const clock = () => "2026-03-01T10:00:00.000Z";
const actor = { id: "operator" };
const grant = { actorId: actor.id, id: "backup", recordTypes: "*",
  actions: ["archive.import", "archive.export", "records.create", "records.revise"] };
const authorizer = createAuthorizer([grant]);
const service = (store, limits) => createArchiveService({ store, authorizer, clock, limits });
const digest = text => createHash("sha256").update(text).digest("hex");
const size = value => Buffer.byteLength(canonicalize(value));
const empty = { revisions: 0, subjects: 0, operations: 0, events: 0 };
const counts = store => store.read(reader => reader.counts());

function requests() {
  const first = { ...sample("artifact"), artifactId: "__proto__", byteLength: Number.MAX_SAFE_INTEGER };
  const second = { ...first, artifactId: "a\0🪡e\u0301\n\u2028", revisionId: id("revision", 4), byteLength: 0 };
  const revised = { ...first, revisionId: id("revision", 5), previousRevisionId: first.revisionId };
  return [
    { operationRef: "batch.1", type: "records.create", records: [first, second],
      expectedHeads: { [first.artifactId]: null, [second.artifactId]: null } },
    { operationRef: "batch.2", type: "records.revise", records: [revised],
      expectedHeads: { [first.artifactId]: first.revisionId }, evidenceRef: "urn:proof:2" },
  ];
}

// Seed through the store port so the archive suite runs independently of the write service.
async function seed() {
  const store = createMemoryStore();
  await store.transact(async tx => {
    let sequence = 0;
    for (const [index, request] of requests().entries()) {
      const { operationRef, type, evidenceRef = null } = request;
      const metadata = { operationRef, actorId: actor.id, capabilityId: grant.id };
      const revisions = request.records.map(record => ({
        recordType: record.recordType, subjectId: record.artifactId,
        revisionId: record.revisionId, previousRevisionId: record.previousRevisionId ?? null,
      }));
      const first = sequence + 1;
      await tx.appendRevisions(request.records.map((record, i) => ({
        ...revisions[i], sequence: ++sequence, operationRef, sha256: canonicalDigest(record), record,
      })));
      await tx.appendEvents(revisions.map((target, i) => ({
        ...metadata, sequence: first + i, target, type: index ? "record.revised" : "record.created",
        outcome: "succeeded", at: clock(), evidenceRef,
      })));
      await tx.appendOperation({
        ...metadata, type, sequence: index + 1, revisions, events: { first, last: sequence }, committedAt: clock(),
        requestDigest: canonicalDigest({ actorId: actor.id, request: { ...request, evidenceRef } }),
      });
    }
  });
  return store;
}

async function dump(store, limits) {
  const result = await service(store, limits).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  assert.equal(result.archive.manifest, canonicalize(result.manifest) + "\n");
  return result.archive;
}
const restore = (store, archive, limits) => service(store, limits).importArchive(actor, grant, archive);

test("archive: empty tables are zero bytes and use the SHA-256 of empty input", async () => {
  const archive = await dump(createMemoryStore());
  for (const file of readArchive(archive).manifest.files) {
    assert.equal(archive.files[file.name], "");
    assert.deepEqual({ ...file }, { name: file.name, lines: 0, bytes: 0, sha256: digest("") });
  }
  assert.equal((await restore(createMemoryStore(), archive)).status, "succeeded");
});

test("archive: one paged snapshot, exact bytes, independent read, replay metadata and head recovery", async () => {
  const store = await seed();
  let snapshots = 0;
  const archive = await dump({
    read: fn => store.read(reader => {
      snapshots++;
      return fn({
        counts: () => reader.counts(),
        ...Object.fromEntries(["listOperations", "listEvents", "listRevisions"].map(method =>
          [method, after => reader[method](after, 1)])),
      });
    }),
  });
  assert.equal(snapshots, 1);
  await store.close();
  const { manifest, revisions, operations, events } = readArchive(archive);
  assert.deepEqual({ ...manifest.counts }, { revisions: 3, subjects: 2, operations: 2, events: 3 });
  for (const entry of manifest.files) {
    const text = archive.files[entry.name];
    assert.equal(entry.bytes, Buffer.byteLength(text));
    assert.equal(entry.sha256, digest(text));
    assert.ok(text.endsWith("\n"));
  }
  assert.equal(revisions[1].subjectId, requests()[0].records[1].artifactId);
  assert.equal(revisions[0].record.byteLength, Number.MAX_SAFE_INTEGER);
  assert.equal(events[2].evidenceRef, "urn:proof:2");
  const target = createMemoryStore();
  assert.equal((await restore(target, archive)).status, "succeeded");
  await target.read(async reader => {
    assert.equal((await reader.head("__proto__")).revisionId, revisions[2].revisionId);
    for (const entry of operations) {
      assert.equal(canonicalize(await reader.operation(entry.operationRef)), canonicalize(entry));
    }
  });
  assert.deepEqual(await dump(target), archive);
});

test("archive: authorization precedes parsing, reading and writing", async () => {
  const scoped = { ...grant, id: "scoped", subjects: ["__proto__"] };
  const typed = { ...grant, id: "typed", recordTypes: ["artifact"] };
  const other = { ...grant, id: "writer", actions: ["records.create"] };
  let calls = 0;
  const api = createArchiveService({
    store: { read() { calls++; }, transact() { calls++; } },
    authorizer: createAuthorizer([grant, scoped, typed, other]), clock,
  });
  for (const [who, cap] of [[actor, null], [null, grant], [actor, { ...grant }], [actor, scoped],
    [actor, typed], [actor, other], [{ id: "stranger" }, grant]]) {
    assert.equal((await api.exportArchive(who, cap)).status, "denied");
    assert.equal((await api.importArchive(who, cap, null)).status, "denied");
  }
  assert.equal(calls, 0);
});

test("archive: export and restore grants are independent", async () => {
  const exporter = { ...grant, id: "reader", actions: ["archive.export"] };
  const importer = { ...grant, id: "restorer", actions: ["archive.import"] };
  const auth = createAuthorizer([exporter, importer]);
  const source = createArchiveService({ store: await seed(), authorizer: auth, clock });
  const target = createArchiveService({ store: createMemoryStore(), authorizer: auth, clock });
  assert.equal((await source.exportArchive(actor, importer)).status, "denied");
  const { archive } = await source.exportArchive(actor, exporter);
  assert.equal((await target.importArchive(actor, exporter, archive)).status, "denied");
  assert.equal((await target.importArchive(actor, importer, archive)).status, "succeeded");
});

test("archive: mid-restore failure rolls back, racing restores check emptiness under lock", async () => {
  const store = createMemoryStore();
  const archive = await dump(await seed());
  let injected = false;
  const broken = {
    transact: fn => store.transact(tx => fn({
      ...tx, async appendOperation(row) {
        await tx.appendOperation(row);
        injected = true;
        throw new Error("private diagnostic");
      },
    })),
  };
  const result = await restore(broken, archive);
  assert.ok(injected);
  assert.equal(result.status, "failed");
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  assert.deepEqual(await counts(store), empty);
  const race = await Promise.all([restore(store, archive), restore(store, archive)]);
  assert.deepEqual(race.map(r => r.status).sort(), ["conflict", "succeeded"]);
  assert.equal(race.find(r => r.error).error.code, "store-not-empty");
  assert.deepEqual(await dump(store), archive);
  await store.close();
  assert.equal((await restore(store, archive)).status, "unavailable");
});

function replace(archive, name, text) {
  const manifest = JSON.parse(archive.manifest);
  const entry = manifest.files.find(file => file.name === name);
  entry.bytes = Buffer.byteLength(text);
  entry.sha256 = digest(text);
  return { files: { ...archive.files, [name]: text }, manifest: canonicalize(manifest) + "\n" };
}

function edit(archive, name, change) {
  const rows = archive.files[name].trimEnd().split("\n").map(line => JSON.parse(line));
  change(rows);
  return replace(archive, name, rows.map(row => canonicalize(row) + "\n").join(""));
}

test("archive: strict manifest, digest, files, canonical lines and LF framing", async () => {
  const archive = await dump(await seed());
  const reject = input => assert.throws(() => readArchive(input), { code: "archive-invalid" });
  for (const mutate of [
    m => m.version++, m => m.format = "unknown", m => m.extra = true, m => m.counts.subjects--,
    m => m.files.reverse(), m => m.files[0].lines++, m => m.files[1].bytes++, m => m.files[2].sha256 = "0".repeat(64),
  ]) {
    const m = JSON.parse(archive.manifest);
    mutate(m);
    reject({ ...archive, manifest: canonicalize(m) + "\n" });
  }
  reject({ ...archive, manifest: archive.manifest.trim() });
  reject({ ...archive, manifest: "\ufeff" + archive.manifest });
  const missing = structuredClone(archive);
  delete missing.files[OPS];
  reject(missing);
  const corrupt = structuredClone(archive);
  corrupt.files[REV] = corrupt.files[REV].replace("batch.1", "batch.9");
  reject(corrupt);
  const text = archive.files[REV];
  for (const bad of [text.trimEnd(), text + "\n", "\n" + text, " " + text, text.replace("\n", "\r\n"),
    "\ufeff" + text, text.replace("{", '{"sequence":1,'), text.replace("🪡", "\ud800"), text.slice(1)]) {
    reject(replace(archive, REV, bad));
  }
  const store = createMemoryStore();
  assert.equal((await restore(store, corrupt)).error.code, "archive-invalid");
  assert.deepEqual(await counts(store), empty);
});

test("archive: even rehashed files cannot break schema, chains, event coverage or replay", async () => {
  const archive = await dump(await seed());
  for (const [file, mutate] of [
    [REV, rows => rows.reverse()], [REV, rows => rows[0].sequence++],
    [REV, rows => rows[0].subjectId = "wrong"], [REV, rows => rows[0].sha256 = "0".repeat(64)],
    [REV, ([row]) => { row.record.byteLength = -1; row.sha256 = canonicalDigest(row.record); }],
    [REV, ([a, b]) => { b.revisionId = b.record.revisionId = a.revisionId; b.sha256 = canonicalDigest(b.record); }],
    [REV, ([, b, c]) => {
      c.previousRevisionId = c.record.previousRevisionId = b.revisionId;
      c.sha256 = canonicalDigest(c.record);
    }],
    [OPS, ([a, b]) => b.operationRef = a.operationRef], [OPS, ([a]) => a.events.last--],
    [OPS, ([a]) => a.requestDigest = "0".repeat(64)], [OPS, ([a]) => a.revisions.reverse()],
    [OPS, ([a]) => a.committedAt = "2026-02-31T00:00:00.000Z"], [OPS, ([a]) => a.type = "toString"],
    [EVT, ([a]) => a.target.subjectId = "wrong"], [EVT, ([a]) => a.outcome = "failed"],
    [EVT, ([a]) => a.capability = grant], [EVT, ([a]) => a.actorId = "other"],
    [EVT, rows => rows[2].evidenceRef = "urn:proof:changed"],
  ]) {
    assert.throws(() => readArchive(edit(archive, file, mutate)), { code: "archive-invalid" }, String(mutate));
  }
});

test("archive: exact configured limits round trip, one less fails and oversized text fails before parsing", async () => {
  const limits = {
    maxRequestBytes: Math.max(...requests().map(size)),
    maxRecordsPerOperation: 2,
    maxRecordBytes: Math.max(...requests().flatMap(r => r.records.map(size))),
    maxDepth: 5,
  };
  const archive = await dump(await seed(), limits);
  const store = createMemoryStore();
  assert.equal((await restore(store, archive, limits)).status, "succeeded");
  assert.deepEqual(await dump(store, limits), archive);
  for (const key of Object.keys(limits)) {
    assert.throws(() => readArchive(archive, { ...limits, [key]: limits[key] - 1 }),
      error => error instanceof PersistenceError && error.code === "limit-exceeded" && error.details.limit === key, key);
  }
  const cap = maxArchiveLineBytes(limits);
  assert.throws(() => readArchive(replace(archive, REV, "x".repeat(cap + 1)), limits),
    { code: "limit-exceeded" });
  for (const delta of [0, 1]) {
    const bad = replace(archive, REV, "é" + "x".repeat(cap - 2 + delta) + "\n");
    assert.throws(() => readArchive(bad, limits), { code: delta ? "limit-exceeded" : "archive-invalid" });
  }
  assert.throws(() => readArchive(replace(archive, REV, "[".repeat(2000) + "\n"), limits),
    { code: "limit-exceeded" });
});

for (const layout of ["revisions", "records"]) {
  test(`archive: ${layout} directory preserves bytes and refuses malformed files and overwrite`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "archive-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const archive = await dump(await seed());
    await writeArchiveDir(dir, archive, layout);
    const names = layout === "records" ? ["records.jsonl", OPS, "history.jsonl"] : ARCHIVE_FILES;
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.files.map(f => f.name), names);
    for (const entry of manifest.files) {
      assert.equal(digest(await readFile(join(dir, entry.name))), entry.sha256);
    }
    await assert.rejects(writeArchiveDir(dir, archive), { code: "archive-invalid" });
    assert.deepEqual(await readArchiveDir(dir), archive);
    const file = join(dir, OPS);
    await writeFile(file, "\ufeff" + archive.files[OPS]);
    const bom = await readArchiveDir(dir);
    assert.ok(bom.files[OPS].startsWith("\ufeff"));
    assert.throws(() => readArchive(bom), { code: "archive-invalid" });
    await writeFile(file, Uint8Array.of(0xc0, 0x80));
    await assert.rejects(readArchiveDir(dir), { code: "archive-invalid" });
    await writeFile(file, archive.files[OPS]);
    await writeFile(join(dir, "extra"), "");
    await assert.rejects(readArchiveDir(dir), { code: "archive-invalid" });
  });
}

// Sibling targets land independently. Exercise them as soon as they are built.
if (existsSync(new URL("../dist/persistence/operations.js", import.meta.url))) {
  test("archive: restored receipts replay through the operations service", async () => {
    const { createOperations } = await import("../dist/persistence/operations.js");
    const source = createMemoryStore();
    const target = createMemoryStore();
    const ops = store => createOperations({ store, clock, authorizer });
    const writer = ops(source);
    const original = [];
    for (const request of requests()) {
      const result = await writer.write(actor, grant, request);
      assert.equal(result.status, "succeeded");
      original.push(result.receipt);
    }
    const archive = await dump(source);
    assert.equal((await restore(target, archive)).status, "succeeded");
    const restored = ops(target);
    for (const [i, request] of requests().entries()) {
      const result = await restored.write(actor, grant, request);
      assert.equal(result.replayed, true);
      assert.deepEqual(result.receipt, original[i]);
    }
    assert.deepEqual(await dump(target), archive);
  });
}

if (existsSync(new URL("../dist/persistence/postgres/index.js", import.meta.url))) {
  test("archive: memory to PGlite to memory preserves exact bytes", async t => {
    const { openPostgresStore } = await import("../dist/persistence/postgres/index.js");
    const { openPglite } = await import("./support/persistence/pglite.mjs");
    const pg = await openPostgresStore({ client: await openPglite(), ownsClient: true });
    t.after(() => pg.close());
    const archive = await dump(await seed());
    assert.equal((await restore(pg, archive)).status, "succeeded");
    const exported = await dump(pg);
    assert.deepEqual(exported, archive);
    const target = createMemoryStore();
    assert.equal((await restore(target, exported)).status, "succeeded");
    assert.deepEqual(await dump(target), archive);
  });
}

test("archive: expired restore authority is checked again inside the transaction", async () => {
  const store = createMemoryStore();
  const expiring = { ...grant, expiresAt: "2026-03-01T10:00:01.000Z" };
  let now = clock();
  const api = createArchiveService({
    store: { ...store, transact(fn) { now = expiring.expiresAt; return store.transact(fn); } },
    authorizer: createAuthorizer([expiring]), clock: () => now,
  });
  const result = await api.importArchive(actor, expiring, await dump(await seed()));
  assert.equal(result.status, "denied");
  assert.deepEqual(await counts(store), empty);
});
