import { convexUrls, parseDeploymentInput } from "@convex-relay/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Globe, Plug, RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiError, isConflict } from "../../api/client";
import { api } from "../../api/endpoints";
import { qk, useInvalidateRoutes, useRouteDetail } from "../../api/queries";
import type { RouteDetail } from "../../api/types";
import { deploymentName, envLines, groupHostnames, worstStatus } from "../../lib/hostnames";
import type { LocationApi } from "../../lib/location";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyBlock } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Field, Input, Select, Skeleton, Switch } from "../../ui/primitives";
import { EchBadge, StatusBadge } from "../../ui/StatusBadge";
import { ProgressRing, RequestPath } from "../../ui/visuals";
import { Tab, TabList, TabPanel, Tabs } from "../../ui/Tabs";
import { useToast } from "../../ui/Toast";
import { useZoneActions, useZoneList } from "../domains/hooks";
import { DnsRecordsSummary } from "../guide/DnsRecordsCard";
import { DeleteRouteDialog } from "./DeleteRouteDialog";
import { HealthChecklist } from "./HealthChecklist";
import { HostnamesPanel } from "./HostnamesPanel";

export function RouteDetailDrawer({ id, nav }: { id: string; nav: LocationApi }) {
  const detail = useRouteDetail(id);
  const data = detail.data;
  return (
    <Dialog
      open
      variant="drawer"
      size="md"
      onClose={nav.close}
      title={data ? data.route.hostname : S.routes.detail.title}
      description={data ? `${data.domain.name} · ${S.routes.kind[data.route.kind]}` : undefined}
      headerExtra={data ? <div className="mt-2 flex flex-wrap gap-1.5"><StatusBadge status={worstStatus([data.route.status, ...data.siblings.filter((s) => s.hostname === partnerOf(data)).map((s) => s.status)])} />{data.domain.ech === "on" ? <EchBadge /> : null}</div> : null}
    >
      {detail.isLoading ? (
        <div className="space-y-4" aria-busy="true" aria-label={S.common.loading}>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : detail.isError ? (
        detail.error instanceof ApiError && detail.error.status === 404 && detail.error.code === "not_found" ? (
          <Callout tone="warn" title={S.routes.detail.gone} actions={<Button size="sm" onClick={nav.close}>{S.common.close}</Button>} />
        ) : (
          <ErrorMessage error={detail.error} title={S.routes.detail.loadFailed} onRetry={() => void detail.refetch()} />
        )
      ) : data ? (
        <DetailBody key={data.route.id} data={data} nav={nav} refetch={() => detail.refetch()} />
      ) : null}
    </Dialog>
  );
}

function partnerOf(data: RouteDetail): string {
  const [label, ...rest] = data.route.hostname.split(".");
  return data.route.kind === "cloud" ? `${label}-site.${rest.join(".")}` : `${label!.replace(/-site$/, "")}.${rest.join(".")}`;
}

function DetailBody({ data, nav, refetch }: { data: RouteDetail; nav: LocationApi; refetch: () => Promise<unknown> }) {
  const { route, domain, siblings, checks, dnsRecords } = data;
  const toast = useToast();
  const qc = useQueryClient();
  const invalidate = useInvalidateRoutes();
  const { zones } = useZoneList();
  const { echOff } = useZoneActions();
  const all = useMemo(() => [route, ...siblings], [route, siblings]);
  const entries = useMemo(() => groupHostnames(all), [all]);

  const initialTarget = deploymentName(route.targetUrl);
  const [target, setTarget] = useState(initialTarget);
  const [label, setLabel] = useState(route.projectLabel ?? "");
  const [confirmTarget, setConfirmTarget] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pickedHost, setPickedHost] = useState(() => (entries.find((e) => e.isPrimary) ?? entries[0])?.cloud.hostname ?? route.hostname);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const targetName = parseDeploymentInput(target);
  const targetChanged = target.trim() !== initialTarget;
  const labelChanged = label.trim() !== (route.projectLabel ?? "");
  const dirty = targetChanged || labelChanged;

  const check = useMutation({
    mutationFn: () => api.routes.check(route.id),
    onSuccess: async (fresh) => {
      qc.setQueryData(qk.route(route.id), fresh);
      await invalidate();
    },
  });

  const save = useMutation({
    mutationFn: async () => {
      const body: { target?: string; projectLabel?: string | null; expectedUpdatedAt: string } = { expectedUpdatedAt: route.updatedAt };
      if (targetChanged && targetName) body.target = route.kind === "cloud" ? convexUrls(targetName).cloud : convexUrls(targetName).site;
      if (labelChanged) body.projectLabel = label.trim() === "" ? null : label.trim();
      return api.routes.patch(route.id, body);
    },
    onSuccess: async (r) => {
      setConflict(false);
      setConfirmTarget(false);
      await invalidate();
      toast({ title: S.routes.detail.savedToast, description: r.note ?? S.common.liveWithin60 });
    },
    onError: (e) => {
      setConfirmTarget(false);
      if (isConflict(e)) setConflict(true); // E14: keep the draft, ask for a reload
    },
  });

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.routes.patch(route.id, { enabled, expectedUpdatedAt: route.updatedAt }),
    onSuccess: async (_r, enabled) => {
      await invalidate();
      toast({ title: enabled ? S.routes.detail.resumeToast : S.routes.detail.pauseToast });
    },
    onError: (e) => {
      if (isConflict(e)) setConflict(true);
    },
  });

  const picked = entries.find((e) => e.cloud.hostname === pickedHost) ?? entries[0];
  const lines = picked ? envLines(picked.cloud.hostname, picked.site?.hostname ?? null) : null;
  const zone = zones.find((z) => z.name === domain.name);
  const pending = ["pending_dns", "pending_cert", "provisioning"].includes(route.status);
  const lastChecked = checks.map((c) => c.at).filter((x): x is string => !!x).sort().pop() ?? route.lastCheckedAt;
  const saveError = save.error && !isConflict(save.error) ? save.error : null;
  const okChecks = checks.filter((c) => c.state === "ok").length;

  return (
    <div className="space-y-8">
      {conflict ? (
        <Callout
          tone="warn"
          urgent
          title={S.routes.detail.conflictTitle}
          actions={
            <Button
              size="sm"
              icon={<RefreshCw aria-hidden className="size-4" />}
              onClick={async () => {
                await refetch();
                await invalidate();
                setConflict(false);
                save.reset();
                toggle.reset();
              }}
            >
              {S.routes.detail.conflictReload}
            </Button>
          }
        >
          {S.routes.detail.conflictBody}
        </Callout>
      ) : null}

      {route.status === "error" ? (
        <Callout tone="bad" urgent title={S.routes.detail.errorBoxTitle} actions={<Button size="sm" variant="danger" onClick={() => setDeleting(true)}>{S.routes.detail.delete}</Button>}>
          {route.statusDetail ?? S.routes.status.error.explain}
        </Callout>
      ) : null}

      {domain.ech === "on" && zone ? (
        <Callout tone="warn" title={S.routes.detail.ech24(domain.name)} actions={<Button size="sm" loading={echOff.isPending} onClick={() => echOff.mutate(zone)}>{S.routes.echOn.turnOff}</Button>}>
          {S.routes.echOn.explain}
        </Callout>
      ) : null}

      {/* Overview: the path this app's requests take, and how healthy it is */}
      <section aria-labelledby="health-title" className="space-y-4 rounded-3xl border border-line bg-surface p-4 shadow-card sm:p-5">
        <RequestPath
          state={route.status === "active" ? "flowing" : route.status === "error" ? "blocked" : route.status === "disabled" ? "paused" : "waiting"}
          blockedAt={0}
          details={[undefined, (entries.find((e) => e.isPrimary) ?? entries[0])?.cloud.hostname ?? route.hostname, deploymentName(route.targetUrl)]}
          label={S.routes.detail.pathLabel(route.hostname, deploymentName(route.targetUrl))}
        />
        <div className="flex flex-wrap items-center gap-4 border-t border-line pt-4">
          <ProgressRing value={okChecks} total={checks.length} label={S.routes.detail.healthScore(okChecks, checks.length)} tone={okChecks === checks.length ? "ok" : checks.some((c) => c.state === "failed") ? "bad" : "primary"} />
          <div className="min-w-0 flex-1 basis-40">
            <h3 id="health-title" className="text-xl">{S.routes.detail.healthTitle}</h3>
            <p className="text-sm text-muted">{S.routes.detail.healthHelp} {lastChecked ? S.routes.detail.lastChecked(timeAgo(lastChecked, now)) : S.routes.neverChecked}</p>
          </div>
          <Button size="sm" loading={check.isPending} icon={<RefreshCw aria-hidden className="size-4" />} onClick={() => check.mutate()}>
            {check.isPending ? S.routes.detail.rechecking : S.routes.detail.recheck}
          </Button>
        </div>
        <HealthChecklist checks={checks} now={now} label={S.routes.detail.healthTitle} />
        {pending ? <p className="text-sm text-muted">{S.routes.pendingNote} {S.common.liveWithin60}</p> : null}
        {check.error ? <ErrorMessage error={check.error} /> : null}
      </section>
      {/* External domain records */}
      {dnsRecords ? (
        <section aria-labelledby="guide-title" className="space-y-3">
          <h3 id="guide-title" className="flex items-center gap-2 text-xl"><Globe aria-hidden className="size-5 text-primary" />{S.routes.detail.guideTitle}</h3>
          <p className="text-sm text-muted">{S.routes.detail.guideBody}</p>
          <DnsRecordsSummary card={dnsRecords} />
          <Button icon={<BookOpen aria-hidden className="size-4" />} variant={route.status === "pending_dns" ? "primary" : "secondary"} onClick={() => nav.open({ type: "guide", routeId: route.id })}>
            {S.routes.detail.guideOpen}
          </Button>
        </section>
      ) : null}

      {/* Connect */}
      <section aria-labelledby="connect-title" className="space-y-3">
        <div>
          <h3 id="connect-title" className="flex items-center gap-2 text-xl"><Plug aria-hidden className="size-5 text-primary" />{S.routes.detail.connectTitle}</h3>
          <p className="text-sm text-muted">{S.routes.detail.connectHelp}</p>
        </div>
        {entries.length > 1 ? (
          <Field label={S.routes.detail.hostnamePicker}>
            {(p) => (
              <Select {...p} value={picked?.cloud.hostname ?? ""} onChange={(e) => setPickedHost(e.target.value)}>
                {entries.map((e) => <option key={e.cloud.id} value={e.cloud.hostname}>{e.cloud.hostname}{e.isPrimary ? ` (${S.hostnames.primary})` : ""}</option>)}
              </Select>
            )}
          </Field>
        ) : null}
        {picked ? <CopyBlock label={S.routes.detail.urlLabel} value={`https://${picked.cloud.hostname}`} /> : null}
        {picked?.site ? <CopyBlock label={S.routes.detail.siteUrlLabel} value={`https://${picked.site.hostname}`} /> : null}
        {lines ? (
          <Tabs defaultValue="vite">
            <TabList aria-label={S.routes.detail.connectTitle}>
              <Tab value="vite">{S.routes.detail.envTabs.vite}</Tab>
              <Tab value="next">{S.routes.detail.envTabs.next}</Tab>
              <Tab value="other">{S.routes.detail.envTabs.other}</Tab>
            </TabList>
            {(["vite", "next", "other"] as const).map((k) => (
              <TabPanel key={k} value={k}>
                <CopyBlock label={S.routes.detail.envFor(S.routes.detail.envTabs[k])} value={lines[k]} hint={S.routes.detail.envHint} />
              </TabPanel>
            ))}
          </Tabs>
        ) : null}
      </section>

      <HostnamesPanel routes={all} current={route} onChanged={() => void refetch()} />

      {/* Settings */}
      <section aria-labelledby="settings-title" className="space-y-4">
        <h3 id="settings-title" className="flex items-center gap-2 text-xl"><SlidersHorizontal aria-hidden className="size-5 text-primary" />{S.routes.detail.settingsTitle}</h3>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (targetChanged) setConfirmTarget(true);
            else if (labelChanged) save.mutate();
          }}
        >
          <Field label={S.routes.detail.targetLabel} hint={S.routes.detail.targetHint} error={target.trim() !== "" && !targetName ? S.routes.add.targetInvalid : undefined}>
            {(p) => <Input {...p} autoCapitalize="none" spellCheck={false} value={target} onChange={(e) => setTarget(e.target.value)} />}
          </Field>
          <Field label={S.routes.detail.labelLabel} optional={S.common.optional}>
            {(p) => <Input {...p} maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />}
          </Field>
          {saveError ? <ErrorMessage error={saveError} /> : null}
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty || !targetName}>{S.routes.detail.saveChanges}</Button>
        </form>
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-3.5 shadow-card">
          <div>
            <p className="font-semibold">{S.routes.detail.enabledLabel}</p>
            <p className="text-sm text-muted">{S.routes.detail.enabledHelp}</p>
          </div>
          <Switch checked={route.enabled} busy={toggle.isPending} label={S.routes.detail.enabledLabel} onChange={(next) => toggle.mutate(next)} />
        </div>
        {toggle.error && !isConflict(toggle.error) ? <ErrorMessage error={toggle.error} /> : null}
      </section>

      <p className="text-sm text-muted">{S.routes.detail.note}</p>

      {/* Danger zone */}
      <section aria-labelledby="danger-title" className="space-y-3 rounded-2xl border border-bad/40 bg-bad-bg/30 p-4">
        <h3 id="danger-title" className="text-xl text-bad">{S.routes.detail.dangerTitle}</h3>
        <p className="text-sm">{S.routes.detail.dangerBody}</p>
        <Button variant="danger" icon={<Trash2 aria-hidden className="size-4" />} onClick={() => setDeleting(true)}>{S.routes.detail.delete}</Button>
      </section>

      {/* E23: confirm a target change that touches every alias */}
      <Dialog
        open={confirmTarget}
        onClose={() => setConfirmTarget(false)}
        title={S.routes.detail.targetConfirmTitle}
        footer={
          <>
            <Button onClick={() => setConfirmTarget(false)}>{S.common.cancel}</Button>
            <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>{S.routes.detail.targetConfirmCta}</Button>
          </>
        }
      >
        <p className="text-sm">{S.routes.detail.targetConfirmBody(entries.reduce((n, e) => n + (e.site ? 2 : 1), 0))}</p>
        <ul className="mt-3 space-y-1 font-mono text-sm break-all">
          {entries.flatMap((e) => [e.cloud.hostname, ...(e.site ? [e.site.hostname] : [])]).map((h) => <li key={h}>{h}</li>)}
        </ul>
        <p className="mt-3 text-sm text-muted">{initialTarget} → <span className="font-mono font-semibold text-ink">{targetName}</span></p>
      </Dialog>

      {deleting ? <DeleteRouteDialog route={route} all={all} onClose={() => setDeleting(false)} onDeleted={nav.close} /> : null}
    </div>
  );
}


