import { useMutation } from "@tanstack/react-query";
import { ClipboardCopy, Link2, Plus, RefreshCw, Search, Star, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes, useRoutes } from "../../api/queries";
import type { RouteDto, RouteStatus } from "../../api/types";
import { copyText } from "../../lib/clipboard";
import { deploymentName, worstStatus } from "../../lib/hostnames";
import type { LocationApi } from "../../lib/location";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { Button, IconButton } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Card, EmptyState, Input, Pill, Select, Skeleton, type Tone } from "../../ui/primitives";
import { EchBadge, StatusBadge } from "../../ui/StatusBadge";
import { useToast } from "../../ui/Toast";
import { Monogram, RequestPath, StatusDot } from "../../ui/visuals";
import { useZoneList } from "../domains/hooks";
import { DeleteRouteDialog } from "./DeleteRouteDialog";
import { SetupChecklist } from "./SetupChecklist";

const ALL = "all";
const TONE_TEXT: Record<Tone, string> = { ok: "text-ok", bad: "text-bad", info: "text-info", warn: "text-warn", neutral: "text-muted" };
const ATTENTION: RouteStatus[] = ["error"];
const WAITING: RouteStatus[] = ["provisioning", "pending_cert", "pending_dns"];
const ORDER: RouteStatus[] = ["error", "pending_dns", "provisioning", "pending_cert", "active", "disabled"];

/** Group summary: one word for how an app is doing, with a matching tone (always shown with its text). */
function summaryOf(status: RouteStatus): { tone: Tone; text: string; live: boolean } {
  const s = S.routes.card.summary;
  if (status === "active") return { tone: "ok", text: s.ok, live: false };
  if (status === "disabled") return { tone: "neutral", text: s.paused, live: false };
  if (status === "error") return { tone: "bad", text: s.attention, live: false };
  return { tone: status === "pending_dns" ? "warn" : "info", text: s.waiting, live: true };
}

export function RoutesSection({ nav }: { nav: LocationApi }) {
  const routes = useRoutes();
  const { zones, echOn } = useZoneList();
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState(ALL);
  const [status, setStatus] = useState<string>(ALL);
  const [toDelete, setToDelete] = useState<RouteDto | null>(null);

  const all = useMemo(() => routes.data?.routes ?? [], [routes.data]);
  const domains = useMemo(() => [...new Set(all.map((r) => r.domainName))].sort(), [all]);
  const echByDomain = useMemo(() => new Map(zones.map((z) => [z.name, z.ech === "on"])), [zones]);

  const filtered = all.filter((r) => {
    const q = query.trim().toLowerCase();
    if (q && !`${r.hostname} ${r.projectLabel ?? ""} ${r.targetUrl}`.toLowerCase().includes(q)) return false;
    if (domain !== ALL && r.domainName !== domain) return false;
    if (status !== ALL && r.status !== status) return false;
    return true;
  });

  // One card per app (deployment group); the most urgent apps come first.
  const apps = useMemo(() => {
    const map = new Map<string, RouteDto[]>();
    for (const r of filtered) map.set(r.deploymentGroup, [...(map.get(r.deploymentGroup) ?? []), r]);
    return [...map.entries()]
      .map(([group, rows]) => ({ group, rows, worst: worstStatus(rows.map((r) => r.status)) }))
      .sort((a, b) => ORDER.indexOf(a.worst) - ORDER.indexOf(b.worst) || titleOf(a.rows).localeCompare(titleOf(b.rows)));
  }, [filtered]);
  const totalApps = useMemo(() => new Set(all.map((r) => r.deploymentGroup)).size, [all]);

  const echNames = echOn.filter((z) => z.routeCount > 0).map((z) => z.name);
  const empty = routes.isSuccess && all.length === 0;
  const filtersActive = query !== "" || domain !== ALL || status !== ALL;
  const stats = {
    apps: totalApps,
    live: all.filter((r) => r.status === "active").length,
    waiting: all.filter((r) => WAITING.includes(r.status)).length,
    attention: all.filter((r) => ATTENTION.includes(r.status)).length,
  };

  return (
    <div className="space-y-7">
      <Hero nav={nav} showAdd={!empty} stats={routes.isSuccess ? stats : null} total={all.length} />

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
        <div className="grid gap-5 xl:grid-cols-2" aria-busy="true" aria-label={S.common.loading}>
          {[0, 1].map((i) => (
            <Card key={i} className="space-y-4 p-5">
              <div className="flex items-center gap-3"><Skeleton className="size-12 rounded-2xl" /><div className="flex-1 space-y-2"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-3 w-1/3" /></div></div>
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </Card>
          ))}
        </div>
      ) : null}

      {empty ? <FirstAppEmpty onAdd={() => nav.open({ type: "add" })} /> : null}

      {all.length > 0 ? (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 className="text-2xl">{S.routes.title}</h2>
            <p className="text-sm text-muted" aria-live="polite">{S.routes.showing(apps.length, totalApps)}</p>
          </div>
          <div className="grid gap-3 rounded-2xl border border-line bg-surface/80 p-2 shadow-card sm:grid-cols-[1fr_auto_auto]" role="search" aria-label={S.routes.filtersLabel}>
            <div className="relative">
              <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-5 -translate-y-1/2 text-muted" />
              <Input aria-label={S.routes.search} placeholder={S.routes.search} className="border-transparent bg-canvas pl-11" value={query} onChange={(e) => setQuery(e.target.value)} type="search" />
            </div>
            <Select aria-label={S.routes.filterDomain} className="border-transparent bg-canvas" value={domain} onChange={(e) => setDomain(e.target.value)}>
              <option value={ALL}>{S.routes.allDomains}</option>
              {domains.map((d) => <option key={d} value={d}>{d}</option>)}
            </Select>
            <Select aria-label={S.routes.filterStatus} className="border-transparent bg-canvas" value={status} onChange={(e) => setStatus(e.target.value)}>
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
            <ul className="stagger grid items-start gap-5 xl:grid-cols-2">
              {apps.map((a) => (
                <AppCard key={a.group} rows={a.rows} worst={a.worst} echByDomain={echByDomain} onDelete={setToDelete} />
              ))}
            </ul>
          )}
        </>
      ) : null}

      {toDelete ? <DeleteRouteDialog route={toDelete} all={all} onClose={() => setToDelete(null)} /> : null}
    </div>
  );
}

