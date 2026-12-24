/**
 * In-memory reference implementation of the Store port (contracts.ts).
 *
 * Rows are held as canonical JSON text and parsed on every read, so no object
 * passed in or handed out aliases stored data. Writers are serialized by a
 * promise chain. A transaction writes to a private copy of the state that is
 * published only when its callback resolves; a published state is never
 * mutated again, which is what gives readers their snapshot. Nothing is durable.
 */
import { createHash } from "node:crypto";
import {
  MAX_PAGE,
  PersistenceError,
  type Head,
  type HistoryEvent,
  type LedgerEntry,
  type Store,
  type StoredRevision,
  type StoreReader,
  type StoreTransaction,
} from "./contracts.js";

interface State {
  readonly revisions: string[];
  readonly operations: string[];
  readonly events: string[];
  /** revisionId to index in revisions. */
  readonly revisionIds: Map<string, number>;
  /** operationRef to index in operations. */
  readonly operationRefs: Map<string, number>;
  readonly heads: Map<string, Head>;
}

const emptyState = (): State => ({
  revisions: [], operations: [], events: [], revisionIds: new Map(), operationRefs: new Map(), heads: new Map(),
});

const copyState = (state: State): State => ({
  revisions: state.revisions.slice(),
  operations: state.operations.slice(),
  events: state.events.slice(),
  revisionIds: new Map(state.revisionIds),
  operationRefs: new Map(state.operationRefs),
  heads: new Map(state.heads),
});

const integrity = (message: string): PersistenceError => new PersistenceError("integrity", message);

// RFC 8785 for plain JSON data, private to this store so it stands alone. For
// such data JSON.stringify already formats strings and numbers as the RFC asks;
// only the member order has to be imposed.
function canonicalText(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value === "string" && !/\p{Surrogate}/u.test(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + Array.from(value, canonicalText).join(",") + "]";
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const object = value as Record<string, unknown>;
      return "{" + Object.keys(object).sort()
        .map((name) => canonicalText(name) + ":" + canonicalText(object[name])).join(",") + "}";
    }
  }
  throw integrity("stored data must be JSON");
}

/** The stored text of a row and a private parsed copy of it, the only form that is checked. */
function encode<T>(row: T): { text: string; copy: T } {
  let text: string;
  try {
    text = canonicalText(row);
  } catch {
    throw integrity("stored data must be JSON");
  }
  const copy = JSON.parse(text) as T;
  if (copy === null || typeof copy !== "object" || Array.isArray(copy)) throw integrity("a row must be an object");
  return { text, copy };
}

const decode = <T>(text: string): T => JSON.parse(text) as T;

function page<T>(rows: readonly string[], after: number, limit: number): T[] {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    throw new PersistenceError("invalid-request", "page bounds are out of range");
  }
  // Sequences are contiguous from 1, so sequence > after starts at index after.
  return rows.slice(after, after + limit).map((text) => decode<T>(text));
}

/** Read methods over whatever state() returns; state() throws once the handle is closed. */
function readerOf(state: () => State): StoreReader {
  return {
    async counts() {
      const s = state();
      return { revisions: s.revisions.length, subjects: s.heads.size, operations: s.operations.length, events: s.events.length };
    },
    async head(subjectId) {
      const head = state().heads.get(subjectId);
      return head === undefined ? null : { ...head };
    },
    async heads(subjectIds) {
      const { heads } = state();
      const found = new Map<string, Head>();
      for (const id of subjectIds) {
        const head = heads.get(id);
        if (head !== undefined) found.set(id, { ...head });
      }
      return found;
    },
    async revision(revisionId) {
      const s = state();
      const index = s.revisionIds.get(revisionId);
      return index === undefined ? null : decode<StoredRevision>(s.revisions[index]);
    },
    async existingRevisions(revisionIds) {
      const s = state();
      return new Set(revisionIds.filter((id) => s.revisionIds.has(id)));
    },
    async operation(operationRef) {
      const s = state();
      const index = s.operationRefs.get(operationRef);
      return index === undefined ? null : decode<LedgerEntry>(s.operations[index]);
    },
    async listRevisions(after, limit) {
      return page<StoredRevision>(state().revisions, after, limit);
    },
    async listOperations(after, limit) {
      return page<LedgerEntry>(state().operations, after, limit);
    },
    async listEvents(after, limit) {
      return page<HistoryEvent>(state().events, after, limit);
    },
  };
}

