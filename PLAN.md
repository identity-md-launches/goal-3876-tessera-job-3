# Tessera Job 3 plan: persistence, authorization, operation history

Trunk-only file: not copied into Tessera. `overlay/` maps 1:1 onto the Tessera
root at `f330093cca937d8226359698998638a7eddebdf9` (verified: `git rev-parse HEAD`
of a fresh clone, and `tools/common.mjs` refuses any other base). So
`overlay/src/persistence/x.ts` is Tessera's `src/persistence/x.ts`, compiled by
the existing `tsconfig.json` (`src/**/*.ts`, strict, NodeNext) into
`dist/persistence/x.js`. Tests are `overlay/test/*.test.mjs`, run by
`node --test test/*.test.mjs` under the offline network guard, and import
compiled code from `../dist/persistence/*.js` (same as `test/docs.test.mjs`).

Baseline: `node tools/gate.mjs README.md` → assemble + `TESSERA_STRICT_RUNTIME=1 npm run check`
passed with **798 tests** (797 Job 1/Job 2 tests + `test/persistence-engine.test.mjs`).
Every target must keep all of them passing.

## The contract

`overlay/src/persistence/contracts.ts` (target `api`) is the single source of
shared types, constants and module API shapes. Other modules import from
`./contracts.js` and must not redefine those types. Each module's exports must
satisfy its `*Api` interface; `integrate` checks this with
`import * as m from "./m.js"; const _: MApi = m;` in `index.ts`. A module that
needs a contract change records it in its result notes for `repair` and does
not edit `contracts.ts` itself.

Shared rules every module follows:

- Imports use `.js` suffixes (NodeNext). Canonical record types and validators
  come from `../contracts/canonical/index.js`; no Job 1/Job 2 file is modified.
- No new dependencies. Only Node built-ins (`node:crypto`, `node:fs/promises`,
  `node:path`) in `src/`. `@electric-sql/pglite` (already vendored as a devDependency)
  is used by tests only; the postgres adapter takes an injected `SqlClient`.
- Errors that cross a module boundary are `PersistenceError(code, message, details?)`.
  `ERROR_STATUS` maps each code to exactly one status. `details` are JSON-safe and
  never contain record content, capability bodies or stack traces.
- Time comes only from an injected `Clock` (default `() => new Date().toISOString()`).
  Tests pass a fixed clock.
- Stored and exported JSON is always RFC 8785 text produced by `jcs.canonicalize`.

## Module APIs and rules

### jcs — `src/persistence/jcs.ts` (satisfies `JcsApi`)

```ts
export function canonicalize(value: unknown): string;
export function canonicalBytes(value: unknown): Uint8Array;
export function sha256Hex(data: string | Uint8Array): string;
export function canonicalDigest(value: unknown): string;
export function parseCanonical(text: string): JsonValue;
```

- RFC 8785: object members sorted by UTF-16 code units of their names; no
  whitespace; strings escaped exactly as `JSON.stringify` does (`\b \f \n \r \t \" \\`,
  other C0 controls as lowercase `\u00xx`, everything else literal, including
  U+2028/U+2029 and non-BMP characters); numbers as ECMAScript `Number#toString`
  (`-0` → `0`, `1e21` → `1e+21`, `1e-7` → `1e-7`, `0.000001` → `0.000001`).
- Throws `PersistenceError("invalid-request")` for: `undefined` (at any position,
  including object members and array items), functions, symbols, bigint,
  `NaN`/`±Infinity`, strings or member names with a lone surrogate, cyclic
  structures, and objects that are not plain (prototype not `Object.prototype` or
  `null`): `Date`, `Map`, class instances, boxed primitives, typed arrays. `toJSON`
  is never called. Sparse array holes are rejected.
- `parseCanonical(text)`: `JSON.parse`, reject duplicate member names at any depth,
  then require `canonicalize(parsed) === text`; otherwise
  `PersistenceError("archive-invalid")`.
- Tests (`test/persistence-jcs.test.mjs`): RFC 8785 Appendix B number samples,
  the RFC's sorting example (`€`, `\r`, `\u0080`, `ö`, `דּ`, `😂`, `1`...),
  surrogate-pair vs BMP ordering, lone surrogates rejected, `-0`, large/small
  exponents, nested empty objects/arrays, rejection list above, parse round-trip,
  duplicate keys rejected, and a digest of a fixed vector.

