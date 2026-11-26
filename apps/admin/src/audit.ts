export interface AuditEntry {
  /** Admin username, or `anonymous` before login. */
  actor: string;
  action: string;
  subject?: string | null;
  result: "ok" | "error";
  /** Short machine-readable note. Never put passwords, codes, tokens or session ids here. */
  detail?: string | null;
}

export async function audit(db: D1Database, entry: AuditEntry): Promise<void> {
  await db
    .prepare("INSERT INTO audit_log (at, actor, action, subject, result, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(new Date().toISOString(), entry.actor, entry.action, entry.subject ?? null, entry.result, entry.detail ?? null)
    .run();
}
