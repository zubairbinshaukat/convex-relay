import { useMutation } from "@tanstack/react-query";
import { ClipboardCopy, Link2, Plus, RefreshCw, Search, Trash2, Rocket } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes, useRoutes } from "../../api/queries";
import type { RouteDto, RouteStatus } from "../../api/types";
import { copyText } from "../../lib/clipboard";
import { deploymentName } from "../../lib/hostnames";
import type { LocationApi } from "../../lib/location";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { Button, IconButton } from "../../ui/Button";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Card, EmptyState, Input, Pill, Select, Skeleton } from "../../ui/primitives";
import { EchBadge, StatusBadge } from "../../ui/StatusBadge";
import { useToast } from "../../ui/Toast";
import { useZoneList } from "../domains/hooks";
import { DeleteRouteDialog } from "./DeleteRouteDialog";
import { SetupChecklist } from "./SetupChecklist";

const ALL = "all";

export function RoutesSection({ nav }: { nav: LocationApi }) {
  const routes = useRoutes();
  const { zones, echOn } = useZoneList();
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState(ALL);
  const [status, setStatus] = useState<string>(ALL);
  const [toDelete, setToDelete] = useState<RouteDto | null>(null);

  const all = routes.data?.routes ?? [];
  const domains = useMemo(() => [...new Set(all.map((r) => r.domainName))].sort(), [all]);
  const echByDomain = useMemo(() => new Map(zones.map((z) => [z.name, z.ech === "on"])), [zones]);

  const filtered = all.filter((r) => {
    const q = query.trim().toLowerCase();
    if (q && !`${r.hostname} ${r.projectLabel ?? ""} ${r.targetUrl}`.toLowerCase().includes(q)) return false;
    if (domain !== ALL && r.domainName !== domain) return false;
    if (status !== ALL && r.status !== status) return false;
    return true;
  });
  const grouped = useMemo(() => {
    const map = new Map<string, RouteDto[]>();
    for (const r of filtered) {
      const key = r.projectLabel ?? "";
      map.set(key, [...(map.get(key) ?? []), r]);
    }
    return [...map.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  }, [filtered]);

  const echNames = echOn.filter((z) => z.routeCount > 0).map((z) => z.name);
  const empty = routes.isSuccess && all.length === 0;
  const filtersActive = query !== "" || domain !== ALL || status !== ALL;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl sm:text-4xl" tabIndex={-1} data-section-heading>{S.routes.title}</h1>
          <p className="mt-1 max-w-xl text-muted">{S.routes.subtitle}</p>
        </div>
        {!empty ? (
          <Button variant="primary" icon={<Plus aria-hidden className="size-5" />} onClick={() => nav.open({ type: "add" })}>
            {S.layout.addDeployment}
          </Button>
        ) : null}
      </header>

      {echNames.length > 0 ? (
        <Callout
          tone="warn"
          urgent
          title={S.routes.echBanner.title}
          actions={<Button size="sm" onClick={() => nav.goSection("domains")}>{S.routes.echBanner.action}</Button>}
        >
          {S.routes.echBanner.body(echNames.join(", "))}
        </Callout>
      ) : null}

      <SetupChecklist nav={nav} />

      {routes.isError ? <ErrorMessage error={routes.error} title={S.routes.loadFailed} onRetry={() => void routes.refetch()} /> : null}

      {routes.isLoading ? (
        <Card className="divide-y divide-line" aria-busy="true" aria-label={S.common.loading}>
          {[0, 1, 2].map((i) => (
            <div key={i} className="space-y-2 p-5">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-4 w-1/3" />
            </div>
          ))}
        </Card>
      ) : null}

      {empty ? (
        <Card>
          <EmptyState
            icon={<Rocket aria-hidden className="size-7" />}
            title={S.routes.emptyTitle}
            body={S.routes.emptyBody}
            action={<Button variant="primary" icon={<Plus aria-hidden className="size-5" />} onClick={() => nav.open({ type: "add" })}>{S.routes.addFirst}</Button>}
          />
        </Card>
      ) : null}

      {all.length > 0 ? (
        <>
          <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto]" role="search">
            <div className="relative">
              <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-5 -translate-y-1/2 text-muted" />
              <Input aria-label={S.routes.search} placeholder={S.routes.search} className="pl-11" value={query} onChange={(e) => setQuery(e.target.value)} type="search" />
            </div>
            <Select aria-label={S.routes.filterDomain} value={domain} onChange={(e) => setDomain(e.target.value)}>
              <option value={ALL}>{S.routes.allDomains}</option>
              {domains.map((d) => <option key={d} value={d}>{d}</option>)}
            </Select>
            <Select aria-label={S.routes.filterStatus} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value={ALL}>{S.routes.allStatuses}</option>
              {(Object.keys(S.routes.status) as RouteStatus[]).map((s) => <option key={s} value={s}>{S.routes.status[s].label}</option>)}
            </Select>
          </div>

          {filtered.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Search aria-hidden className="size-7" />}
                title={S.routes.emptyFiltered}
                body=""
                action={filtersActive ? <Button onClick={() => { setQuery(""); setDomain(ALL); setStatus(ALL); }}>{S.routes.clearFilters}</Button> : undefined}
              />
            </Card>
          ) : (
            <div className="space-y-6">
              {grouped.map(([label, rows]) => (
                <section key={label || "none"} aria-label={label || S.routes.noLabel}>
                  <h2 className="mb-2 px-1 font-sans text-sm font-semibold tracking-wide text-muted uppercase">{label || S.routes.noLabel}</h2>
                  <Card>
                    <div className="hidden grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_minmax(0,1.3fr)_minmax(0,1.3fr)_auto] gap-4 border-b border-line px-5 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase md:grid" aria-hidden>
                      <span>{S.routes.columns.address}</span>
                      <span>{S.routes.columns.target}</span>
                      <span>{S.routes.columns.status}</span>
                      <span>{S.routes.columns.checked}</span>
                      <span className="w-40 text-right">{S.routes.columns.actions}</span>
                    </div>
                    <ul className="divide-y divide-line">
                      {rows.map((r) => (
                        <RouteRow key={r.id} route={r} echOn={r.mode === "cloudflare" && echByDomain.get(r.domainName) === true} onDelete={() => setToDelete(r)} />
                      ))}
                    </ul>
                  </Card>
                </section>
              ))}
            </div>
          )}
        </>
      ) : null}

      {toDelete ? <DeleteRouteDialog route={toDelete} all={all} onClose={() => setToDelete(null)} /> : null}
    </div>
  );
}

