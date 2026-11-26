import { auditQuerySchema, type AuditEntryDto, type AuditListResponse } from "@convex-relay/shared";
import { Hono } from "hono";
import type { AppEnv } from "./env.js";
import { readQuery } from "./http.js";

export const auditRoutes = new Hono<AppEnv>();

interface AuditRow {
  id: number;
  at: string;
  actor: string;
  action: string;
  subject: string | null;
  result: string;
  detail: string | null;
}

/** F5: newest first, keyset pagination on `id` (stable while new rows arrive). */
auditRoutes.get("/", async (c) => {
  const q = readQuery(c, auditQuerySchema);

  const where: string[] = [];
  const binds: unknown[] = [];
  const add = (clause: string, value: unknown) => {
    binds.push(value);
    where.push(clause.replace("?", `?${binds.length}`));
  };
  if (q.cursor !== null) add("id < ?", q.cursor);
  if (q.action !== null) add("action = ?", q.action);
  if (q.fromIso !== null) add("at >= ?", q.fromIso);
  if (q.toBefore !== null) add("at < ?", q.toBefore);
  binds.push(q.limit + 1);

  const sql =
    "SELECT id, at, actor, action, subject, result, detail FROM audit_log" +
    (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
    ` ORDER BY id DESC LIMIT ?${binds.length}`;
  const { results } = await c.env.DB.prepare(sql)
    .bind(...binds)
    .all<AuditRow>();

  const page = results.slice(0, q.limit);
  const entries: AuditEntryDto[] = page.map((row) => ({
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action,
    subject: row.subject,
    result: row.result === "ok" ? "ok" : "error",
    detail: row.detail,
  }));
  const last = page[page.length - 1];
  const body: AuditListResponse = {
    entries,
    nextCursor: results.length > q.limit && last ? String(last.id) : null,
  };
  return c.json(body);
});
