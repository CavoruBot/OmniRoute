import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const { default: BetterSqlite } = await import("better-sqlite3");
const { createBetterSqliteAdapter } =
  await import("../../src/lib/db/adapters/betterSqliteAdapter.ts");
const { createNodeSqliteAdapter } = await import("../../src/lib/db/adapters/nodeSqliteAdapter.ts");
const lockPredicates = await import("./helpers/callLogByteBudgetLockPredicates.ts");

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-lock-probe-"));

function removeTemporaryDirectory(): void {
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
}

test.after(removeTemporaryDirectory);

test("better-sqlite3 immediate() holds the write lock against a second connection", () => {
  const filePath = path.join(temporaryDirectory, "better.sqlite");
  const adapter = createBetterSqliteAdapter(new BetterSqlite(filePath));
  adapter.exec("CREATE TABLE probe (id INTEGER)");
  const isWriteLockAvailable = lockPredicates.isWriteLockAvailableWithBetterSqlite;
  try {
    assert.equal(
      lockPredicates.hasWriteLockDuringImmediate(adapter, isWriteLockAvailable, filePath),
      true
    );
    assert.equal(isWriteLockAvailable(filePath), true);
  } finally {
    adapter.close();
  }
});

test("node:sqlite immediate() holds the write lock against a second connection", async () => {
  const filePath = path.join(temporaryDirectory, "node.sqlite");
  const adapter = await createNodeSqliteAdapter(filePath);
  adapter.exec("CREATE TABLE probe (id INTEGER)");
  const isWriteLockAvailable = lockPredicates.isWriteLockAvailableWithNodeSqlite;
  try {
    assert.equal(
      lockPredicates.hasWriteLockDuringImmediate(adapter, isWriteLockAvailable, filePath),
      true
    );
    assert.equal(isWriteLockAvailable(filePath), true);
  } finally {
    adapter.close();
  }
});
