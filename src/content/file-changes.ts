export function equivalentTimestamp(a: unknown, b: unknown): boolean {
  if ((a ?? null) === (b ?? null)) return true;
  const left = typeof a === "string" ? Date.parse(a) : NaN;
  const right = typeof b === "string" ? Date.parse(b) : NaN;
  return Number.isFinite(left) && left === right;
}

export function fileContentChanged(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  const leftHash = before.contentHash ?? before.content_hash;
  const rightHash = after.contentHash ?? after.content_hash;
  if (leftHash && rightHash && leftHash !== rightHash) return true;
  if (before.size != null && after.size != null && Number(before.size) !== Number(after.size)) return true;
  const leftTime = before.sourceUpdatedAt ?? before.source_updated_at ?? before.updatedAt;
  const rightTime = after.sourceUpdatedAt ?? after.source_updated_at ?? after.updatedAt;
  return !equivalentTimestamp(leftTime, rightTime);
}

export function isNoOpFileChange(change: Record<string, unknown>): boolean {
  if (change.entityType !== "file" || change.changeType !== "changed" || !change.before || !change.after) return false;
  const before = change.before as Record<string, unknown>;
  const after = change.after as Record<string, unknown>;
  const leftHash = before.contentHash ?? before.content_hash;
  const rightHash = after.contentHash ?? after.content_hash;
  // Missing historic evidence is not proof of a no-op.
  return Boolean(leftHash && rightHash && leftHash === rightHash && !fileContentChanged(before, after));
}
