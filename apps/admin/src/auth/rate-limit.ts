/** PRD 6.1: 5 failed logins per username per 15 min, 20 per IP per hour. */
export const USER_FAIL_LIMIT = 5;
export const USER_WINDOW_MS = 15 * 60 * 1000;
export const IP_FAIL_LIMIT = 20;
export const IP_WINDOW_MS = 60 * 60 * 1000;

/** Attempt rows are kept this long before cleanup (longest window is 1 h). */
const RETENTION_MS = 24 * 60 * 60 * 1000;

const iso = (ms: number) => new Date(ms).toISOString();

async function lockedFor(
  db: D1Database,
  column: "username" | "ip",
  value: string,
  limit: number,
  windowMs: number,
  nowMs: number,
): Promise<number> {
  const since = iso(nowMs - windowMs);
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM auth_attempts WHERE ${column} = ?1 AND ok = 0 AND at > ?2`)
    .bind(value, since)
    .first<{ n: number }>();
  const failures = row?.n ?? 0;
  if (failures < limit) return 0;
  // Unlocked once enough old failures age out that fewer than `limit` remain.
  const pivot = await db
    .prepare(`SELECT at FROM auth_attempts WHERE ${column} = ?1 AND ok = 0 AND at > ?2 ORDER BY at ASC LIMIT 1 OFFSET ?3`)
    .bind(value, since, failures - limit)
    .first<{ at: string }>();
  const freeAt = pivot ? Date.parse(pivot.at) + windowMs : nowMs + windowMs;
  return Math.max(1, Math.ceil((freeAt - nowMs) / 1000));
}

/** Seconds until the lockout ends, or 0 when not locked. `username` null skips the per-user check. */
export async function lockoutSeconds(db: D1Database, username: string | null, ip: string, nowMs = Date.now()): Promise<number> {
  const [byUser, byIp] = await Promise.all([
    username === null ? 0 : lockedFor(db, "username", username, USER_FAIL_LIMIT, USER_WINDOW_MS, nowMs),
    lockedFor(db, "ip", ip, IP_FAIL_LIMIT, IP_WINDOW_MS, nowMs),
  ]);
  return Math.max(byUser, byIp);
}

export async function recordAttempt(db: D1Database, username: string | null, ip: string, ok: boolean): Promise<void> {
  await db
    .prepare("INSERT INTO auth_attempts (at, username, ip, ok) VALUES (?1, ?2, ?3, ?4)")
    .bind(new Date().toISOString(), username, ip, ok ? 1 : 0)
    .run();
}

/** Delete old attempt rows and expired sessions. Cheap; run opportunistically. */
export async function purgeStale(db: D1Database, nowMs = Date.now()): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM auth_attempts WHERE at < ?1").bind(iso(nowMs - RETENTION_MS)),
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind(iso(nowMs)),
  ]);
}

