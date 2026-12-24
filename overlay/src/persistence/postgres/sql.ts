/**
 * Transactions over an injected SqlClient: opening statements, error
 * translation and retries. Knows nothing about records or tables.
 */
import { PersistenceError, type SqlClient, type SqlQueryable } from "../contracts.js";

/**
 * First statements of a writer. READ COMMITTED takes a new snapshot per statement,
 * so everything read after the lock is granted includes the previous writer's
 * commit. Under a stricter level the snapshot could predate the wait.
 */
export const WRITER: readonly string[] = Object.freeze([
  "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
  "LOCK TABLE tessera_lock IN EXCLUSIVE MODE",
]);

/** One snapshot for the whole transaction. Takes no lock that a writer holds. */
export const READER: readonly string[] = Object.freeze([
  "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
]);

export const integrity = (message: string): PersistenceError => new PersistenceError("integrity", message);

interface Failure {
  readonly error: PersistenceError;
  /** The database rolled the transaction back and running it again may succeed. */
  readonly retryable: boolean;
}

// SQLSTATE classes and codes that mean the data or schema is wrong. Every other error
// (connection, resources, shutdown, permission, unknown) means the store is unavailable.
const INTEGRITY = /^(22|23|42(?!501)|54|XX00[12])/;

/**
 * Driver errors can quote parameters, and so record content: only the error code
 * is carried over, never the message or the error itself.
 */
function translate(error: unknown): Failure {
  if (error instanceof PersistenceError) return { error, retryable: false };
  const raw = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const code = typeof raw === "string" && /^[A-Z0-9_]{1,40}$/.test(raw) ? raw : null;
  const details = code === null ? undefined : { sqlstate: code };
  if (code !== null && code.length === 5 && INTEGRITY.test(code)) {
    return { error: new PersistenceError("integrity", "the database rejected the data or its schema", details), retryable: false };
  }
  return {
    error: new PersistenceError("unavailable", "the database could not complete the transaction", details),
    retryable: code === "40001" || code === "40P01",
  };
}

/**
 * The statements of one transaction. PostgreSQL answers COMMIT of an aborted
 * transaction with a silent ROLLBACK, so the first failure is kept: every later
 * statement repeats it and the transaction cannot be reported as committed.
 */
export class Session {
  #failure: Failure | undefined;
  readonly #tx: SqlQueryable;

  constructor(tx: SqlQueryable) {
    this.#tx = tx;
  }

  get failure(): Failure | undefined {
    return this.#failure;
  }

  check(): void {
    if (this.#failure !== undefined) throw this.#failure.error;
  }

  /** Marks the transaction as failed and returns the error to throw. */
  fail(error: unknown): PersistenceError {
    this.#failure ??= translate(error);
    return this.#failure.error;
  }

  async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    this.check();
    try {
      return (await this.#tx.query<R>(sql, params)).rows;
    } catch (error) {
      throw this.fail(error);
    }
  }
}

/**
 * Runs `opening` and then fn in one transaction, from the start again after a
 * serialization failure or deadlock, at most `retries` times. An error fn throws
 * is rethrown as it is.
 */
export async function inTransaction<T>(
  client: SqlClient, opening: readonly string[], retries: number, fn: (session: Session) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const run: { session?: Session; thrown?: { error: unknown }; finished: boolean } = { finished: false };
    try {
      return await client.transaction(async (tx) => {
        const session = run.session = new Session(tx);
        for (const sql of opening) await session.query(sql);
        let result: T;
        try {
          result = await fn(session);
        } catch (error) {
          run.thrown = { error };
          throw error;
        }
        session.check();
        run.finished = true;
        return result;
      });
    } catch (error) {
      const failure = run.session?.failure ?? (run.thrown === undefined ? translate(error) : undefined);
      if (failure?.retryable) {
        if (attempt < retries) continue;
        throw new PersistenceError("unavailable", "the transaction kept failing to serialize", failure.error.details);
      }
      if (run.thrown !== undefined) throw run.thrown.error;
      if (run.finished && failure?.error.code === "unavailable") {
        throw new PersistenceError("unavailable",
          "the commit was not confirmed, so its outcome is unknown until it is read back", failure.error.details);
      }
      throw failure!.error;
    }
  }
}
