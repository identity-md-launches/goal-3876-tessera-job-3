import { validateCanonicalRecord } from "../contracts/canonical/index.js";
import {
  EVIDENCE_REF_MAX_LENGTH, EVIDENCE_REF_PATTERN, HISTORY_EVENT_TYPE, MAX_PAGE,
  OPERATION_ACTION, OPERATION_REF_PATTERN, OPERATION_TYPES, PersistenceError,
  previousRevisionOf, subjectIdOf,
  type ActorId, type CanonicalRecord, type LedgerEntry, type OperationLookup, type OperationReceipt,
  type OperationResult, type OperationsOptions, type OperationsService, type RevisionId, type RevisionRef,
  type Store, type StoreReader, type StoreTransaction, type WriteRequest,
} from "./contracts.js";
import { canonicalDigest, canonicalize } from "./jcs.js";
import { checkWriteRequest, resolveLimits } from "./limits.js";

export function requestDigest(actorId: ActorId, request: WriteRequest): string {
  return canonicalDigest({ actorId, request: { ...request, evidenceRef: request.evidenceRef ?? null } });
}

function invalid(message: string): never {
  throw new PersistenceError("invalid-request", message);
}

function reference(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("Expected a write request");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) invalid("Expected a plain object");
  const ref = Object.getOwnPropertyDescriptor(input, "operationRef")?.value;
  if (typeof ref !== "string" || !OPERATION_REF_PATTERN.test(ref)) invalid("Invalid operation reference");
  return ref;
}

// Called only on a private copy parsed from bounded canonical JSON.
function validate(request: WriteRequest, ref: string): RevisionRef[] {
  const { type, records, expectedHeads, evidenceRef } = request;
  const keys = ["operationRef", "type", "records", "expectedHeads", "evidenceRef"];
  if (request.operationRef !== ref || Object.keys(request).some(key => !keys.includes(key))
    || !OPERATION_TYPES.includes(type) || !Array.isArray(records) || !records.length
    || !expectedHeads || typeof expectedHeads !== "object" || Array.isArray(expectedHeads)) {
    invalid("Invalid write request shape");
  }
  if (evidenceRef != null && (typeof evidenceRef !== "string"
    || evidenceRef.length > EVIDENCE_REF_MAX_LENGTH || !EVIDENCE_REF_PATTERN.test(evidenceRef))) {
    invalid("Invalid evidence reference");
  }
  const subjects = new Set<string>();
  const ids = new Set<string>();
  const revisions: RevisionRef[] = [];
  for (const [index, record] of records.entries()) {
    const result = validateCanonicalRecord(record);
    if (!result.valid) {
      throw new PersistenceError("invalid-record", "Invalid canonical record", {
        issues: result.errors.map(({ path, keyword }) => ({ path: "/records/" + index + path, keyword })),
      });
    }
    const subjectId = subjectIdOf(record);
    const previousRevisionId = previousRevisionOf(record);
    const { recordType, revisionId } = record;
    if (subjects.has(subjectId) || ids.has(revisionId)) invalid("Duplicate subject or revision");
    subjects.add(subjectId);
    ids.add(revisionId);
    if (!Object.hasOwn(expectedHeads, subjectId) || expectedHeads[subjectId] !== previousRevisionId
      || (type === "records.create") !== (previousRevisionId === null)) {
      invalid("Expected head must match the operation and predecessor");
    }
    revisions.push({ recordType, subjectId, revisionId, previousRevisionId });
  }
  if (Object.keys(expectedHeads).length !== subjects.size) invalid("Unexpected head entry");
  return revisions;
}

function failure(operationRef: string | null, cause: unknown): OperationResult {
  const error = cause instanceof PersistenceError ? cause
    : new PersistenceError("internal", "Operation failed");
  return { status: error.status, operationRef, error: error.toInfo() };
}

function reused(): PersistenceError {
  return new PersistenceError("operation-ref-reused", "Reference belongs to a different request");
}

