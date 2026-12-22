import { getDbInstance } from "../db/core";
import {
  artifactSumRowSchema,
  oldestArtifactRowsSchema,
  referenceCountRowSchema,
  statementResultSchema,
  type OldestArtifactRow,
} from "./callLogByteBudgetTypes";
import { hasClearedRows } from "./callLogByteBudgetPredicates";

// TOTAL() aggregates in REAL and never raises SQLite's integer-overflow error, so an
// oversized recorded total reaches the safe-integer schema (callLogByteBudgetTypes.ts)
// and fails closed.
const SUM_ARTIFACT_BYTES_SQL = `SELECT TOTAL(artifact_size_bytes) AS totalBytes,
    COALESCE(SUM(CASE
      WHEN artifact_size_bytes IS NOT NULL
        AND (typeof(artifact_size_bytes) != 'integer' OR artifact_size_bytes < 0)
      THEN 1 ELSE 0 END), 0) AS invalidRowCount
  FROM call_logs
  WHERE artifact_relpath IS NOT NULL`;

const SELECT_OLDEST_ARTIFACTS_SQL = `SELECT id,
    artifact_relpath AS relativePath,
    COALESCE(artifact_size_bytes, 0) AS sizeBytes
  FROM call_logs
  WHERE artifact_relpath IS NOT NULL
  ORDER BY timestamp ASC, id ASC
  LIMIT ?`;

const CLEAR_ARTIFACT_BY_ID_SQL = `UPDATE call_logs
  SET detail_state = 'missing',
      artifact_relpath = NULL,
      artifact_size_bytes = NULL,
      artifact_sha256 = NULL
  WHERE id = ? AND artifact_relpath IS NOT NULL`;

const COUNT_ARTIFACT_REFERENCES_SQL = `SELECT COUNT(*) AS referenceCount
  FROM call_logs
  WHERE artifact_relpath = ?`;

export function sumCallLogArtifactBytes(): number {
  const row = getDbInstance().prepare(SUM_ARTIFACT_BYTES_SQL).get();
  return artifactSumRowSchema.parse(row).totalBytes;
}

export function selectOldestArtifacts(limit: number): OldestArtifactRow[] {
  const rows = getDbInstance().prepare(SELECT_OLDEST_ARTIFACTS_SQL).all(limit);
  return oldestArtifactRowsSchema.parse(rows);
}

export function clearCallLogArtifactById(callLogId: string): boolean {
  const result = getDbInstance().prepare(CLEAR_ARTIFACT_BY_ID_SQL).run(callLogId);
  return hasClearedRows(statementResultSchema.parse(result).changes);
}

export function countArtifactReferences(relativePath: string): number {
  const row = getDbInstance().prepare(COUNT_ARTIFACT_REFERENCES_SQL).get(relativePath);
  return referenceCountRowSchema.parse(row).referenceCount;
}