### limits — `src/persistence/limits.ts` (satisfies `LimitsApi`), doc `docs/persistence/limits.md`

```ts
export const DEFAULT_LIMITS: Limits; // frozen
export function resolveLimits(overrides?: Partial<Limits>): Limits;
export function measureCanonicalBytes(value: unknown, cap: number, maxDepth: number): number;
export function checkWriteRequest(request: unknown, limits: Limits): void;
export function checkRecordSize(record: unknown, limits: Limits): number;
```

| Limit | Default | Meaning |
|---|---|---|
| `maxRequestBytes` | 1 048 576 | UTF-8 bytes of the RFC 8785 form of the whole write request |
| `maxRecordsPerOperation` | 1 000 | records in one write; also the most `expectedHeads` entries |
| `maxRecordBytes` | 65 536 | UTF-8 bytes of one record's RFC 8785 form, as stored |
| `maxDepth` | 64 | array/object nesting; the top-level value is depth 1 |

- A value equal to the limit is accepted; limit + 1 is rejected. Tests cover
  exactly limit and limit + 1 for each, with small configured limits.
- `measureCanonicalBytes` returns exactly `canonicalBytes(value).length` when that
  is ≤ cap, else `cap + 1`, and stops walking as soon as the running total passes
  cap; depth beyond `maxDepth` throws `limit-exceeded` `{limit:"maxDepth"}`. It
  never sorts keys (length does not depend on order). Non-JSON values throw
  `invalid-request` like `canonicalize`.
- `checkWriteRequest` order (cheapest first, before any validation, sort, digest
  or store access): request is a plain object with an array `records` → else
  `invalid-request`; `records.length` ≤ `maxRecordsPerOperation` and number of
  `expectedHeads` keys ≤ `maxRecordsPerOperation`; then `measureCanonicalBytes(request,
  maxRequestBytes, maxDepth)`; then `checkRecordSize` per record.
- `limit-exceeded` details: `{ limit: LimitName, max: number, actual: number }`,
  where `actual` is `max + 1` when the walk stopped early.
- Import applies the same limits: see archive. An archive line may be longer than
  `maxRequestBytes`; its cap is `maxArchiveLineBytes(limits)` from `contracts.ts`.
- `resolveLimits` rejects unknown keys and values that are not positive safe integers
  (RangeError) and returns a frozen object.

### authz — `src/persistence/authz.ts` (satisfies `AuthzApi`)

```ts
export function createAuthorizer(grants: Grants): Authorizer;
```

- Capability shape: `{ id, actorId, actions, recordTypes, subjects?, notBefore?, expiresAt? }`
  (see `Capability`). `createAuthorizer` validates every grant (patterns,
  nonempty duplicate-free `actions`/`recordTypes`/`subjects`, at most
  `MAX_CAPABILITY_SUBJECTS` subjects, known actions and
  record types, ISO instants, `notBefore < expiresAt`, unique ids), deep-freezes
  a copy and throws `TypeError` otherwise. An empty grant list is valid and denies everything.
- `authorize` is pure, synchronous and never throws. Checks in this order, first
  failure wins: actor is an object with a valid `id` (`no-actor`); capability
  present (`no-capability`); capability well-formed (`malformed`; check list
  lengths before walking a list, and unknown keys are malformed); a grant with
  the same `id` exists **and** `canonicalize(grant) === canonicalize(capability)`
  (`unknown-capability`: a forged or edited capability is unknown);
  `capability.actorId === actor.id` (`actor-mismatch`); action in `actions`
  (`action-not-granted`); every target's type in scope (`type-out-of-scope`);
  every target's subject in `subjects` when present (`subject-out-of-scope`);
  `notBefore <= at` (`not-yet-valid`); `at < expiresAt` (`expired`).
- Archive actions (`archive.export`, `archive.import`) are called with no targets;
  a capability for them should use `recordTypes: "*"`, and `subjects` must be absent
  or the decision is `subject-out-of-scope`.