function incomplete(): PersistenceError {
  return new PersistenceError("incomplete", "Stored operation has incomplete effects");
}

async function verified(reader: StoreReader, entry: LedgerEntry): Promise<OperationReceipt> {
  const { sequence: _, ...receipt } = entry;
  const { revisions, events, operationRef } = receipt;
  if (!revisions.length || events.last - events.first + 1 !== revisions.length) throw incomplete();
  const records: CanonicalRecord[] = [];
  const expectedHeads: Record<string, RevisionId | null> = Object.create(null);
  let evidenceRef: string | null = null;
  for (let i = 0; i < revisions.length; i += MAX_PAGE) {
    const batch = revisions.slice(i, i + MAX_PAGE);
    const ids = await reader.existingRevisions(batch.map(r => r.revisionId));
    const page = await reader.listEvents(events.first + i - 1, batch.length);
    const rows = await reader.listRevisions(events.first + i - 1, batch.length);
    if (page.length !== batch.length || rows.length !== batch.length) throw incomplete();
    for (const [j, target] of batch.entries()) {
      const row = rows[j];
      const sequence = events.first + i + j;
      if (sequence === events.first) evidenceRef = page[j].evidenceRef;
      const expected = {
        sequence, operationRef, target, actorId: receipt.actorId, capabilityId: receipt.capabilityId,
        at: receipt.committedAt, type: HISTORY_EVENT_TYPE[receipt.type], outcome: "succeeded", evidenceRef,
      };
      if (!ids.has(target.revisionId) || row.sequence !== sequence || row.operationRef !== operationRef
        || row.revisionId !== target.revisionId || row.subjectId !== target.subjectId
        || row.recordType !== target.recordType || row.previousRevisionId !== target.previousRevisionId
        || row.sha256 !== canonicalDigest(row.record) || canonicalize(page[j]) !== canonicalize(expected)) {
        throw incomplete();
      }
      records.push(row.record);
      expectedHeads[target.subjectId] = target.previousRevisionId;
    }
  }
  // Bind even a consistent change to every event's evidence to the original request.
  if (receipt.requestDigest !== requestDigest(receipt.actorId, {
    operationRef, type: receipt.type, records, expectedHeads, evidenceRef,
  })) throw incomplete();
  return receipt;
}

async function replay(reader: StoreReader, entry: LedgerEntry, digest: string): Promise<OperationResult> {
  if (entry.requestDigest !== digest) throw reused();
  return { status: "succeeded", operationRef: entry.operationRef, replayed: true,
    receipt: await verified(reader, entry) };
}

async function apply(tx: StoreTransaction, request: WriteRequest,
  identity: Pick<OperationReceipt, "actorId" | "capabilityId" | "requestDigest" | "revisions">,
  committedAt: string): Promise<OperationResult> {
  const { operationRef, type, records } = request;
  const { revisions, actorId, capabilityId } = identity;
  const entry = await tx.operation(operationRef);
  if (entry) return replay(tx, entry, identity.requestDigest);

  if ((await tx.existingRevisions(revisions.map(r => r.revisionId))).size) {
    throw new PersistenceError("revision-exists", "Revision already stored");
  }
  const heads = await tx.heads(revisions.map(r => r.subjectId));
  for (const [index, revision] of revisions.entries()) {
    const head = heads.get(revision.subjectId);
    const actual = head?.revisionId ?? null;
    const expected = revision.previousRevisionId;
    if (actual !== expected || (head && head.recordType !== revision.recordType)) {
      throw new PersistenceError("stale-revision", "Subject head changed", { index, expected, actual });
    }
  }

  const counts = await tx.counts();
  const events = { first: counts.events + 1, last: counts.events + records.length };
  const receipt = { ...identity, operationRef, type, committedAt, events };
  await tx.appendRevisions(records.map((record, i) => ({
    ...revisions[i], sequence: counts.revisions + i + 1, operationRef, record, sha256: canonicalDigest(record),
  })));
  await tx.appendEvents(revisions.map((target, i) => ({
    sequence: events.first + i, operationRef, actorId, capabilityId, target,
    type: HISTORY_EVENT_TYPE[type], at: committedAt, outcome: "succeeded" as const,
    evidenceRef: request.evidenceRef ?? null,
  })));
  await tx.appendOperation({ ...receipt, sequence: counts.operations + 1 });
  return { status: "succeeded", operationRef, replayed: false, receipt };
}

