/** Strictly after `previous` even when two writes land in the same millisecond, so `updated_at` works as a version (E14). */
export function nextTimestamp(previous: string | null): string {
  const now = new Date().toISOString();
  return previous !== null && now <= previous ? new Date(Date.parse(previous) + 1).toISOString() : now;
}
