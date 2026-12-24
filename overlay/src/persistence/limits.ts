/**
 * Bounded preflight for persistence input. Every check here runs before the work it
 * guards (parsing, copying, canonicalization, validation, Job 2's sort) and stops
 * at the limit. Usage and defaults: docs/persistence/limits.md.
 */
import { types } from "node:util";
import { PersistenceError, type LimitName, type Limits } from "./contracts.js";

/** The shared limits plus the size of one record set handed to Job 2's `validateRecordSet`. */
export interface PersistenceLimits extends Limits {
  /** Records in one record set. Its sort is not counted by Job 2's work limit. */
  readonly maxValidationRecords: number;
}

export const DEFAULT_LIMITS: PersistenceLimits = Object.freeze({
  maxRequestBytes: 1_048_576,
  maxRecordsPerOperation: 256,
  maxRecordBytes: 262_144,
  maxDepth: 64,
  maxValidationRecords: 4_096,
});

/** Defaults overlaid with overrides, frozen. A misspelled or unusable setting throws instead of being ignored. */
export function resolveLimits(overrides: Partial<PersistenceLimits> = {}): PersistenceLimits {
  if (!isPlainObject(overrides)) throw new RangeError("limits must be a plain object");
  const limits: Record<string, number> = { ...DEFAULT_LIMITS };
  for (const name of Reflect.ownKeys(overrides)) {
    if (typeof name !== "string" || !Object.hasOwn(DEFAULT_LIMITS, name)) {
      throw new RangeError(`unknown limit ${JSON.stringify(String(name).slice(0, 64))}`);
    }
    const value: unknown = overrides[name as keyof PersistenceLimits];
    requireLimit(name, value);
    limits[name] = value;
  }
  return Object.freeze(limits) as unknown as PersistenceLimits;
}

/**
 * UTF-8 length of `canonicalize(value)` when that is at most `cap`, else `cap + 1`.
 * Iterative, so nesting cannot exhaust the call stack, and never sorts, since the
 * length does not depend on member order. Accessor properties are refused: a getter
 * could answer the later copy differently from this check.
 */
export function measureCanonicalBytes(value: unknown, cap: number, maxDepth: number): number {
  requireLimit("cap", cap);
  requireLimit("maxDepth", maxDepth);
  const open: Frame[] = [];
  const ancestors = new Set<object>();
  let total = 0;
  let current = value;
  for (;;) {
    if (typeof current === "object" && current !== null) {
      if (types.isProxy(current) && !Array.isArray(current)) throw notJson("a proxy");
      if (ancestors.has(current)) throw notJson("a cyclic structure");
      if (open.length >= maxDepth) throw limitExceeded("maxDepth", maxDepth, maxDepth + 1);
      let names: string[] | null = null;
      if (!Array.isArray(current)) {
        if (!isPlainObject(current)) throw notJson("an object that is not plain");
        names = Object.keys(current);
      } else if (Object.getPrototypeOf(current) !== Array.prototype) {
        throw notJson("an array that is not plain");
      }
      const length = names === null ? (current as unknown[]).length : names.length;
      // Brackets, commas and colons.
      total += 2 + Math.max(0, length - 1) + (names === null ? 0 : length);
      // Each value still to come takes at least one byte and each name its two quotes,
      // so a huge or sparse container ends here.
      if (total + (names === null ? length : 3 * length) > cap) return cap + 1;
      if (types.isProxy(current)) throw notJson("a proxy");
      ancestors.add(current);
      open.push({ container: current, names, length, next: 0 });
    } else {
      total += scalarBytes(current, cap - total);
      if (total > cap) return cap + 1;
    }

    let frame = open.at(-1);
    while (frame !== undefined && frame.next === frame.length) {
      ancestors.delete(frame.container);
      open.pop();
      frame = open.at(-1);
    }
    if (frame === undefined) return total;
    const name = frame.names === null ? frame.next : frame.names[frame.next];
    frame.next++;
    if (typeof name === "string") {
      total += stringBytes(name, cap - total);
      if (total > cap) return cap + 1;
    }
    current = ownValue(frame.container, name);
  }
}

/**
 * Bound JSON text before it is parsed: its UTF-8 size, then its nesting outside
 * strings. Pass received bytes undecoded, so that decoding is bounded as well.
 * Says nothing about syntax, which the parser still checks. Member and item
 * counts are bounded by the size.
 */
