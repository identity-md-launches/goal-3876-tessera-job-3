import { createHash } from "node:crypto";
import { PersistenceError, type JsonValue } from "./contracts.js";

function invalid(message: string): never {
  throw new PersistenceError("invalid-request", message);
}

function archiveInvalid(message: string, cause?: unknown): never {
  throw new PersistenceError("archive-invalid", message, undefined, cause === undefined ? undefined : { cause });
}

function validUnicode(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (++i >= text.length) return false;
      const next = text.charCodeAt(i);
      if (next < 0xdc00 || next > 0xdfff) return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

function quote(text: string): string {
  if (!validUnicode(text)) invalid("String contains an unpaired UTF-16 surrogate");
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    switch (c) {
      case 0x08: out += "\\b"; break;
      case 0x09: out += "\\t"; break;
      case 0x0a: out += "\\n"; break;
      case 0x0c: out += "\\f"; break;
      case 0x0d: out += "\\r"; break;
      case 0x22: out += '\\"'; break;
      case 0x5c: out += "\\\\"; break;
      default:
        if (c < 0x20) out += `\\u${c.toString(16).padStart(4, "0")}`;
        else out += text[i];
    }
  }
  return out + '"';
}

export function canonicalize(value: unknown): string {
  const active = new Set<object>();
  const walk = (item: unknown): string => {
    if (item === null) return "null";
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "string") return quote(item);
    if (typeof item === "number") {
      if (!Number.isFinite(item)) invalid("Number must be finite");
      return Object.is(item, -0) ? "0" : item.toString();
    }
    if (typeof item !== "object") invalid("Value is not JSON data");
    if (active.has(item)) invalid("Cyclic value");
    active.add(item);
    try {
      if (Array.isArray(item)) {
        const keys = Reflect.ownKeys(item);
        if (keys.some((key) => key !== "length" && (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length)))
          invalid("Array has non-index properties");
        const entries: string[] = [];
        for (let i = 0; i < item.length; i++) {
          if (!Object.hasOwn(item, i)) invalid("Sparse arrays are not JSON data");
          const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
          if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid("Array entries must be enumerable data properties");
          entries.push(walk(descriptor.value));
        }
        return `[${entries.join(",")}]`;
      }
      const proto = Object.getPrototypeOf(item);
      if (proto !== Object.prototype && proto !== null) invalid("Object must be plain");
      const keys = Reflect.ownKeys(item);
      if (keys.some((key) => typeof key !== "string")) invalid("Symbol properties are not JSON data");
      const names = keys as string[];
      for (const name of names) {
        if (!validUnicode(name)) invalid("Member name contains an unpaired UTF-16 surrogate");
        const descriptor = Object.getOwnPropertyDescriptor(item, name);
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid("Members must be enumerable data properties");
      }
      names.sort(); // ECMAScript string ordering compares UTF-16 code units.
      return `{${names.map((name) => `${quote(name)}:${walk((item as Record<string, unknown>)[name])}`).join(",")}}`;
    } finally {
      active.delete(item);
    }
  };
  return walk(value);
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalBytes(value));
}

/** Parse JSON while preserving the ability to detect repeated names at every depth. */
function parseJsonUnique(text: string): JsonValue {
  let i = 0;
  const ws = () => { while (i < text.length && /[\u0009\u000a\u000d\u0020]/.test(text[i]!)) i++; };
  const fail = (): never => { throw new SyntaxError("Malformed JSON"); };
  const string = (): string => {
    const start = i;
    if (text[i++] !== '"') return fail();
    while (i < text.length) {
      const c = text.charCodeAt(i++);
      if (c === 0x22) {
        const value: unknown = JSON.parse(text.slice(start, i));
        if (typeof value !== "string" || !validUnicode(value)) fail();
        return value as string;
      }
      if (c < 0x20) return fail();
      if (c === 0x5c) {
        if (i >= text.length) return fail();
        const escaped = text[i++]!;
        if (escaped === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4))) return fail();
          i += 4;
        } else if (!'"\\/bfnrt'.includes(escaped)) return fail();
      }
    }
    return fail();
  };
  const value = (): JsonValue => {
    ws();
    const c = text[i];
    if (c === '"') return string();
    if (c === "[") {
      i++; ws(); const result: JsonValue[] = [];
      if (text[i] === "]") { i++; return result; }
      while (true) {
        result.push(value()); ws();
        if (text[i] === "]") { i++; return result; }
        if (text[i++] !== ",") return fail();
      }
    }
    if (c === "{") {
      i++; ws(); const result: { [key: string]: JsonValue } = Object.create(null) as { [key: string]: JsonValue };
      const seen = new Set<string>();
      if (text[i] === "}") { i++; return result; }
      while (true) {
        ws(); if (text[i] !== '"') return fail();
        const key = string();
        if (seen.has(key)) return fail();
        seen.add(key); ws(); if (text[i++] !== ":") return fail();
        Object.defineProperty(result, key, { value: value(), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === "}") { i++; return result; }
        if (text[i++] !== ",") return fail();
      }
    }
    for (const [word, parsed] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(word, i)) { i += word.length; return parsed; }
    }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (match) {
      i += match[0].length;
      const number = Number(match[0]);
      if (!Number.isFinite(number)) return fail();
      return number;
    }
    return fail();
  };
  const result = value(); ws();
  if (i !== text.length) return fail();
  return result;
}

export function parseCanonical(text: string): JsonValue {
  try {
    if (typeof text !== "string") return archiveInvalid("Archive value must be text");
    const parsed = parseJsonUnique(text);
    if (canonicalize(parsed) !== text) return archiveInvalid("JSON text is not canonical");
    return parsed;
  } catch (error) {
    if (error instanceof PersistenceError && error.code === "archive-invalid") throw error;
    return archiveInvalid("Invalid canonical JSON", error);
  }
}
