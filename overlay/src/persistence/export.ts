import { createHash } from "node:crypto";
import { opendir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateCanonicalRecord } from "../contracts/canonical/index.js";
import {
  ACTOR_ID_PATTERN, ARCHIVE_FILES, ARCHIVE_FORMAT, ARCHIVE_MANIFEST_FILE, ARCHIVE_VERSION,
  CAPABILITY_ID_PATTERN, EVIDENCE_REF_MAX_LENGTH, EVIDENCE_REF_PATTERN, HISTORY_EVENT_TYPE,
  ISO_INSTANT_PATTERN, MAX_PAGE, OPERATION_REF_PATTERN, PersistenceError, SHA256_HEX_PATTERN,
  maxArchiveLineBytes, previousRevisionOf, subjectIdOf,
  type Archive, type ArchiveContents, type ArchiveFileEntry, type ArchiveManifest,
  type ArchiveOptions, type ArchiveService, type HistoryEvent, type LedgerEntry,
  type Limits, type RevisionRef, type StoredRevision, type StoreReader,
} from "./contracts.js";
import { canonicalDigest, canonicalize, parseCanonical, sha256Hex } from "./jcs.js";
import { checkJsonText, checkRecordSize, checkWriteRequest, resolveLimits } from "./limits.js";

function invalid(): never {
  throw new PersistenceError("archive-invalid", "Invalid persistence archive");
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) invalid();
}

