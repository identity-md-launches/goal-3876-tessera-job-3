import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

test("PGlite retains committed rows and rolls back a failed transaction across reopen", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tessera-pglite-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new PGlite(dir);
  try {
    await db.exec("CREATE TABLE records (id integer PRIMARY KEY)");
    await db.transaction(async (tx) => {
      await tx.query("INSERT INTO records VALUES (1)");
    });
    await assert.rejects(db.transaction(async (tx) => {
      await tx.query("INSERT INTO records VALUES (2)");
      await tx.query("INSERT INTO records VALUES (1)");
    }), { code: "23505" });
    assert.deepEqual((await db.query("SELECT id FROM records")).rows, [{ id: 1 }]);
  } finally {
    await db.close();
  }

  const reopened = new PGlite(dir);
  try {
    assert.deepEqual((await reopened.query("SELECT id FROM records")).rows, [{ id: 1 }]);
  } finally {
    await reopened.close();
  }
});