async function commit(store: Store, ref: string, digest: string,
  work: (tx: StoreTransaction) => Promise<OperationResult>): Promise<OperationResult> {
  let completed = false;
  try {
    return await store.transact(async tx => {
      completed = false;
      const result = await work(tx);
      completed = true;
      return result;
    });
  } catch (cause) {
    // A lost COMMIT response can follow a successful callback. Only a
    // matching durable receipt confirms success. Never retry a blind append.
    if (completed) {
      try {
        return await store.read(async reader => {
          const entry = await reader.operation(ref);
          return entry ? replay(reader, entry, digest) : failure(ref, cause);
        });
      } catch (error) {
        return failure(ref, error);
      }
    }
    return failure(ref, cause);
  }
}

async function waitForResult(work: Promise<OperationResult>, ref: string, ms: number,
  signal?: AbortSignal): Promise<OperationResult> {
  const timeout = failure(ref, new PersistenceError("timeout", "Check status for the final outcome"));
  if (signal?.aborted || ms <= 0) return timeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  const deadline = new Promise<OperationResult>(resolve => {
    abort = () => resolve(timeout);
    timer = setTimeout(abort, ms);
  });
  try {
    signal?.addEventListener("abort", abort, { once: true });
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function createOperations({ store, authorizer, limits: overrides,
  clock = () => new Date().toISOString(), timeoutMs = 30_000 }: OperationsOptions): OperationsService {
  const limits = resolveLimits(overrides);
  const pending = new Map<string, string>();

  return {
    async write(actor, capability, input, options = {}) {
      let ref: string | null = null;
      try {
        ref = reference(input);
        checkWriteRequest(input, limits);
        const request: WriteRequest = JSON.parse(canonicalize(input));
        const revisions = validate(request, ref);
        function authorize(at: string) {
          const decision = authorizer.authorize({
            actor, capability, action: OPERATION_ACTION[request.type], at,
            targets: revisions.map(({ recordType, subjectId }) => ({ recordType, subjectId })),
          });
          if (!decision.allowed) {
            throw new PersistenceError("denied", "Write denied", { reason: decision.reason });
          }
          return decision;
        }
        const { actorId, capabilityId } = authorize(clock());
        const digest = requestDigest(actorId, request);
        const active = pending.get(ref);
        if (active !== undefined) {
          if (active !== digest) throw reused();
          throw new PersistenceError("in-progress", "Operation already in progress");
        }
        const ms = options.timeoutMs ?? timeoutMs;
        const signal = options.signal;
        pending.set(ref, digest);
        const work = commit(store, ref, digest, tx => {
          // A queued writer or serialization retry may outlive its grant.
          const at = clock();
          const current = authorize(at);
          if (current.actorId !== actorId || current.capabilityId !== capabilityId) {
            throw new PersistenceError("denied", "Write identity changed");
          }
          return apply(tx, request, { actorId, capabilityId, revisions, requestDigest: digest }, at);
        })
          .finally(() => pending.delete(request.operationRef));
        return await waitForResult(work, ref, ms, signal);
      } catch (error) {
        return failure(ref, error);
      }
    },

    async status(ref): Promise<OperationLookup> {
      if (pending.has(ref)) return { status: "pending" };
      return store.read(async reader => {
        const entry = await reader.operation(ref);
        if (!entry) return { status: "unknown" };
        try {
          return { status: "succeeded", receipt: await verified(reader, entry) };
        } catch (error) {
          if (error instanceof PersistenceError && error.code === "incomplete") {
            return { status: "partial", error: error.toInfo() };
          }
          throw error;
        }
      });
    },
  };
}
