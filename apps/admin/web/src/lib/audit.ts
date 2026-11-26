import type { AuditEntryDto } from "../api/types";
import { S } from "../strings";

/** "zubair turned off ECH for rulebox.org": a readable sentence from the action, subject and result. */
export function describeAudit(entry: Pick<AuditEntryDto, "actor" | "action" | "subject" | "result">, currentUser?: string): string {
  const a = S.activity.sentence;
  const rawActor = entry.actor === "anonymous" ? a.anonymous : entry.actor;
  const actor = currentUser && entry.actor === currentUser ? S.activity.you : rawActor;
  const subject = entry.subject ?? "";
  const table = entry.result === "ok" ? a.ok : a.error;
  const make = table[entry.action];
  if (make) return make(entry.actor === "anonymous" && entry.action === "auth.login" ? "anonymous" : actor, subject);
  return entry.result === "ok" ? a.fallbackOk(actor, entry.action, subject) : a.fallbackError(actor, entry.action, subject);
}
