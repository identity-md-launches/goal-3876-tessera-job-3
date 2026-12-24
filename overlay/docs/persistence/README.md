# Persistence

Use `src/persistence/index.ts` from TypeScript or `dist/persistence/index.js`
after building. The host owns the store, authenticates the actor outside this
module and issues capability handles. Give callers access to the operations
they need. Keep raw SQL, `Store.transact`, snapshot reads and status lookups
inside the trusted host. The storage port enforces structural integrity and
has no caller identity.

## Write and replay

Run this as an ES module from the Tessera root after building. It uses the
existing minimal artifact fixture and an ephemeral store.

```js
import { readFile } from "node:fs/promises";
import {
  createAuthorizer, createMemoryStore, createOperations, subjectIdOf,
} from "./dist/persistence/index.js";

const record = JSON.parse(await readFile("fixtures/canonical/artifact/valid/minimal.json", "utf8"));
const subject = subjectIdOf(record);
const actor = { id: "catalog-editor" };
const grant = {
  id: "edit-artifact", actorId: actor.id, actions: ["records.create", "records.revise"],
  recordTypes: ["artifact"], subjects: [subject],
};
const authorizer = createAuthorizer([grant]);
const store = createMemoryStore();
try {
  const ops = createOperations({ store, authorizer });
  const request = {
    operationRef: "catalog-add-1", type: "records.create",
    records: [record], expectedHeads: { [subject]: null },
  };
  const result = await ops.write(actor, grant, request);
  if (result.status !== "succeeded") throw new Error(result.error.code);
  const retry = await ops.write(actor, grant, request);
  console.log(retry.replayed, await ops.status(request.operationRef));
  console.log(await store.read(reader => reader.listEvents(0, 100)));
} finally {
  await store.close();
}
```

Pass the original, unchanged grant object. A copied object or a grant sent as
JSON is denied. Grants default to no access when absent. Scope each grant by
actor, actions, record types, optional subject list and optional UTC instants
`notBefore` (inclusive) and `expiresAt` (exclusive). Reconfigure grants on
restart. Every target must be authorized, including on replay. Writes and restores
check grants again when the serialized transaction starts, including on retries.
For writes this second check supplies the event timestamp. Use plain JSON data
for requests. Dynamic proxies are rejected during size checks.

The history
contains actor and grant IDs, target identifiers, operation reference, event
type, time, outcome and optional evidence URI. Keep identifiers and evidence
references free of secrets, signed links and personal data.

Use one record per subject. To revise, supply a new operation reference,
`type: "records.revise"`, a fresh revision ID and the same prior revision ID
in both `previousRevisionId` and `expectedHeads[subject]`. The entire batch
commits together. Only successful operations reserve references. Reuse the
same reference and request for retries. The digest covers actor ID and JCS
request with missing evidence normalized to null. Record order matters.
Changed requests, duplicate revisions and stale heads return `conflict`.

An identical in-flight request on the same service returns `pending`. A
`timeout` (default 30 seconds, also used for abort) ends the wait and can
still be followed by a commit. Use `status(ref)` and retry with the same
reference. `unknown` means no visible receipt or local pending work.
`partial` signals missing or inconsistent stored effects and warrants investigation.
Status and replay read the operation's records and events to verify the receipt
and recompute the request digest. Their cost scales with the original batch.
`invalid`, `denied`, `unavailable` and `failed` distinguish input, permission,
storage availability and execution errors. Inspect `error.code` on a
non-successful write. Snapshot and status reads can throw `PersistenceError`.

## Durable store

Replace the memory store with `await openPostgresStore({ client, ownsClient: true })`.
Supply a `SqlClient` whose transaction callback uses one connection and rolls
back on throw. The offline tests use vendored PGlite, PostgreSQL compiled
to WebAssembly. See `test/support/persistence/pglite.mjs` for the wrapper.
Use a directory for persistence, close before reopening it and share one
client for overlapping operations. The default `ownsClient: false` leaves
client shutdown to the host.

Opening applies ordered migrations under a transaction advisory lock, recording
each version, name and SQL digest in the same transaction. Use `migrate: false`
to require an up-to-date database. Writers acquire the exclusive lock on
`tessera_lock` before reading under read committed isolation. Readers use one
read-only repeatable read snapshot per callback. Keep callbacks free of
external effects because serialization failures and deadlocks may retry
(default three retries). History pages use an exclusive sequence cursor.

## Backup and restore

Issue a separate grant with `recordTypes: "*"`, no subject restriction and
the required `archive.export` or `archive.import` action. A restore grant
allows restoring all recorded identities and history. Only accept archives
from trusted sources. SHA-256 detects changes relative to the manifest and
does not authenticate its origin.

1. Create a service with `createArchiveService({ store, authorizer, limits })`.
   Call `await service.exportArchive(actor, grant)` and check for `succeeded`.
2. Call `await writeArchiveDir(emptyDirectory, result.archive)`. The default
   files are `manifest.json`, `revisions.jsonl`, `operations.jsonl` and
   `events.jsonl`. Preserve the exact UTF-8 bytes, including final newlines.
3. Without a database, use `const archive = await readArchiveDir(directory)`
   and `readArchive(archive, limits)` to verify and inspect the contents.
4. On an empty destination call `await service.importArchive(actor, grant, archive)`.
   Check the returned status. Import verifies the archive and restores all rows
   in one transaction without adding events. A nonempty store returns a conflict.

Use compatible [limits](limits.md) for writes, export and restore. Check raw
input with `checkJsonText` before parsing. Services validate individual records
and predecessor links. Use `checkValidationRecords` before invoking Job 2's
separate record-set validator. Archives are materialized in memory, so bound
total backup size at the host before loading files.