function appendRevision(s: State, row: StoredRevision): void {
  const { text, copy } = encode(row);
  if (copy.sequence !== s.revisions.length + 1) throw integrity("revision sequence is not contiguous");
  if (typeof copy.revisionId !== "string" || typeof copy.subjectId !== "string") throw integrity("revision row has no ids");
  if (s.revisionIds.has(copy.revisionId)) throw integrity("revision id is already stored");
  if (copy.record === undefined
    || copy.sha256 !== createHash("sha256").update(canonicalText(copy.record), "utf8").digest("hex")) {
    throw integrity("revision digest does not match its record");
  }
  s.revisionIds.set(copy.revisionId, s.revisions.length);
  s.revisions.push(text);
  s.heads.set(copy.subjectId, {
    recordType: copy.recordType, subjectId: copy.subjectId, revisionId: copy.revisionId, sequence: copy.sequence,
  });
}

function appendOperation(s: State, entry: LedgerEntry): void {
  const { text, copy } = encode(entry);
  if (copy.sequence !== s.operations.length + 1) throw integrity("ledger sequence is not contiguous");
  if (typeof copy.operationRef !== "string") throw integrity("ledger row has no operation reference");
  if (s.operationRefs.has(copy.operationRef)) throw integrity("operation reference is already stored");
  if (!Array.isArray(copy.revisions) || !copy.revisions.every((ref) => s.revisionIds.has(ref?.revisionId))) {
    throw integrity("ledger row names a revision that is not stored");
  }
  s.operationRefs.set(copy.operationRef, s.operations.length);
  s.operations.push(text);
}

function appendEvent(s: State, event: HistoryEvent): void {
  const { text, copy } = encode(event);
  if (copy.sequence !== s.events.length + 1) throw integrity("event sequence is not contiguous");
  if (!s.revisionIds.has(copy.target?.revisionId)) throw integrity("event names a revision that is not stored");
  s.events.push(text);
}

export function createMemoryStore(): Store {
  let published = emptyState();
  let closed = false;
  /** Resolves when every transaction queued so far has finished. */
  let tail: Promise<unknown> = Promise.resolve();

  const assertOpen = (): void => {
    if (closed) throw new PersistenceError("unavailable", "the store is closed");
  };
  const ended = (): PersistenceError => new PersistenceError("unavailable", "the transaction has ended");

  async function run<T>(fn: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    let staged = published;
    let open = true;
    let failure: { error: unknown } | undefined;
    const current = (): State => {
      if (!open) throw ended();
      if (failure !== undefined) throw failure.error;
      return staged;
    };
    // A rejected append poisons the transaction, as a failed statement does in SQL.
    const append = <R>(rows: () => Iterable<R>, one: (s: State, row: R) => void): void => {
      current();
      try {
        if (staged === published) staged = copyState(published);
        for (const row of rows()) one(staged, row);
      } catch (error) {
        failure = { error };
        throw error;
      }
    };
    const tx: StoreTransaction = Object.freeze({
      ...readerOf(current),
      async appendRevisions(rows: readonly StoredRevision[]) {
        append(() => rows, appendRevision);
      },
      async appendOperation(entry: LedgerEntry) {
        append(() => [entry], appendOperation);
      },
      async appendEvents(events: readonly HistoryEvent[]) {
        append(() => events, appendEvent);
      },
    });
    try {
      const result = await fn(tx);
      // Swallowing an integrity error inside fn must not commit what preceded it.
      if (failure !== undefined) throw failure.error;
      published = staged;
      return result;
    } finally {
      open = false;
    }
  }

  return Object.freeze<Store>({
    kind: "memory",
    async read<T>(fn: (snapshot: StoreReader) => Promise<T>): Promise<T> {
      assertOpen();
      const snapshot = published;
      let open = true;
      try {
        return await fn(Object.freeze(readerOf(() => {
          if (!open) throw ended();
          return snapshot;
        })));
      } finally {
        open = false;
      }
    },
    async transact<T>(fn: (tx: StoreTransaction) => Promise<T>): Promise<T> {
      assertOpen();
      const result = tail.then(() => run(fn));
      tail = result.catch(() => undefined);
      return result;
    },
    async close(): Promise<void> {
      closed = true;
      await tail;
    },
  });
}