export function checkJsonText(text: string | Uint8Array, maxBytes: number, maxDepth: number,
  limit = "maxRequestBytes"): void {
  requireLimit(limit, maxBytes);
  requireLimit("maxDepth", maxDepth);
  // A UTF-16 unit takes at least one byte, so an oversized string need not be encoded to know it.
  const bytes = typeof text !== "string" ? text.byteLength
    : text.length > maxBytes ? maxBytes + 1 : Buffer.byteLength(text);
  if (bytes > maxBytes) throw limitExceeded(limit, maxBytes, bytes);

  // Every byte of a multibyte UTF-8 sequence is above 0x7f, so bytes and UTF-16 units scan alike.
  const at = typeof text === "string" ? (i: number) => text.charCodeAt(i) : (i: number) => text[i];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const code = at(i);
    if (code === QUOTE) quoted = !quoted;
    else if (quoted) {
      if (code === BACKSLASH) i++;
    } else if (code === 0x5b || code === 0x7b) {
      if (++depth > maxDepth) throw limitExceeded("maxDepth", maxDepth, maxDepth + 1);
    } else if (code === 0x5d || code === 0x7d) depth--;
  }
}

/** Check a decoded write request, cheapest limit first. Its other rules belong to operations. */
export function checkWriteRequest(request: unknown, limits: Limits): void {
  const records = isPlainObject(request) ? ownValue(request, "records") : undefined;
  if (!isPlainObject(request) || !Array.isArray(records)) {
    throw new PersistenceError("invalid-request", "the request must be a plain object with a records array");
  }
  checkCount("maxRecordsPerOperation", limits.maxRecordsPerOperation, records.length);
  const heads = ownValue(request, "expectedHeads");
  if (isPlainObject(heads)) {
    checkCount("maxRecordsPerOperation", limits.maxRecordsPerOperation, Object.keys(heads).length);
  }
  const bytes = measureCanonicalBytes(request, limits.maxRequestBytes, limits.maxDepth);
  if (bytes > limits.maxRequestBytes) throw limitExceeded("maxRequestBytes", limits.maxRequestBytes, bytes);
  for (let i = 0; i < records.length; i++) checkRecordSize(ownValue(records, i), limits);
}

/** The record's canonical size in bytes, at most `maxRecordBytes`. */
export function checkRecordSize(record: unknown, limits: Pick<Limits, "maxRecordBytes" | "maxDepth">): number {
  const bytes = measureCanonicalBytes(record, limits.maxRecordBytes, limits.maxDepth);
  if (bytes > limits.maxRecordBytes) throw limitExceeded("maxRecordBytes", limits.maxRecordBytes, bytes);
  return bytes;
}

/** Bound a record set before Job 2's `validateRecordSet` sorts and indexes it: its count, then each record. */
export function checkValidationRecords(records: unknown,
  limits: Pick<PersistenceLimits, "maxValidationRecords" | "maxRecordBytes" | "maxDepth">): void {
  if (!Array.isArray(records)) throw new PersistenceError("invalid-request", "the record set must be an array");
  checkCount("maxValidationRecords", limits.maxValidationRecords, records.length);
  for (let i = 0; i < records.length; i++) checkRecordSize(ownValue(records, i), limits);
}

interface Frame {
  readonly container: object;
  /** Member names of an object, null for an array. */
  readonly names: readonly string[] | null;
  readonly length: number;
  next: number;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

function isPlainObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** An own data property's value; undefined when absent. Runs no getter. */
function ownValue(container: object, name: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(container, name);
  if (property !== undefined && !("value" in property)) throw notJson("an accessor property");
  return property?.value;
}

function scalarBytes(value: unknown, room: number): number {
  if (value === null || value === true) return 4;
  if (value === false) return 5;
  if (typeof value === "string") return stringBytes(value, room);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw notJson("a number that is not finite");
    return String(value).length;
  }
  throw notJson(value === undefined ? "undefined" : `a ${typeof value}`);
}

/** Bytes of the string as canonical JSON with its quotes, or some number above `room`. */
function stringBytes(text: string, room: number): number {
  let bytes = text.length + 2;
  if (bytes > room) return bytes;
  // `bytes` counts one per UTF-16 unit already; add what each unit takes beyond that.
  for (let i = 0; i < text.length && bytes <= room; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20) bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5;
    else if (code === QUOTE || code === BACKSLASH) bytes += 1;
    else if (code < 0x80) continue;
    else if (code < 0x800) bytes += 1;
    else if (code < 0xd800 || code > 0xdfff) bytes += 2;
    else {
      const low = text.charCodeAt(++i);
      if (code > 0xdbff || !(low >= 0xdc00 && low <= 0xdfff)) throw notJson("a lone surrogate");
      bytes += 2;
    }
  }
  return bytes;
}

function checkCount(limit: LimitName | "maxValidationRecords", max: number, actual: number): void {
  requireLimit(limit, max);
  if (actual > max) throw limitExceeded(limit, max, actual);
}

/** A NaN, infinite or missing limit would never be exceeded. */
function requireLimit(name: string, value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function limitExceeded(limit: string, max: number, actual: number): PersistenceError {
  return new PersistenceError("limit-exceeded", `${limit} of ${max} exceeded`, { limit, max, actual });
}

function notJson(what: string): PersistenceError {
  return new PersistenceError("invalid-request", `not a JSON value: ${what}`);
}
