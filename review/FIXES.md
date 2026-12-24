# Persistence repair review

Verified Tessera main at `f330093cca937d8226359698998638a7eddebdf9` via git ls-remote.
Reviewed the integrated overlay on goal trunk f5edcf0.

- Recheck authorization when the serialized transaction starts, including retries and restore.
  Previously a queued write could proceed past grant expiry. Tests advance an injected clock at transaction entry.
- Status, replay and lost acknowledgement recovery previously checked revision existence and two event identifiers.
  They now compare the complete event, ordered revision metadata, stored record digest and reconstructed request
  digest. Tests perturb actor, time, outcome, evidence and record content and expect partial without a second append.
- Reject dynamic proxy data during preflight and index records by descriptor. Previously a proxy could supply
  different data to canonicalization and a custom iterator could run before rejection. Regression tests check
  that neither the record getter nor iterator runs.

## Verification against the integration review

1. PostgreSQL uses transactional checksummed migrations, an exclusive writer lock before head reads
   under READ COMMITTED and REPEATABLE READ snapshots. The PostgreSQL suite covers migration rollback,
   retry, reopening and killing an uncommitted writer. PGlite is a single connection. Independent
   PostgreSQL server sessions remain untested.
2. The reference lookup and predecessor checks share the write transaction. The integration race
   expects one winner and one stale branch. A lost acknowledgement triggers a snapshot lookup
   after callback completion. An unavailable store can still leave the outcome unknown.
   Pending is local and timeout ends only the caller's wait.
3. Original scoped grant handles remain mandatory at the domain boundary. Host code must authenticate
   actors and keep raw stores and SQL private. Direct adapter transactions are privileged.
4. Only successful changes append history. The integration assertions cover all event fields.
   History excludes record bodies and grant contents. Identifiers and evidence URIs are stored
   verbatim, so callers must exclude secrets. Receipt verification now costs a read and digest
   of the original batch, including for status.
5. The shared JCS suite covers numeric boundaries, surrogate rejection and duplicate member names.
   Request reconstruction uses a null-prototype head map for opaque subject keys.
6. Archive tests rehash modified rows to exercise semantic checks beyond file hashes, race two restores,
   and verify exact round trips. A trusted manifest is necessary for authenticity. Archive files
   are materialized in memory without an aggregate quota.
7. Preflight checks count, byte and depth bounds before sorting and schema validation. Defaults
   remain 256 records, 1 MiB per request, 256 KiB per record and depth 64. Bound raw input before
   decoding because enumerating an already constructed object's keys requires memory.
   Job 2 set validation has a separate 4,096-record preflight.

No new dependency, schema change or prior test removal. Release packaging and independent
final review are separate board targets. Results below are local only.

## Local check

Ran `node tools/gate.mjs review/FIXES.md` from the goal root, including the unfiltered
`TESSERA_STRICT_RUNTIME=1 npm run check` on Node v24.21.0 and npm 11.19.0.
The first run failed at src/persistence/operations.ts:116 (TS2322). Corrected the
reconstructed head map to use RevisionId. The rerun passed offline install,
typecheck, build and all 948 existing tests plus four regressions.

```text
ℹ tests 952
ℹ pass 952
ℹ fail 0
ℹ skipped 0
[check] OK: 952 tests passed (952 pass, 0 skipped, 0 todo) in 33 suite(s)
[gate] exit 0
```