function exact(value: unknown, keys: readonly string[]): void {
  requireValid(value !== null && typeof value === "object" && !Array.isArray(value)
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function matches(value: unknown, pattern: RegExp): boolean {
  return typeof value === "string" && pattern.test(value);
}

function parseLine(text: string, limits: Limits): unknown {
  const cap = Math.min(Number.MAX_SAFE_INTEGER, maxArchiveLineBytes(limits));
  // The manifest and ledger have a fixed nesting depth of three.
  checkJsonText(text, cap, Math.max(3, limits.maxDepth), "maxArchiveLineBytes");
  return parseCanonical(text);
}

function parseManifest(text: string, names: readonly string[], limits: Limits): ArchiveManifest {
  requireValid(typeof text === "string" && text.endsWith("\n"));
  const manifest = parseLine(text.slice(0, -1), limits) as ArchiveManifest;
  exact(manifest, ["format", "version", "counts", "files"]);
  requireValid(manifest.format === ARCHIVE_FORMAT && manifest.version === ARCHIVE_VERSION);
  const { counts, files } = manifest;
  exact(counts, ["revisions", "subjects", "operations", "events"]);
  for (const n of Object.values(counts)) requireValid(Number.isSafeInteger(n) && n >= 0);
  requireValid(counts.events === counts.revisions && counts.subjects <= counts.revisions
    && counts.operations <= counts.revisions);
  requireValid(Array.isArray(files) && files.length === names.length);
  const lines = [counts.revisions, counts.operations, counts.events];
  files.forEach((file, i) => {
    exact(file, ["name", "lines", "bytes", "sha256"]);
    requireValid(file.name === names[i] && file.lines === lines[i]
      && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && matches(file.sha256, SHA256_HEX_PATTERN));
  });
  return manifest;
}

// Never split the input or preallocate from untrusted manifest counts.
function rows<T extends { sequence: number }>(text: string, entry: ArchiveFileEntry, limits: Limits): T[] {
  requireValid(typeof text === "string" && text.length <= entry.bytes);
  const hash = createHash("sha256");
  const cap = maxArchiveLineBytes(limits);
  const result: T[] = [];
  let start = 0;
  let bytes = 0;
  while (start < text.length) {
    // Each UTF-16 code unit needs at least one UTF-8 byte. Bound even the
    // search for LF, then check the exact byte count before parsing.
    let end = start;
    while (end < text.length && end - start <= cap && text.charCodeAt(end) !== 10) end++;
    requireValid(end > start && result.length < entry.lines);
    const line = text.slice(start, end);
    const row = parseLine(line, limits) as T;
    requireValid(end < text.length);
    requireValid(row?.sequence === result.length + 1);
    bytes += Buffer.byteLength(line) + 1;
    hash.update(line).update("\n");
    result.push(row);
    start = end + 1;
  }
  requireValid(result.length === entry.lines && bytes === entry.bytes && hash.digest("hex") === entry.sha256);
  return result;
}

function verifyRevisions(revisions: readonly StoredRevision[], limits: Limits): number {
  const heads = new Map<string, StoredRevision>();
  const ids = new Set<string>();
  for (const row of revisions) {
    exact(row, ["sequence", "recordType", "subjectId", "revisionId", "previousRevisionId",
      "operationRef", "sha256", "record"]);
    const { record, subjectId, revisionId, previousRevisionId } = row;
    checkRecordSize(record, limits);
    requireValid(validateCanonicalRecord(record).valid && canonicalDigest(record) === row.sha256
      && record.recordType === row.recordType && record.revisionId === revisionId
      && subjectIdOf(record) === subjectId && previousRevisionOf(record) === previousRevisionId);
    const head = heads.get(subjectId);
    requireValid(!ids.has(revisionId) && (head?.revisionId ?? null) === previousRevisionId
      && (!head || head.recordType === row.recordType));
    ids.add(revisionId);
    heads.set(subjectId, row);
  }
  return heads.size;
}

// Each operation consumes one contiguous slice of both other files, in request order.
// Rebuild the request as well: otherwise a rehashed archive could poison replay.
function verifyOperations({ revisions, operations, events }: ArchiveContents, limits: Limits): void {
  const seen = new Set<string>();
  let cursor = 0;
  for (const op of operations) {
    exact(op, ["sequence", "operationRef", "type", "actorId", "capabilityId", "requestDigest",
      "committedAt", "revisions", "events"]);
    const { operationRef, actorId, capabilityId, type, committedAt, revisions: refs } = op;
    requireValid(matches(operationRef, OPERATION_REF_PATTERN) && !seen.has(operationRef)
      && matches(actorId, ACTOR_ID_PATTERN) && matches(capabilityId, CAPABILITY_ID_PATTERN)
      && matches(committedAt, ISO_INSTANT_PATTERN) && new Date(committedAt).toISOString() === committedAt
      && (type === "records.create" || type === "records.revise")
      && Array.isArray(refs) && refs.length > 0);
    seen.add(operationRef);
    if (refs.length > limits.maxRecordsPerOperation) {
      throw new PersistenceError("limit-exceeded", "Too many revisions in operation", {
        limit: "maxRecordsPerOperation", max: limits.maxRecordsPerOperation, actual: refs.length,
      });
    }
    exact(op.events, ["first", "last"]);
    requireValid(op.events.first === cursor + 1 && op.events.last === cursor + refs.length
      && op.events.last <= events.length);
    const evidenceRef = events[cursor].evidenceRef;
    requireValid(evidenceRef === null || (matches(evidenceRef, EVIDENCE_REF_PATTERN)
      && evidenceRef.length <= EVIDENCE_REF_MAX_LENGTH));
    const expectedHeads: Record<string, string | null> = Object.create(null);
    const records = [];
    for (const ref of refs) {
      const row = revisions[cursor];
      const event = events[cursor++];
      const { recordType, subjectId, revisionId, previousRevisionId } = row;
      const target: RevisionRef = { recordType, subjectId, revisionId, previousRevisionId };
      requireValid(row.operationRef === operationRef && !Object.hasOwn(expectedHeads, subjectId)
        && (previousRevisionId === null) === (type === "records.create")
        && canonicalize(ref) === canonicalize(target));
      const expected: HistoryEvent = {
        sequence: cursor, operationRef, actorId, capabilityId, target, type: HISTORY_EVENT_TYPE[type],
        at: committedAt, outcome: "succeeded", evidenceRef,
      };
      requireValid(canonicalize(event) === canonicalize(expected));
      expectedHeads[subjectId] = previousRevisionId;
      records.push(row.record);
    }
    const request = { operationRef, type, records, expectedHeads };
    // Omitted evidence and explicit null have the same digest. The smaller input
    // may have been exactly at the byte limit before normalization.
    checkWriteRequest(evidenceRef === null ? request : { ...request, evidenceRef }, limits);
    requireValid(op.requestDigest === canonicalDigest({ actorId, request: { ...request, evidenceRef } }));
  }
  requireValid(cursor === revisions.length);
}

export function readArchive(archive: Archive, overrides?: Partial<Limits>): ArchiveContents {
  const limits = resolveLimits(overrides);
  try {
    exact(archive, ["manifest", "files"]);
    const { files } = archive;
    exact(files, ARCHIVE_FILES);
    const manifest = parseManifest(archive.manifest, ARCHIVE_FILES, limits);
    const [rev, ops, history] = manifest.files;
    const revisions = rows<StoredRevision>(files[rev.name], rev, limits);
    requireValid(verifyRevisions(revisions, limits) === manifest.counts.subjects);
    const operations = rows<LedgerEntry>(files[ops.name], ops, limits);
    const events = rows<HistoryEvent>(files[history.name], history, limits);
    const contents = { manifest, revisions, operations, events };
    verifyOperations(contents, limits);
    return contents;
  } catch (error) {
    if (error instanceof PersistenceError && error.code === "limit-exceeded") throw error;
    return invalid();
  }
}

async function snapshot(reader: StoreReader): Promise<Archive> {
  const counts = await reader.counts();
  async function file(total: number, list: (after: number) => Promise<readonly unknown[]>): Promise<string> {
    const pages = [];
    for (let after = 0; after < total;) {
      const page = await list(after);
      if (!page.length || page.length > total - after) throw new PersistenceError("integrity", "Missing archive rows");
      pages.push(page.map(row => canonicalize(row) + "\n").join(""));
      after += page.length;
    }
    return pages.join("");
  }
  const [rev, ops, history] = ARCHIVE_FILES;
  const files = {
    [rev]: await file(counts.revisions, after => reader.listRevisions(after, MAX_PAGE)),
    [ops]: await file(counts.operations, after => reader.listOperations(after, MAX_PAGE)),
    [history]: await file(counts.events, after => reader.listEvents(after, MAX_PAGE)),
  };
  const lines = [counts.revisions, counts.operations, counts.events];
  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, counts,
    files: ARCHIVE_FILES.map((name, i) => ({
      name, lines: lines[i], bytes: Buffer.byteLength(files[name]), sha256: sha256Hex(files[name]),
    })),
  };
  return { files, manifest: canonicalize(manifest) + "\n" };
}

function failure(error: unknown) {
  const problem = error instanceof PersistenceError ? error : new PersistenceError("internal", "Archive operation failed");
  return { status: problem.status, error: problem.toInfo() };
}

export function createArchiveService(options: ArchiveOptions): ArchiveService {
  const { store, authorizer, clock = () => new Date().toISOString() } = options;
  const limits = resolveLimits(options.limits);
  function authorize(actor: unknown, capability: unknown, action: "archive.export" | "archive.import") {
    const decision = authorizer.authorize({ actor, capability, action, targets: [], at: clock() });
    if (!decision.allowed) throw new PersistenceError("denied", "Archive access denied", { reason: decision.reason });
  }
  return {
    async exportArchive(actor, capability) {
      try {
        authorize(actor, capability, "archive.export");
        const archive = await store.read(snapshot);
        const { manifest } = readArchive(archive, limits);
        return { status: "succeeded", archive, manifest };
      } catch (error) {
        return failure(error);
      }
    },
    async importArchive(actor, capability, archive) {
      try {
        authorize(actor, capability, "archive.import");
        const { manifest, revisions, operations, events } = readArchive(archive, limits);
        await store.transact(async tx => {
          authorize(actor, capability, "archive.import");
          const counts = await tx.counts();
          if (Object.values(counts).some(n => n !== 0)) {
            throw new PersistenceError("store-not-empty", "Restore requires an empty store");
          }
          for (let i = 0; i < revisions.length; i += MAX_PAGE) await tx.appendRevisions(revisions.slice(i, i + MAX_PAGE));
          for (let i = 0; i < events.length; i += MAX_PAGE) await tx.appendEvents(events.slice(i, i + MAX_PAGE));
          for (const entry of operations) await tx.appendOperation(entry);
        });
        return { status: "succeeded", counts: manifest.counts };
      } catch (error) {
        return failure(error);
      }
    },
  };
}

// The port calls records "revisions" and history "events". Support both sets
// of filenames on disk, with exactly one ordered file list per manifest.
const RECORD_FILES = ["records.jsonl", "operations.jsonl", "history.jsonl"] as const;

function renameManifest(text: string, from: readonly string[], to: readonly string[]): string {
  const manifest = parseManifest(text, from, resolveLimits());
  return canonicalize({
    ...manifest, files: manifest.files.map((entry, i) => ({ ...entry, name: to[i] })),
  }) + "\n";
}

export async function writeArchiveDir(dir: string, archive: Archive,
  layout: "revisions" | "records" = "revisions"): Promise<void> {
  try {
    for await (const _ of await opendir(dir)) invalid();
    const names = layout === "records" ? RECORD_FILES : ARCHIVE_FILES;
    const manifest = renameManifest(archive.manifest, ARCHIVE_FILES, names);
    exact(archive.files, ARCHIVE_FILES);
    const data = ARCHIVE_FILES.map(name => archive.files[name]);
    requireValid(data.every(text => typeof text === "string" && text.isWellFormed()));
    for (const [i, name] of names.entries()) {
      await writeFile(join(dir, name), data[i], { flag: "wx" });
    }
    await writeFile(join(dir, ARCHIVE_MANIFEST_FILE), manifest, { flag: "wx" });
  } catch (error) {
    if (error instanceof PersistenceError) throw error;
    throw new PersistenceError("unavailable", "Cannot write archive directory");
  }
}

export async function readArchiveDir(dir: string): Promise<Archive> {
  try {
    const found = new Set<string>();
    for await (const item of await opendir(dir)) {
      requireValid(item.isFile() && found.size < 4);
      found.add(item.name);
    }
    const names = found.has(RECORD_FILES[0]) ? RECORD_FILES : ARCHIVE_FILES;
    requireValid(found.has(ARCHIVE_MANIFEST_FILE) && names.every(name => found.has(name)));
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const read = async (name: string) => decoder.decode(await readFile(join(dir, name)));
    const text = await read(ARCHIVE_MANIFEST_FILE);
    const manifest = names === ARCHIVE_FILES ? text : renameManifest(text, names, ARCHIVE_FILES);
    return {
      manifest,
      files: {
        [ARCHIVE_FILES[0]]: await read(names[0]),
        [ARCHIVE_FILES[1]]: await read(names[1]),
        [ARCHIVE_FILES[2]]: await read(names[2]),
      },
    };
  } catch {
    return invalid();
  }
}
