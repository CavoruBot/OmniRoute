import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ZodError } from "zod";
import type { LockConnection } from "./helpers/callLogByteBudgetLockPredicates.ts";

const fixture = await import("./helpers/callLogByteBudgetFixture.ts");
const { default: BetterSqlite } = await import("better-sqlite3");
const { DatabaseSync } = await import("node:sqlite");
const { cleanupCallLogArtifactsOverByteBudget, rotateCallLogs } =
  await import("../../src/lib/usage/callLogs.ts");

const { callLogsDirectory, buildCallLogId, buildRelativePaths } = fixture;
const INVALID_SIZE_TEXT = "not-a-size";
const MEBIBYTE = 1024 * 1024;
const MILLISECONDS_PER_HOUR = 3_600_000;
const BUDGET_BYTES = 1;
const POSITIVE_SIZE_BYTES = 200;
const NEGATIVE_SIZE_BYTES = -100;
const MASKED_TOTAL_BUDGET_BYTES = 100;
// Two recorded sizes at INT64_MAX make the signed 64-bit SUM overflow. The literal
// is spliced into SQL because a JS number above MAX_SAFE_INTEGER loses precision.
const INT64_MAX_SIZE = "9223372036854775807";

function seedRowsWithInvalidOldestSize(): void {
  fixture.seedCallLogArtifacts({
    relativePaths: buildRelativePaths(3),
    sizeBytes: MEBIBYTE,
    shouldWriteFiles: true,
  });
  fixture.core
    .getDbInstance()
    .prepare("UPDATE call_logs SET artifact_size_bytes = ? WHERE id = ?")
    .run(INVALID_SIZE_TEXT, buildCallLogId(0));
}

function openWriteLockHolder(): LockConnection {
  const databasePath = path.join(fixture.testDataDirectory, "storage.sqlite");
  if (fixture.core.getDbInstance().driver === "node:sqlite") {
    return new DatabaseSync(databasePath);
  }
  return new BetterSqlite(databasePath);
}

function pruneOverBudget(): number {
  return cleanupCallLogArtifactsOverByteBudget(callLogsDirectory, BUDGET_BYTES);
}

function pruneWhileWriteLocked(): number {
  const lockHolder = openWriteLockHolder();
  try {
    lockHolder.exec("BEGIN IMMEDIATE");
    try {
      return pruneOverBudget();
    } finally {
      lockHolder.exec("ROLLBACK");
    }
  } finally {
    lockHolder.close();
  }
}

function pruneMaskedNegativeTotal(): number {
  return cleanupCallLogArtifactsOverByteBudget(callLogsDirectory, MASKED_TOTAL_BUDGET_BYTES);
}

test.beforeEach(fixture.resetByteBudgetTestEnvironment);

test.after(fixture.cleanupByteBudgetTestEnvironment);

function seedRowsWithOverflowingSizes(): void {
  fixture.seedCallLogArtifacts({
    relativePaths: buildRelativePaths(2),
    sizeBytes: POSITIVE_SIZE_BYTES,
    shouldWriteFiles: true,
  });
  fixture.core
    .getDbInstance()
    .prepare(`UPDATE call_logs SET artifact_size_bytes = ${INT64_MAX_SIZE} WHERE id IN (?, ?)`)
    .run(buildCallLogId(0), buildCallLogId(1));
}

test("an invalid recorded size fails closed with ZodError instead of returning 0", () => {
  seedRowsWithInvalidOldestSize();
  assert.throws(pruneOverBudget, ZodError);
  assert.equal(fixture.countReferencedCallLogs(), 3);
});

test("a negative recorded size cannot mask the total and fails closed", () => {
  fixture.seedCallLogArtifacts({
    relativePaths: buildRelativePaths(2),
    sizeBytes: POSITIVE_SIZE_BYTES,
    shouldWriteFiles: true,
  });
  fixture.core
    .getDbInstance()
    .prepare("UPDATE call_logs SET artifact_size_bytes = ? WHERE id = ?")
    .run(NEGATIVE_SIZE_BYTES, buildCallLogId(1));
  assert.throws(pruneMaskedNegativeTotal, ZodError);
  assert.equal(fixture.countReferencedCallLogs(), 2);
});

test("recorded sizes whose SUM overflows 64-bit fail closed with ZodError", () => {
  seedRowsWithOverflowingSizes();
  assert.throws(pruneOverBudget, ZodError);
  assert.equal(fixture.countReferencedCallLogs(), 2);
});

test("rotation stops before the orphan sweep when a recorded byte size is invalid", () => {
  seedRowsWithInvalidOldestSize();
  const orphanPath = path.join(callLogsDirectory, "day", "orphan_200.json");
  fs.writeFileSync(orphanPath, "orphan");
  const oldDate = new Date(Date.now() - MILLISECONDS_PER_HOUR);
  fs.utimesSync(orphanPath, oldDate, oldDate);
  process.env.CALL_LOG_MAX_TOTAL_MB = "0";
  rotateCallLogs();
  assert.equal(fs.existsSync(orphanPath), false);
  fs.writeFileSync(orphanPath, "orphan");
  fs.utimesSync(orphanPath, oldDate, oldDate);
  process.env.CALL_LOG_MAX_TOTAL_MB = "1";
  rotateCallLogs();
  assert.equal(fs.existsSync(orphanPath), true);
});

test("the production pruner takes the write lock before reading a single artifact row", () => {
  seedRowsWithInvalidOldestSize();
  assert.equal(pruneWhileWriteLocked(), 0);
  assert.equal(fixture.countReferencedCallLogs(), 3);
  assert.throws(pruneOverBudget, ZodError);
});