function titleOf(rows: RouteDto[]): string {
  const label = rows.find((r) => r.projectLabel)?.projectLabel;
  if (label) return label;
  const primary = rows.find((r) => r.isPrimary && r.kind === "cloud") ?? rows[0]!;
  return primary.hostname.split(".")[0] ?? primary.hostname;
}

function Hero({ nav, showAdd, stats, total }: { nav: LocationApi; showAdd: boolean; stats: { apps: number; live: number; waiting: number; attention: number } | null; total: number }) {
  const h = S.routes.hero;
  return (
    <section className="hero relative overflow-hidden rounded-[1.75rem] p-5 shadow-lift sm:p-8" aria-labelledby="apps-title">
      <div className="grid items-center gap-7 lg:grid-cols-[1.1fr_1fr] [&>*]:min-w-0">
        <div className="min-w-0">
          <p className="text-xs font-bold tracking-[0.14em] text-hero-muted uppercase">{h.eyebrow}</p>
          <h1 id="apps-title" className="mt-1 text-4xl sm:text-5xl" tabIndex={-1} data-section-heading>{S.routes.title}</h1>
          <p className="mt-2 max-w-xl text-hero-muted">{S.routes.subtitle}</p>
          {showAdd ? (
            <Button
              variant="inverse"
              className="mt-5"
              icon={<Plus aria-hidden className="size-5" />}
              onClick={() => nav.open({ type: "add" })}
            >
              {S.layout.addDeployment}
            </Button>
          ) : null}
        </div>
        <div className="hero-tile rounded-3xl px-2 py-4 sm:p-5">
          <RequestPath onHero />
          <p className="mt-4 text-center text-sm text-hero-muted">{h.caption}</p>
        </div>
      </div>
      {stats && total > 0 ? (
        <dl aria-label={h.statsLabel} className="mt-6 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {([
            ["apps", stats.apps, null],
            ["live", stats.live, "ok"],
            ["waiting", stats.waiting, stats.waiting > 0 ? "info" : null],
            ["attention", stats.attention, stats.attention > 0 ? "bad" : null],
          ] as const).map(([key, value, tone]) => (
            <div key={key} className="hero-tile rounded-2xl px-4 py-3">
              <dt className="flex items-center gap-2 text-xs font-semibold text-hero-muted">
                {tone ? <span aria-hidden className={cn("dot", key === "waiting" && value > 0 && "dot-live", "text-hero-ink")} /> : null}
                {h.stats[key]}
              </dt>
              <dd className="mt-0.5 font-serif text-3xl font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}

function FirstAppEmpty({ onAdd }: { onAdd: () => void }) {
  const e = S.routes.empty;
  return (
    <Card className="overflow-hidden">
      <div className="grid gap-8 p-6 sm:p-8 lg:grid-cols-[1fr_1.1fr] lg:items-center">
        <div>
          <p className="text-xs font-bold tracking-[0.14em] text-accent uppercase">{e.minute}</p>
          <h2 className="mt-1 text-3xl">{S.routes.emptyTitle}</h2>
          <p className="mt-2 text-muted">{S.routes.emptyBody}</p>
          <Button variant="primary" className="mt-6" icon={<Plus aria-hidden className="size-5" />} onClick={onAdd}>{S.routes.addFirst}</Button>
        </div>
        <ol className="stagger space-y-3">
          {e.steps.map((s, i) => (
            <li key={s.title} className="flex items-start gap-4 rounded-2xl border border-line bg-canvas/60 p-4">
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary font-serif text-lg font-semibold text-on-primary">{i + 1}</span>
              <span className="min-w-0">
                <span className="block font-semibold">{s.title}</span>
                <span className="block text-sm text-muted">{s.body}</span>
              </span>
            </li>
          ))}
        </ol>
      </div>
    </Card>
  );
}

function AppCard({ rows, worst, echByDomain, onDelete }: { rows: RouteDto[]; worst: RouteStatus; echByDomain: Map<string, boolean>; onDelete: (r: RouteDto) => void }) {
  const title = titleOf(rows);
  const target = deploymentName(rows[0]!.targetUrl);
  const summary = summaryOf(worst);
  const addresses = rows.filter((r) => r.kind === "cloud").length || rows.length;
  const seen = rows.map((r) => r.lastSeenAt).filter((x): x is string => !!x).sort().pop();
  const checked = rows.map((r) => r.lastCheckedAt).filter((x): x is string => !!x).sort().pop();
  const sorted = [...rows].sort((a, b) => {
    const base = (r: RouteDto) => r.hostname.replace(/^([^.]+?)-site\./, "$1.");
    return Number(b.isPrimary === true) - Number(a.isPrimary === true) || base(a).localeCompare(base(b)) || (a.kind === "cloud" ? -1 : 1);
  });
  const c = S.routes.card;

  return (
    <li className="lift flex flex-col rounded-(--radius-card) border border-line bg-surface shadow-card">
      <div className="flex items-start gap-3.5 p-5 pb-3">
        <Monogram name={title} seed={rows[0]!.deploymentGroup} />
        <div className="min-w-0 flex-1">
          <h3 className="text-xl break-words">{title}</h3>
          <p className="mt-0.5 text-sm text-muted">
            {c.addresses(addresses)} · {seen ? c.trafficSeen(timeAgo(seen)) : c.noTraffic}
          </p>
          <p className={cn("mt-1 flex items-center gap-2 text-sm font-semibold sm:hidden", TONE_TEXT[summary.tone])}>
            <StatusDot tone={summary.tone} live={summary.live} />
            {summary.text}
          </p>
        </div>
        <span aria-hidden className={cn("inline-flex shrink-0 max-sm:hidden items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold", summary.tone === "ok" && "border-ok/30 text-ok", summary.tone === "bad" && "border-bad/40 text-bad", summary.tone === "info" && "border-info/30 text-info", summary.tone === "warn" && "border-warn/40 text-warn", summary.tone === "neutral" && "border-line-strong text-muted")}>
          <StatusDot tone={summary.tone} live={summary.live} />
          {summary.text}
        </span>
      </div>

      {/* The path for this app: its addresses pass requests on to one Convex deployment. */}
      <div role="img" aria-label={c.pathLabel(addresses, target)} className="mx-5 flex items-center gap-2 rounded-xl bg-surface-2/70 px-3 py-2 text-xs">
        <span aria-hidden className="shrink-0 font-semibold text-muted">{c.addresses(addresses)}</span>
        <span aria-hidden className={cn("wire", worst === "disabled" ? "wire-solid text-line-strong" : worst === "error" ? "wire-solid text-bad" : worst === "active" ? "wire-flow text-primary" : "wire-slow text-info")}>
          {worst === "active" ? <span className="packet" /> : null}
        </span>
        <span aria-hidden className="min-w-0 truncate font-mono font-semibold">{target}</span>
      </div>

      <ul className="mt-2 flex-1 divide-y divide-line px-5">
        {sorted.map((r) => (
          <RouteRow key={r.id} route={r} echOn={r.mode === "cloudflare" && echByDomain.get(r.domainName) === true} onDelete={() => onDelete(r)} />
        ))}
      </ul>
      <p className="border-t border-line px-5 py-2.5 text-xs text-muted">{checked ? S.routes.checkedAt(timeAgo(checked)) : S.routes.neverChecked}</p>
    </li>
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
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <a href={`#route/${encodeURIComponent(route.id)}`} aria-label={S.routes.openRoute(route.hostname)} className="inline-flex min-h-11 items-center font-mono text-[0.92rem] font-semibold break-all text-primary underline-offset-4 hover:underline">
          {route.hostname}
        </a>
        <div className="-mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
          <span>{route.kind === "site" ? S.routes.kind.site : S.routes.kind.cloud}</span>
          {route.isPrimary && route.kind === "cloud" ? <Pill tone="info" icon={<Star aria-hidden className="size-3" />}>{S.hostnames.primary}</Pill> : null}
          <StatusBadge status={route.status} />
          {echOn ? <EchBadge /> : null}
        </div>
      </div>
      <div className="-mr-2 flex items-center">
        <IconButton label={S.routes.rowActions.copyUrl} icon={<Link2 aria-hidden className="size-5" />} onClick={() => void copy(url)} />
        <IconButton label={S.routes.rowActions.copyEnv} icon={<ClipboardCopy aria-hidden className="size-5" />} onClick={() => void copy(envLine)} />
        <IconButton label={S.routes.rowActions.test} icon={<RefreshCw aria-hidden className={`size-5 ${check.isPending ? "anim-spin" : ""}`} />} disabled={check.isPending} onClick={() => check.mutate()} />
        <IconButton label={S.routes.rowActions.delete} icon={<Trash2 aria-hidden className="size-5" />} className="hover:text-bad" onClick={onDelete} />
      </div>
    </li>
  );
}