- Tests: deny-by-default (empty grants, missing actor, missing capability), each
  reason, forged capability with a widened scope, boundary instants for
  `notBefore`/`expiresAt`, and that no input makes `authorize` throw.

### memory-store — `src/persistence/memory-store.ts` (satisfies `MemoryStoreApi`)

```ts
export function createMemoryStore(): Store;
```

- Reference implementation of the `Store` port. State: revisions array, heads map,
  ledger array, events array, plus id indexes. Transactions are serialized by a
  promise-chain mutex. `transact` works on a staged copy (append-only arrays +
  copy-on-write maps) and publishes it only when `fn` resolves, so a throw leaves
  state unchanged. `read` runs against the last published state; a reader started
  before a commit keeps seeing the old state.
- Rows are stored as canonical text and parsed on read, so callers cannot mutate
  stored data through returned or passed objects.
- Structural checks (`PersistenceError("integrity")`): `sequence` must equal
  current count + 1 in order, `revisionId` unique, `sha256` must equal
  `canonicalDigest(record)`, event `target.revisionId` and every ledger
  `revisions[*].revisionId` must be stored (in this transaction or before),
  `operationRef` unique in the ledger.
- `close()` idempotent; afterwards `read`/`transact` reject with `unavailable`.
- Shared conformance suite: `test/support/persistence/conformance.mjs` exports
  `export function storeConformance(test, { name, open, reopen? })` where
  `open(): Promise<Store>` returns an empty store and `reopen(store): Promise<Store>`
  (optional, durable stores only) closes and reopens the same database. It covers:
  append/read round-trip, head movement, contiguous sequences, rollback on throw
  (nothing visible), integrity rejections, snapshot consistency during a concurrent
  commit, serialization of two concurrent transacts (no lost update), paging, close,
  opaque artifactIds (`"__proto__"`, U+0000, non-BMP text, 10 000 characters),
  and with `reopen` that everything survives a restart and a rolled-back transaction
  stays absent. `test/persistence-memory.test.mjs` runs it on the memory store.

### postgres — `src/persistence/postgres/index.ts` (satisfies `PostgresApi`)

```ts
export const MIGRATIONS: readonly Migration[];
export function openPostgresStore(options: PostgresStoreOptions): Promise<Store>;
```

Other files under `src/persistence/postgres/` (e.g. `migrations.ts`, `sql.ts`) are free.

- Engine for tests: `@electric-sql/pglite` 0.2.13 (already vendored and locked,
  Apache-2.0, WASM PostgreSQL 16, runs offline, persists to a directory). Helper
  `test/support/persistence/pglite.mjs` exports
  `export async function openPglite(dir?: string): Promise<SqlClient>`, a thin
  wrapper whose `query`/`transaction`/`close` delegate to PGlite. Production uses
  any `SqlClient` (a node-postgres wrapper is out of scope for this job).
- Schema (migration 1, plain DDL only, every name prefixed `tessera_`):
  - `tessera_schema_migrations(version integer PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL)`
  - `tessera_lock(id integer PRIMARY KEY CHECK (id = 1))` with its single row
  - `tessera_revisions(sequence bigint PRIMARY KEY, revision_id text NOT NULL UNIQUE, subject_key text NOT NULL, record_type text NOT NULL, previous_revision_id text, operation_ref text NOT NULL, sha256 text NOT NULL, canonical text NOT NULL)`
  - `tessera_heads(subject_key text PRIMARY KEY, subject_id text NOT NULL, record_type text NOT NULL, revision_id text NOT NULL REFERENCES tessera_revisions(revision_id), sequence bigint NOT NULL)`
  - `tessera_operations(sequence bigint PRIMARY KEY, operation_ref text NOT NULL UNIQUE, canonical text NOT NULL)` (the receipt as JCS text)
  - `tessera_events(sequence bigint PRIMARY KEY, operation_ref text NOT NULL, canonical text NOT NULL)` (the event as JCS text)
  - `subject_key = canonicalDigest(subjectId)` is the lookup key and `subject_id`
    holds `canonicalize(subjectId)`, decoded on read. An artifactId is opaque text
    that PostgreSQL cannot take raw: `text` refuses U+0000 and a btree entry
    over about 2.7 kB fails. A revision's subject id is read from its record.
  - Records, receipts and events are stored as `text` holding JCS, never `jsonb`
    (jsonb reorders keys and rewrites numbers, breaking byte-exact export).
  No triggers, functions, procedures, rules or sequences: business rules live in
  TypeScript so the store stays replaceable.
