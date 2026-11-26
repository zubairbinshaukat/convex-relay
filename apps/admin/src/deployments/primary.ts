/*
 * Primary-hostname writes (PRD 4.5.1, E14, E22). The invariants live in the database (migration 0004):
 * the partial UNIQUE index allows one primary per group, the flag sits on the row so it cannot outlive its
 * hostname, and a trigger promotes the oldest cloud route if a primary row is deleted. These helpers only
 * produce the statements that move the flag, always as one D1 batch (one transaction).
 */

export interface SwapArgs {
  group: string;
  /** The route that is the primary now, or `null` if the group has none. */
  fromId: string | null;
  /** The cloud route that becomes the primary. */
  toId: string;
  /** The new `updated_at` of the rows that change. */
  ts: string;
  /** When set, the swap only happens while the group's newest `updated_at` still equals this (E14). */
  expectedVersion: string | null;
}

/**
 * Statements that move the flag from `fromId` to `toId`. Both are guarded so that they apply together or
 * not at all: the first only clears `fromId` if `toId` is still a cloud route of the group and the version
 * matches, the second only sets `toId` if no primary is left. A concurrent change makes both do nothing.
 */
export function primarySwapStatements(db: D1Database, a: SwapArgs): D1PreparedStatement[] {
  const toIsCloud = "EXISTS (SELECT 1 FROM routes WHERE id = ?2 AND deployment_group = ?1 AND kind = 'cloud')";
  const versionOk = "(?5 IS NULL OR (SELECT MAX(updated_at) FROM routes WHERE deployment_group = ?1) = ?5)";
  if (a.fromId === null) {
    return [
      db
        .prepare(
          `UPDATE routes SET is_primary = 1, updated_at = ?3
           WHERE id = ?2 AND deployment_group = ?1 AND kind = 'cloud'
             AND NOT EXISTS (SELECT 1 FROM routes WHERE deployment_group = ?1 AND is_primary = 1) AND ${versionOk}`,
        )
        .bind(a.group, a.toId, a.ts, null, a.expectedVersion),
    ];
  }
  return [
    db
      .prepare(`UPDATE routes SET is_primary = 0, updated_at = ?3 WHERE id = ?4 AND is_primary = 1 AND deployment_group = ?1 AND ${toIsCloud} AND ${versionOk}`)
      .bind(a.group, a.toId, a.ts, a.fromId, a.expectedVersion),
    db
      .prepare(
        `UPDATE routes SET is_primary = 1, updated_at = ?3
         WHERE id = ?2 AND deployment_group = ?1 AND kind = 'cloud'
           AND NOT EXISTS (SELECT 1 FROM routes WHERE deployment_group = ?1 AND is_primary = 1)`,
      )
      .bind(a.group, a.toId, a.ts),
  ];
}

/** Move the primary flag. Returns false when a concurrent change made the guards fail (nothing was written). */
export async function switchPrimary(db: D1Database, args: SwapArgs): Promise<boolean> {
  const results = await db.batch(primarySwapStatements(db, args));
  return results[results.length - 1]?.meta.changes === 1;
}

/** Give a group without a primary its oldest cloud route (a no-op when it has one). */
export async function ensurePrimary(db: D1Database, group: string): Promise<void> {
  await db
    .prepare(
      `UPDATE routes SET is_primary = 1
       WHERE id = (SELECT r.id FROM routes r WHERE r.deployment_group = ?1 AND r.kind = 'cloud' ORDER BY r.created_at, r.hostname, r.id LIMIT 1)
         AND NOT EXISTS (SELECT 1 FROM routes WHERE deployment_group = ?1 AND is_primary = 1)`,
    )
    .bind(group)
    .run();
}
