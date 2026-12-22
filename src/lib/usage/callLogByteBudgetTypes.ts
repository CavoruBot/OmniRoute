import { z } from "zod";

export const CALL_LOG_BYTE_BUDGET_BATCH_SIZE = 100;
export const CALL_LOG_BYTE_BUDGET_TRANSACTION_ROW_LIMIT = 500;

const nonNegativeSafeIntegerSchema = z.number().int().nonnegative().refine(Number.isSafeInteger);

export const artifactSumRowSchema = z.object({
  totalBytes: nonNegativeSafeIntegerSchema,
  invalidRowCount: z.literal(0),
});
export const oldestArtifactRowSchema = z.object({
  id: z.string(),
  relativePath: z.string(),
  sizeBytes: nonNegativeSafeIntegerSchema,
});
export const oldestArtifactRowsSchema = z.array(oldestArtifactRowSchema);
export const referenceCountRowSchema = z.object({ referenceCount: nonNegativeSafeIntegerSchema });
export const statementResultSchema = z.object({ changes: nonNegativeSafeIntegerSchema });

export type OldestArtifactRow = z.infer<typeof oldestArtifactRowSchema>;

export interface ClaimedArtifacts {
  clearedRowCount: number;
  releasablePaths: Set<string>;
}
