export function isPositiveFiniteBudget(maxBytes: number): boolean {
  return Number.isFinite(maxBytes) && maxBytes > 0;
}

export function isWithinBudget(totalBytes: number, maxBytes: number): boolean {
  return totalBytes <= maxBytes;
}

export function hasRemainingReference(referenceCount: number): boolean {
  return referenceCount > 0;
}

export function hasClearedRows(clearedRowCount: number): boolean {
  return clearedRowCount > 0;
}