- Migrations: applied in `version` order, each in its own transaction that also
  inserts its row with `sha256Hex(sql)`. On open: create `tessera_schema_migrations`
  if absent; a recorded version whose sha256 differs from the code, or a version
  newer than the code knows, throws `integrity`; with `migrate: false` a pending
  migration throws `integrity`. Running open twice is a no-op the second time.
- Concurrency: every `transact` runs `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`
  then `LOCK TABLE tessera_lock IN EXCLUSIVE MODE` as its first statements, so
  writers are serialized database-wide; sequences are computed as `max + 1` under
  that lock (gapless). `read` runs `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
  (one snapshot, does not block on the writer lock). SQLSTATE `40001`/`40P01` is
  retried up to `serializationRetries` times, then `unavailable`; connection errors
  and use after close are `unavailable`; constraint violations (`23xxx`) are `integrity`.
  Both verified on PGlite in this plan's probe.
- `bigint` columns may arrive as number (PGlite) or string (node-postgres): convert
  with `Number` and require a safe integer.
- Every query passes values as parameters, never by building SQL text.
- Tests (`test/persistence-postgres.test.mjs`): the conformance suite on PGlite
  in-memory and on a temp directory with `reopen`; migration idempotence and
  checksum mismatch; rollback leaves no rows; restart keeps records, heads, ledger
  and events.

### operations — `src/persistence/operations.ts` (satisfies `OperationsApi`)

```ts
export function createOperations(options: OperationsOptions): OperationsService;
export function requestDigest(actorId: ActorId, request: WriteRequest): string;
```

`write(actor, capability, request, options?)` never throws. Steps, in order; the
first failure returns that result and writes nothing:

1. `request` is a plain object; `operationRef` matches `OPERATION_REF_PATTERN` →
   else `invalid-request` with `operationRef: null` when the ref itself is bad.
2. Limits: `checkWriteRequest(request, limits)` → `limit-exceeded`.
3. Shape: exactly the keys `operationRef`, `type`, `records`, `expectedHeads`,
   optional `evidenceRef`; `type` in `OPERATION_TYPES`; 1+ records; `evidenceRef`
   null/absent or ≤ `EVIDENCE_REF_MAX_LENGTH` and `EVIDENCE_REF_PATTERN` → `invalid-request`.
4. Each record: `validateCanonicalRecord` (Job 2) → `invalid-record` with
   `details.issues` (paths prefixed `/records/<i>`). Then: no two records share a
   subject or revisionId; `expectedHeads` keys equal exactly the set of subjects;
   for `records.create` every expected head is `null` and `previousRevisionOf(record)`
   is null; for `records.revise` every expected head is a revision id and equals
   `previousRevisionOf(record)` → `invalid-request`. A Change Record has no
   predecessor, so it can be created but never revised, as in Job 2.
   Relationship validation across stored records (`validateRecordSet`) is not run
   on writes: it is unbounded over the store and the store keeps records as given.
5. Authorization: `authorizer.authorize({ actor, capability, action:
   OPERATION_ACTION[type], targets, at: clock() })` → `denied` with
   `details: { reason }`. Replays are authorized too.
6. Digest: `requestDigest(actor.id, normalized)` where `normalized` is the request
   with `evidenceRef` set to `null` when absent, and the digest is
   `canonicalDigest({ actorId, request: normalized })`. Record order matters.
   `expectedHeads` is caller data keyed by opaque ids: read it with `Object.hasOwn`
   and pass it on whole, since copying it key by key loses a `"__proto__"` entry.
   Work from one private copy (`JSON.parse(canonicalize(request))`, made after
   step 2) so a caller cannot change the request while it is in flight.
7. In-process dedupe: if the same ref is in flight here, same digest → `pending`
   (`in-progress`), different digest → `conflict` (`operation-ref-reused`).
8. `store.transact`, all inside one transaction:
   ledger has the ref → same digest: `succeeded` with `replayed: true` and the stored
   receipt; different digest: `conflict` (`operation-ref-reused`). Otherwise
   `existingRevisions` of the batch non-empty → `conflict` (`revision-exists`);
   `heads(subjects)` differs from `expectedHeads` for any subject, or the head has
   another `recordType` than the record → `conflict` (`stale-revision`, details
   `{ index, expected, actual }`: revision ids and the record's position, since an
   artifactId may be long or sensitive text). Otherwise append
   revisions (sequence = counts + 1..), events (one per revision, `type =
   HISTORY_EVENT_TYPE[type]`, `at = committedAt`, `outcome: "succeeded"`), then the
   ledger entry; return `succeeded`, `replayed: false`. Conflicts are returned
   from inside `transact` by throwing a private sentinel so nothing commits.
9. Errors: `PersistenceError` → its status/code; any other throw → `failed`
   (`internal`, message only). The deadline (`timeoutMs`, default 30000, or
   `signal` abort) races the transaction: on expiry return `timeout`; the
   transaction is not abandoned and its outcome is visible via `status(ref)`
   (`pending` while still in flight here).

`status(ref)`: in flight here → `pending`; ledger entry → `succeeded` with receipt,
but `partial` (`incomplete`) if any of its revisions or its event range is missing;
otherwise `unknown`.

Tests (`test/persistence-operations.test.mjs`, memory store, optionally PGlite):
create then revise; replay returns identical receipt and writes nothing new;
same ref + different request → conflict; stale expected head → conflict; revision
exists → conflict; two concurrent writes with the same expected head → exactly one
succeeds; denied and invalid leave counts unchanged; a store that throws mid-
transaction leaves nothing (failed/unavailable); timeout then status; every
status distinct; limits at boundary through `write`.

### archive — `src/persistence/export.ts` (satisfies `ArchiveApi`)

```ts
export function createArchiveService(options: ArchiveOptions): ArchiveService;
export function readArchive(archive: Archive, limits?: Partial<Limits>): ArchiveContents;
export function writeArchiveDir(dir: string, archive: Archive): Promise<void>;
export function readArchiveDir(dir: string): Promise<Archive>;
```

- Files: `revisions.jsonl` (one `StoredRevision` per line), `operations.jsonl`
  (one `LedgerEntry`), `events.jsonl` (one `HistoryEvent`), each in ascending
  `sequence`; every line is `canonicalize(row) + "\n"`; empty table = empty file.
  `manifest.json` = `canonicalize(ArchiveManifest) + "\n"` with `format`, `version`,
  `counts` and per file `{ name, lines, bytes, sha256 }` (SHA-256 of the file's
  exact bytes). No timestamps, hostnames or actor of the export inside, so equal
  stores give byte-identical archives.
- `exportArchive(actor, capability)`: authorize `archive.export` (no targets), then
  one `store.read` snapshot paged with `MAX_PAGE`.
- `readArchive`: verify manifest format/version/file list, each file's bytes, line
  count and sha256, every line ≤ `maxArchiveLineBytes(limits)` (checked before it is
  parsed) and canonical (`parseCanonical`), `checkRecordSize` per record, at most
  `maxRecordsPerOperation` revisions per ledger row,
  rows' shapes, contiguous sequences from 1, `sha256 = canonicalDigest(record)`,
  each record valid (`validateCanonicalRecord`), `subjectIdOf`/`previousRevisionOf`
  consistent with the row, `previousRevisionId` equal to the subject's head just
  before the row (null for its first, so a Change Record appears once) and that
  head of the same `recordType`, events and ledger rows naming stored revisions,
  counts matching. A broken limit: `PersistenceError("limit-exceeded")`; any other
  failure: `PersistenceError("archive-invalid")`. Needs no
  database: tests call it with no store at all.
- `importArchive(actor, capability, archive)`: authorize `archive.import`, then
  `readArchive`, then one `transact`: `counts()` all zero or `conflict`
  (`store-not-empty`), append revisions, events and ledger rows exactly as read.
  Import appends no history of its own, so `export(import(a)) === a` byte for byte.
- `writeArchiveDir` refuses a non-empty directory; `readArchiveDir` reads exactly
  the four files and decodes them with `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`,
  so invalid bytes and an added BOM are rejected rather than silently repaired.
- Tests (`test/persistence-archive.test.mjs`): round-trip byte-for-byte on memory
  and PGlite, cross-store (memory → PGlite → memory), import into non-empty store
  refused with no change, every tamper (byte flip, reordered line, missing file,
  wrong count, non-canonical line, gap in sequence) rejected, Unicode and number
  edge-case records survive, denied export/import, a store filled right up to small
  configured limits exports and re-imports under the same limits.

### integrate — `src/persistence/index.ts`, `test/persistence-integration.test.mjs`, `review/integration.md`

Re-exports the public API of every module (`export * from "./contracts.js"` and
named exports), type-checks each module against its `*Api`, and tests the full
path end to end: PGlite directory store + authorizer + operations + archive,
restart in the middle, replay after restart, export → import into a fresh store →
export again equals byte for byte.

## Ownership (batch tessera-r4)

| Target | Files |
|---|---|
| api | `overlay/src/persistence/contracts.ts`, `PLAN.md`, `tools/gate.mjs` |
| jcs | `overlay/src/persistence/jcs.ts`, `overlay/test/persistence-jcs.test.mjs` |
| limits | `overlay/src/persistence/limits.ts`, `overlay/test/persistence-limits.test.mjs`, `overlay/docs/persistence/limits.md` |
| authz | `overlay/src/persistence/authz.ts`, `overlay/test/persistence-authz.test.mjs` |
| memory | `overlay/src/persistence/memory-store.ts`, `overlay/test/persistence-memory.test.mjs`, `overlay/test/support/persistence/conformance.mjs` |
| postgres | `overlay/src/persistence/postgres/**`, `overlay/test/persistence-postgres.test.mjs`, `overlay/test/support/persistence/pglite.mjs` |
| operations | `overlay/src/persistence/operations.ts`, `overlay/test/persistence-operations.test.mjs` |
| archive | `overlay/src/persistence/export.ts`, `overlay/test/persistence-archive.test.mjs` |
| integrate | `overlay/src/persistence/index.ts`, `overlay/test/persistence-integration.test.mjs`, `review/integration.md` |

Upstream rule: nothing is pushed to `khaed1/Tessera`; the owner imports the bundle.

## The gate

`node tools/gate.mjs <file>...` (trunk-only) fails with exit 1 when any named
file is missing, not a regular file, empty or outside the repository, and
otherwise runs `node tools/assemble.mjs <fresh dir> --check` and exits with its
status. The fresh directory is `mkdtemp` under `test/scratch/gate/` (override with
`TESSERA_GATE_DIR`); the Node 24.21.0 / npm 11.19.0 runtime is cached in
`test/scratch/gate/runtime/` and reused.

- Only the downloads before the check are retried (three attempts). A check that
  has started is never retried: a failing test fails the gate.
- Variables that change a nested Git or Node run (`GIT_DIR`, `NODE_OPTIONS`,
  `NODE_TEST_CONTEXT` and similar) are dropped, and temporary files go under the
  scratch directory.
- The console shows progress and, on failure, each failure in full and then its
  name, with machine paths replaced by `<repo>`, `<gate>`, `<tmp>` and `<home>`. A failing run
  keeps its checkout and a `.log` with the complete output; a passing one keeps
  them only with `TESSERA_GATE_KEEP=1`.
- `TESSERA_GATE_TESTS="test/a.test.mjs ..."` limits the suites for local iteration
  only; target checks run every suite. A full run takes two to four minutes on two
  cores, a single suite about 30 seconds.

## Known gaps left to later targets or jobs

- No node-postgres `SqlClient` wrapper and no hosted PostgreSQL test: PGlite is the
  embedded engine; the adapter speaks only the `SqlClient` port.
- Grants are host configuration, not stored or exported; no login, sessions or IdP.
- Archives are held in memory as strings; very large stores need a streaming
  export later (pages of `MAX_PAGE` already bound each store read).
- Writes do not resolve references between records, so a stored set can still fail
  Job 2's `validateRecordSet` (dangling references, an artifactId equal to a revision id).
- Model/file intake limits belong to a later job.