function RouteRow({ route, echOn, onDelete }: { route: RouteDto; echOn: boolean; onDelete: () => void }) {
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const check = useMutation({
    mutationFn: () => api.routes.check(route.id),
    onSuccess: async (detail) => {
      await invalidate();
      toast({ title: S.routes.rowActions.tested, description: S.routes.status[detail.route.status].label });
    },
    onError: (e) => toast({ tone: "bad", title: e instanceof Error ? e.message : S.common.somethingWrong }),
  });
  const url = `https://${route.hostname}`;
  const envLine = route.kind === "cloud" ? `VITE_CONVEX_URL=${url}` : `CONVEX_SITE_URL=${url}`;
  const copy = async (text: string) => toast((await copyText(text)) ? { title: S.common.copied } : { tone: "bad", title: S.common.copyFailed });

  return (
    <li className="grid gap-3 px-4 py-4 sm:px-5 md:grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_minmax(0,1.3fr)_minmax(0,1.3fr)_auto] md:items-center md:gap-4">
      <div className="min-w-0">
        <a href={`#route/${encodeURIComponent(route.id)}`} aria-label={S.routes.openRoute(route.hostname)} className="font-mono text-[0.95rem] font-semibold break-all text-primary underline-offset-4 hover:underline">
          {route.hostname}
        </a>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-sm text-muted">
          <span>{S.routes.kind[route.kind]}</span>
          <span aria-hidden>·</span>
          <span>{route.domainName}</span>
          {route.isPrimary && route.kind === "cloud" ? <Pill tone="info" icon={<Link2 aria-hidden className="size-3" />}>{S.hostnames.primary}</Pill> : null}
        </p>
      </div>
      <p className="min-w-0 text-sm break-all">
        <span className="font-mono">{deploymentName(route.targetUrl)}</span>
        <span className="text-muted">{route.kind === "cloud" ? ".convex.cloud" : ".convex.site"}</span>
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusBadge status={route.status} />
        {echOn ? <EchBadge /> : null}
      </div>
      <p className="text-sm text-muted">{route.lastCheckedAt ? S.routes.checkedAt(timeAgo(route.lastCheckedAt)) : S.routes.neverChecked}</p>
      <div className="flex items-center gap-0.5 md:w-40 md:justify-end">
        <IconButton label={S.routes.rowActions.copyUrl} icon={<Link2 aria-hidden className="size-5" />} onClick={() => void copy(url)} />
        <IconButton label={S.routes.rowActions.copyEnv} icon={<ClipboardCopy aria-hidden className="size-5" />} onClick={() => void copy(envLine)} />
        <IconButton label={S.routes.rowActions.test} icon={<RefreshCw aria-hidden className={`size-5 ${check.isPending ? "anim-spin" : ""}`} />} disabled={check.isPending} onClick={() => check.mutate()} />
        <IconButton label={S.routes.rowActions.delete} icon={<Trash2 aria-hidden className="size-5" />} className="hover:text-bad" onClick={onDelete} />
      </div>
    </li>
  );
}
