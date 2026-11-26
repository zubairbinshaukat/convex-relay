import { useInfiniteQuery } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, History } from "lucide-react";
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
      <header>
        <h1 className="text-3xl sm:text-4xl" tabIndex={-1} data-section-heading>{S.activity.title}</h1>
        <p className="mt-1 text-muted">{S.activity.subtitle}</p>
      </header>

      <form className="grid gap-3 sm:grid-cols-[1.4fr_1fr_1fr_auto] sm:items-end" role="search" aria-label={S.activity.filters} onSubmit={(e) => e.preventDefault()}>
        <Field label={S.activity.action}>
          {(p) => (
            <Select {...p} value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="">{S.activity.allActions}</option>
              {Object.entries(S.activity.actions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          )}
        </Field>
        <Field label={S.activity.from} error={invalidRange ? "The start date is after the end date." : undefined}>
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
        <Card>
          <ul className="divide-y divide-line">
            {entries.map((e) => (
              <li key={e.id} className="px-4 py-3.5 sm:px-5">
                <div className="flex items-start gap-3">
                  <span className={e.result === "ok" ? "mt-0.5 text-ok" : "mt-0.5 text-bad"}>
                    {e.result === "ok" ? <CircleCheck aria-label={S.activity.ok} className="size-5" /> : <CircleAlert aria-label={S.activity.failed} className="size-5" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium break-words">{describeAudit(e, me)}</p>
                    <p className="text-sm text-muted">
                      <time dateTime={e.at}>{formatDateTime(e.at)}</time> · {e.result === "ok" ? S.activity.ok : S.activity.failed}
                    </p>
                    <details className="mt-1 text-sm">
                      <summary className="inline-flex min-h-8 cursor-pointer items-center text-primary">{S.activity.details}</summary>
                      <pre className="mt-1 overflow-x-auto rounded-lg bg-surface-2 p-3 font-mono text-xs break-all whitespace-pre-wrap" tabIndex={0}>{JSON.stringify(e, null, 2)}</pre>
                    </details>
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <div className="border-t border-line p-4 text-center">
            {q.hasNextPage ? (
              <Button loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>{q.isFetchingNextPage ? S.activity.loadingMore : S.activity.loadMore}</Button>
            ) : (
              <p className="text-sm text-muted">{S.activity.endOfList}</p>
            )}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
