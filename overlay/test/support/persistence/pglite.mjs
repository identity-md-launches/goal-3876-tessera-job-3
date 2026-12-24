// The embedded engine behind the SqlClient port: PostgreSQL compiled to WebAssembly,
// in memory without a directory and durable with one. One connection, so its
// transactions run one after another.
import { PGlite } from "@electric-sql/pglite";

export async function openPglite(dir) {
  const db = await PGlite.create(dir);
  return {
    query: (sql, params) => db.query(sql, params),
    transaction: (fn) => db.transaction((tx) => fn({ query: (sql, params) => tx.query(sql, params) })),
    close: async () => { if (!db.closed) await db.close(); },
  };
}
