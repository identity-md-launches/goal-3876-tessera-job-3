import {
  ACTOR_ID_PATTERN, CAPABILITY_ACTIONS, CAPABILITY_ID_PATTERN, ISO_INSTANT_PATTERN,
  MAX_CAPABILITY_SUBJECTS, SUBJECT_FIELDS,
  type Authorizer, type AuthzDecision, type AuthzRequest, type Capability,
  type DenyReason, type Grants, type RecordType,
} from "./contracts.js";

const fields = new Set(["id", "actorId", "actions", "recordTypes", "subjects", "notBefore", "expiresAt"]);
const types = Object.keys(SUBJECT_FIELDS) as RecordType[];

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid capability grant");
}

function object(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Never invoke caller getters or consult inherited policy fields.
function data(value: object, key: PropertyKey): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  requireValid(field?.enumerable && Object.hasOwn(field, "value"));
  return field.value;
}

function instant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT_PATTERN.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function list<T extends string = string>(
  value: unknown, maximum: number, choices?: readonly T[],
): readonly T[] {
  requireValid(Array.isArray(value));
  const length = value.length;
  requireValid(Number.isSafeInteger(length) && length > 0 && length <= maximum);
  const result = new Set<T>();
  for (let i = 0; i < length; i++) {
    const item = data(value, i);
    requireValid(typeof item === "string" && !/[\uD800-\uDFFF]/u.test(item));
    requireValid(!choices || choices.includes(item as T));
    result.add(item as T);
  }
  requireValid(result.size === length && Reflect.ownKeys(value).length === length + 1);
  return Object.freeze([...result]);
}

function snapshot(value: unknown): Capability {
  requireValid(object(value));
  const proto = Object.getPrototypeOf(value);
  requireValid(proto === null || proto === Object.prototype);
  const input: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    requireValid(typeof key === "string" && fields.has(key));
    input[key] = data(value, key);
  }
  const { id, actorId, notBefore, expiresAt } = input;
  requireValid(typeof id === "string" && CAPABILITY_ID_PATTERN.test(id));
  requireValid(typeof actorId === "string" && ACTOR_ID_PATTERN.test(actorId));
  requireValid(notBefore === undefined || instant(notBefore));
  requireValid(!("notBefore" in input) || notBefore !== undefined);
  requireValid(expiresAt === undefined || instant(expiresAt));
  requireValid(!("expiresAt" in input) || expiresAt !== undefined);
  requireValid(notBefore === undefined || expiresAt === undefined || notBefore < expiresAt);

  return Object.freeze({
    id, actorId,
    actions: list(input.actions, CAPABILITY_ACTIONS.length, CAPABILITY_ACTIONS),
    recordTypes: input.recordTypes === "*" ? "*" as const : list(input.recordTypes, types.length, types),
    ...("subjects" in input ? { subjects: list(input.subjects, MAX_CAPABILITY_SUBJECTS) } : {}),
    ...(notBefore === undefined ? {} : { notBefore }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });
}

function deny(reason: DenyReason): AuthzDecision {
  return { allowed: false, reason, message: `Authorization denied (${reason})` };
}

/**
 * Only the trusted host configures grants. Their original references serve as
 * handles; decisions always use private immutable copies of the policy.
 */
export function createAuthorizer(grants: Grants): Authorizer {
  const issued = new WeakMap<object, Capability>();
  const ids = new Set<string>();
  try {
    requireValid(Array.isArray(grants));
    for (let i = 0; i < grants.length; i++) {
      const handle = data(grants, i);
      requireValid(object(handle));
      const grant = snapshot(handle);
      requireValid(!ids.has(grant.id) && !issued.has(handle));
      ids.add(grant.id);
      issued.set(handle, grant);
    }
  } catch {
    throw new TypeError("Invalid or duplicate capability grant");
  }

  function authorize(request: AuthzRequest): AuthzDecision {
    let actorId: unknown;
    try {
      const actor = request.actor;
      if (!object(actor)) return deny("no-actor");
      actorId = data(actor, "id");
      if (typeof actorId !== "string" || !ACTOR_ID_PATTERN.test(actorId)) return deny("no-actor");
    } catch {
      return deny("no-actor");
    }

    try {
      const handle = request.capability;
      if (handle === undefined || handle === null) return deny("no-capability");
      if (!object(handle)) return deny("malformed");
      const presented = snapshot(handle);
      const grant = issued.get(handle);
      // Fixed field order and only strings and ordered string lists make
      // equality of these snapshots equivalent to canonical JSON equality.
      if (!grant || JSON.stringify(presented) !== JSON.stringify(grant)) return deny("unknown-capability");
      if (actorId !== grant.actorId) return deny("actor-mismatch");
      const action = request.action;
      if (!grant.actions.includes(action)) return deny("action-not-granted");

      const targets = request.targets;
      if (!Array.isArray(targets)) return deny("malformed");
      const count = targets.length;
      const archive = action === "archive.import" || action === "archive.export";
      if (!Number.isSafeInteger(count) || count < 0 || archive !== (count === 0)) return deny("malformed");
      if (archive && grant.recordTypes !== "*") return deny("type-out-of-scope");
      const subjects = grant.subjects && new Set(grant.subjects);
      if (archive && subjects) return deny("subject-out-of-scope");
      let outside = false;
      for (let i = 0; i < count; i++) {
        const target = data(targets, i);
        if (!object(target)) return deny("malformed");
        const type = data(target, "recordType");
        if (typeof type !== "string" || !Object.hasOwn(SUBJECT_FIELDS, type)
          || (grant.recordTypes !== "*" && !grant.recordTypes.includes(type as RecordType))) {
          return deny("type-out-of-scope");
        }
        const subject = data(target, "subjectId");
        if (typeof subject !== "string" || /[\uD800-\uDFFF]/u.test(subject)) return deny("malformed");
        if (subjects && !subjects.has(subject)) outside = true;
      }
      if (outside) return deny("subject-out-of-scope");
      const at = request.at;
      if (!instant(at)) return deny("malformed");
      if (grant.notBefore && at < grant.notBefore) return deny("not-yet-valid");
      if (grant.expiresAt && at >= grant.expiresAt) return deny("expired");
      return { allowed: true, actorId, capabilityId: grant.id };
    } catch {
      return deny("malformed");
    }
  }

  return Object.freeze({ authorize });
}
