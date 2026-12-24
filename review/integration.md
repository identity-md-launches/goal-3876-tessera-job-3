# Persistence integration review

Verified Tessera main at `f330093cca937d8226359698998638a7eddebdf9` with git ls-remote.
The integration test exercises the compiled public API against memory and disk PGlite.

## Scope and findings

The goal checkout started at `4be90fc412d6607533d974e7afc630b6a7ef7631`.
The gate overlays `overlay/` onto the pinned Tessera root and verifies the
vendored package hashes. This target adds no dependencies and changes no prior tests.
The incoming overlay already extends the toolchain dependency assertion
to include vendored PGlite. This is the integration review before the independent release review.

1. **Persistence.** The entry point checks all seven implementations against
   their TypeScript interfaces. PostgreSQL writers lock before reading and
   readers use read-only repeatable read. Migration 1 and its checksum are
   transactional. The disk test checks rollback after all rows have been
   staged and reopens with migrations disabled. Existing adapter tests also
   cover a killed process. PGlite serializes its single connection, so these
   races exercise overlapping callers without testing multiple server sessions.
2. **Operations.** Two services submit equivalent requests concurrently.
   Exactly one publishes a receipt. Reopen preserves replay and rejects
   changed evidence. Competing revisions with one predecessor yield one
   success and one stale conflict. Pending is service-local. Timeout can
   precede commit. The operations suite covers abort, incomplete effects
   and lost commit responses. Status verifies presence of effects, while
   archive verification performs the more detailed consistency check.
3. **Authorization.** The original grant object and an unchanged scope are
   both required. A clone is denied, and a record grant cannot back up or
   restore. The host must protect direct store access and supply actor identity.
   The contract comments now describe handle identity and timeout semantics.
4. **History.** The test compares all fields of the three expected events
   and verifies the same history offline. Rollback, replay and stale writes
   add no events. Only committed changes are recorded. Evidence references
   are stored verbatim and must be nonsensitive.
5. **Canonical JSON.** The memory store now shares the RFC 8785 serializer
   and digest with PostgreSQL. Integration uses a prototype-like key, NUL
   and supplementary Unicode. The JCS suite covers numeric boundaries,
   invalid Unicode and duplicate names. Parsed archive objects have null
   prototypes, so the test compares their canonical bytes.
6. **Portability.** The test checks disk export, standalone directory read,
   memory import and export, interrupted disk restore, successful retry into
   the reopened empty store, nonempty rejection and replay. All file strings
   including the SHA-256 manifest match exactly. The manifest provides
   integrity relative to a trusted copy. Archive I/O materializes whole files.
7. **Limits.** The service test accepts exact canonical request bytes, record
   bytes and record count, and rejects each when its ceiling drops by one.
   Defaults are 1 MiB, 256 KiB and 256 records, with depth 64. Use raw input
   bounds before decoding. The write path checks records individually.
   Separate Job 2 set validation needs its own preflight (default 4,096).
   There is no aggregate archive byte quota.

## Checks

`node tools/gate.mjs overlay/src/persistence/index.ts overlay/test/persistence-integration.test.mjs review/integration.md`
runs the full `TESSERA_STRICT_RUNTIME=1 npm run check` with no suite filter.
The first run passed 946 of 948. Both new tests compared object prototypes
across a JSON boundary. After correcting the assertions the focused suite
passed 2/2. The README example returned a replayed receipt and succeeded status.
A module identity check matched all 50 runtime exports to their source modules.

Final local strict run on Node v24.21.0 and npm 11.19.0 passed offline
installation, typecheck, build and all 33 suites. Gate exit code was 0.

```text
ℹ tests 948
ℹ pass 948
ℹ fail 0
ℹ skipped 0
[check] OK: 948 tests passed (948 pass, 0 skipped, 0 todo) in 33 suite(s)
[gate] exit 0
```
