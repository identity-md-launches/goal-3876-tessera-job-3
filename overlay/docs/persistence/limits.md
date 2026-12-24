# Persistence resource limits

`src/persistence/limits.ts` bounds input before anything expensive touches it.
Sizes are UTF-8 bytes of the record or request in canonical form (RFC 8785), so
whitespace and member order in the caller's text do not count, and multibyte
characters and escapes count at their encoded size.

| Limit | Default | Bounds |
|---|---|---|
| `maxRequestBytes` | 1048576 | one whole write request |
| `maxRecordsPerOperation` | 256 | `records` in one write, and `expectedHeads` entries |
| `maxRecordBytes` | 262144 | one record as stored |
| `maxDepth` | 64 | nesting of arrays and objects; the outermost is depth 1 |
| `maxValidationRecords` | 4096 | records in one set passed to Job 2's `validateRecordSet` |

A value equal to its limit is accepted; one more is rejected.

## Configure

```js
import { resolveLimits } from "../dist/persistence/limits.js";

const limits = resolveLimits({ maxRecordsPerOperation: 50 });
```

The result is frozen and holds the defaults for everything not named. An unknown
name, or a value that is not a positive safe integer (`undefined` included), throws
`RangeError`. There is no value for "unlimited". The check functions refuse an
unusable limit the same way, so a hand-made object cannot switch a check off.

Lowering a limit does not touch stored data, but an export is read back under the
limits given to the reader: import with limits at least as large as those the
records were written under.

## Use

Run the checks in this order.

1. **Received text**, before parsing:
   `checkJsonText(body, limits.maxRequestBytes, limits.maxDepth)`. Pass bytes
   undecoded when you have them. This bounds the text as sent, whitespace included.
   The depth check matters: Job 2's `decodeRecordJson` recurses once per level, so
   it cannot be given text of arbitrary depth. A fourth argument names the limit in
   the error when the cap is not `maxRequestBytes`, as for an archive line.
2. **Decoded write request**, before copying, digesting, validating or opening a
   transaction: `checkWriteRequest(request, limits)`. It checks the record and
   `expectedHeads` counts, then depth and request size, then each record's size.
3. **Single record**, as on import: `checkRecordSize(record, limits)` returns its size.
4. **Record set**, before `validateRecordSet`: `checkValidationRecords(records, limits)`
   checks the count, then each record. Job 2's `workLimit` counts cycle-check steps,
   not the sort that precedes them, so it does not replace this check. Total size is
   bounded only by count times record size (1 GiB at the defaults); lower either
   limit if that is too much for the host.

`measureCanonicalBytes(value, cap, maxDepth)` is the walk behind 2 to 4. It returns
the exact canonical length up to `cap`, else `cap + 1`. It does not recurse, sort or
build the text, and it stops once the length must pass `cap`: a sparse array of four
billion items is rejected from its length alone.

## Errors

A broken limit throws `PersistenceError` with code `limit-exceeded` (status
`invalid`) and `details` of `{ limit, max, actual }`. `actual` is `max + 1` when
measuring stopped early. Nothing from the input appears in the error.

A value JSON cannot hold throws `invalid-request`: `undefined`, `NaN`, a bigint, a
lone surrogate, a cycle, a class instance, an array hole. Accessor properties are
also refused, so no getter runs and none can answer the later copy differently.
Only the part walked before a limit is reached is examined, so an input that is both
too large and malformed may report either.

## Not covered

- Listing an object's member names is one step in JavaScript and cannot stop early.
  It is proportional to an object the caller has already built; the text check in
  step 1 is what keeps such an object from being built out of received data.
- A `Proxy` can still answer two reads differently. Do not pass one.
- Model and file intake limits belong to a later job, as do rate limits and quotas.
