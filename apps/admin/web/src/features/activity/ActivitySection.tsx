import { useInfiniteQuery } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, Globe, History, KeyRound, LayoutGrid, Link2, Upload, Waypoints, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/endpoints";
import { qk, STALE } from "../../api/queries";
import { describeAudit } from "../../lib/audit";
import { formatDateTime } from "../../lib/time";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { ErrorMessage } from "../../ui/Errors";
import { Card, EmptyState, Field, Input, Select, Skeleton } from "../../ui/primitives";
import { useAuth } from "../auth/AuthContext";
import { cn } from "../../ui/cn";
import { PageHeader } from "../../ui/visuals";
import type { AuditEntryDto } from "../../api/types";

function iconFor(action: string): LucideIcon {
  if (action.startsWith("auth.")) return KeyRound;
  if (action.startsWith("zone.")) return Globe;
  if (action.startsWith("hostname.")) return Link2;
  if (action.startsWith("external_domain.")) return Waypoints;
  if (action.startsWith("import.")) return Upload;
  return LayoutGrid;
}

/** Groups entries (newest first) under "Today", "Yesterday" or a date. */
function byDay(entries: AuditEntryDto[]): [string, AuditEntryDto[]][] {
  const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const now = new Date();
  const yesterday = new Date(now.getTime() - 86_400_000);
  const groups = new Map<string, AuditEntryDto[]>();
  for (const e of entries) {
    const d = new Date(e.at);
    const label = key(d) === key(now) ? S.activity.today : key(d) === key(yesterday) ? S.activity.yesterday : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    groups.set(label, [...(groups.get(label) ?? []), e]);
  }
  return [...groups.entries()];
}

const PAGE_SIZE = 20;

export function ActivitySection() {
  const auth = useAuth();
  const me = auth.state.phase === "authed" ? auth.state.username : undefined;
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const filters = { action, from, to };
  const filtered = action !== "" || from !== "" || to !== "";

  const q = useInfiniteQuery({
    queryKey: qk.audit(filters),
    queryFn: ({ pageParam, signal }) =>
      api.audit({ limit: PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}), ...(action ? { action } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.log,
    refetchOnWindowFocus: true,
  });

  const entries = q.data?.pages.flatMap((p) => p.entries) ?? [];
  const invalidRange = from !== "" && to !== "" && from > to;

  return (
    <div className="space-y-6">
      <PageHeader eyebrow={S.activity.eyebrow} title={S.activity.title} subtitle={S.activity.subtitle} icon={<History className="size-6" />} />

      <form className="grid gap-3 rounded-2xl border border-line bg-surface/80 p-4 shadow-card sm:grid-cols-[1.4fr_1fr_1fr_auto] sm:items-end" role="search" aria-label={S.activity.filters} onSubmit={(e) => e.preventDefault()}>
        <Field label={S.activity.action}>
          {(p) => (
            <Select {...p} value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="">{S.activity.allActions}</option>
              {Object.entries(S.activity.actions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          )}
        </Field>
        <Field label={S.activity.from} error={invalidRange ? S.activity.invalidRange : undefined}>
          {(p) => <Input {...p} type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />}
        </Field>
        <Field label={S.activity.to}>
          {(p) => <Input {...p} type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />}
        </Field>
        <Button type="button" disabled={!filtered} onClick={() => { setAction(""); setFrom(""); setTo(""); }}>{S.activity.clear}</Button>
      </form>

      {q.isError ? <ErrorMessage error={q.error} title={S.activity.loadFailed} onRetry={() => void q.refetch()} /> : null}

      {q.isLoading ? (
        <Card className="divide-y divide-line" aria-busy="true" aria-label={S.common.loading}>
          {[0, 1, 2, 3].map((i) => <div key={i} className="space-y-2 p-4"><Skeleton className="h-4 w-3/4" /><Skeleton className="h-3 w-1/4" /></div>)}
        </Card>
      ) : null}

      {q.isSuccess && entries.length === 0 ? (
        <Card><EmptyState icon={<History aria-hidden className="size-7" />} title={filtered ? S.activity.emptyFiltered : S.activity.empty} body={filtered ? "" : S.activity.emptyBody} /></Card>
      ) : null}

      {entries.length > 0 ? (
        <div className="space-y-6">
          {byDay(entries).map(([day, items]) => (
            <section key={day} aria-label={day}>
              <h2 className="sticky top-16 z-10 -mx-1 mb-2 inline-flex rounded-full border border-line bg-canvas/90 px-3 py-1 font-sans text-xs font-bold tracking-wide text-muted uppercase backdrop-blur">{day}</h2>
              <ul className="relative space-y-2 before:absolute before:top-3 before:bottom-3 before:left-[1.3125rem] before:w-0.5 before:bg-line">
                {items.map((e) => {
                  const Icon = iconFor(e.action);
                  const ok = e.result === "ok";
                  return (
                    <li key={e.id} className="relative flex items-start gap-3">
                      <span className={cn("relative z-10 flex size-11 shrink-0 items-center justify-center rounded-2xl border-2 border-canvas", ok ? "bg-primary-soft text-primary" : "bg-bad-bg text-bad")}>
                        <Icon aria-hidden className="size-5" />
                        <span className={cn("absolute -right-1 -bottom-1 flex size-4.5 items-center justify-center rounded-full border-2 border-canvas", ok ? "bg-ok text-canvas" : "bg-bad text-canvas")}>
                          {ok ? <CircleCheck aria-label={S.activity.ok} className="size-3" /> : <CircleAlert aria-label={S.activity.failed} className="size-3" />}
                        </span>
                      </span>
                      <div className="min-w-0 flex-1 rounded-2xl border border-line bg-surface px-4 py-2.5 shadow-card">
                        <p className="font-medium break-words">{describeAudit(e, me)}</p>
                        <p className="text-sm text-muted">
                          <time dateTime={e.at}>{formatDateTime(e.at)}</time> · <span className={ok ? undefined : "font-semibold text-bad"}>{ok ? S.activity.ok : S.activity.failed}</span>
                        </p>
                        <details className="mt-0.5 text-sm">
                          <summary className="inline-flex min-h-8 cursor-pointer items-center text-primary">{S.activity.details}</summary>
                          <pre className="mt-1 overflow-x-auto rounded-lg bg-surface-2 p-3 font-mono text-xs break-all whitespace-pre-wrap" tabIndex={0}>{JSON.stringify(e, null, 2)}</pre>
                        </details>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          <div className="pt-2 text-center">
            {q.hasNextPage ? (
              <Button loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>{q.isFetchingNextPage ? S.activity.loadingMore : S.activity.loadMore}</Button>
            ) : (
              <p className="text-sm text-muted">{S.activity.endOfList}</p>
            )}
          </div>
        </div>
      ) : null}    </div>
  );
}
