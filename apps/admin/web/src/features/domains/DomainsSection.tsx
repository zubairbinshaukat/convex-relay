import { resolveExternalDomain, resolveProxyBase } from "@convex-relay/shared";
import { useMutation } from "@tanstack/react-query";
import { Cloud, Globe, Plus, ShieldCheck, ShieldOff, Waypoints } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";
import { ApiError, isConflict, isUnavailable } from "../../api/client";
import { ERR, WARN } from "../../api/codes";
import { api } from "../../api/endpoints";
import { qk, useExternalDomains } from "../../api/queries";
import type { ApiWarning, ExternalDomain } from "../../api/types";
import type { LocationApi } from "../../lib/location";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage, FeatureUnavailable } from "../../ui/Errors";
import { Jargon } from "../../ui/Popover";
import { Callout, Card, EmptyState, Field, Input, Pill, Select, Skeleton, Switch } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { cn } from "../../ui/cn";
import { PageHeader, RequestPath } from "../../ui/visuals";
const GuideModal = lazy(() => import("../guide/GuideModal").then((m) => ({ default: m.GuideModal })));
import { HostZoneChecklist } from "../external/HostZoneChecklist";
import { RouteRefused, RouteStatus } from "../external/RouteStatus";
import { useZoneActions, useZoneList, type Zone } from "./hooks";
import { useQueryClient } from "@tanstack/react-query";

export function DomainsSection({ nav }: { nav: LocationApi }) {
  const { zones, isLoading, isError, error, refetch } = useZoneList();
  const [guide, setGuide] = useState<ExternalDomain | null>(null);

  return (
    <div className="space-y-10">
      <PageHeader eyebrow={S.domains.eyebrow} title={S.domains.title} subtitle={S.domains.subtitle} icon={<Globe className="size-6" />} />

      <EchExplainer />

      <section aria-labelledby="cf-title" className="space-y-4">
        <div className="flex items-start gap-3">
          <span aria-hidden className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary"><Cloud className="size-5" /></span>
          <div>
            <h2 id="cf-title" className="text-2xl">{S.domains.cloudflareTitle}</h2>
            <p className="text-sm text-muted">{S.domains.cloudflareHelp}</p>
          </div>
        </div>
        {isError ? <ErrorMessage error={error} title={S.domains.loadFailed} onRetry={() => void refetch()} /> : null}
        {isLoading ? <Card className="space-y-3 p-5"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-10" /></Card> : null}
        {!isLoading && !isError && zones.length === 0 ? (
          <Card><EmptyState icon={<Globe aria-hidden className="size-7" />} title={S.domains.noZones} body={S.domains.noZonesBody} /></Card>
        ) : null}
        <div className="stagger grid items-start gap-4 lg:grid-cols-2">
          {zones.map((z) => <ZoneCard key={z.id} zone={z} />)}
        </div>
      </section>

      <ExternalSection onGuide={setGuide} nav={nav} />
      {guide !== null ? <Suspense fallback={null}><GuideModal previewDomain={guide} onClose={() => setGuide(null)} nav={nav} /></Suspense> : null}
    </div>
  );
}

function EchExplainer() {
  const x = S.domains.explainer;
  return (
    <section aria-labelledby="ech-explainer" className="overflow-hidden rounded-(--radius-card) border border-line bg-surface shadow-card">
      <div className="grid gap-0 lg:grid-cols-[1fr_1.4fr]">
        <div className="p-5 sm:p-6">
          <h2 id="ech-explainer" className="flex items-center gap-2 text-2xl">{x.title} <Jargon term="ech" /></h2>
          <p className="mt-2 text-sm text-muted">{x.body}</p>
        </div>
        <div className="grid gap-3 border-t border-line bg-surface-2/40 p-5 sm:grid-cols-2 sm:p-6 lg:border-t-0 lg:border-l">
          <figure className="rounded-2xl border border-bad/30 bg-surface p-4">
            <figcaption className="mb-3 flex items-center gap-2 text-sm font-semibold text-bad"><ShieldOff aria-hidden className="size-4" />{x.on}</figcaption>
            <RequestPath compact state="blocked" blockedAt={0} label={x.onLabel} />
            <p className="mt-3 text-xs text-muted">{x.onCaption}</p>
          </figure>
          <figure className="rounded-2xl border border-ok/30 bg-surface p-4">
            <figcaption className="mb-3 flex items-center gap-2 text-sm font-semibold text-ok"><ShieldCheck aria-hidden className="size-4" />{x.off}</figcaption>
            <RequestPath compact state="flowing" label={x.offLabel} />
            <p className="mt-3 text-xs text-muted">{x.offCaption}</p>
          </figure>
        </div>
      </div>
    </section>
  );
}

function EchStatus({ zone }: { zone: Zone }) {
  const { echOff } = useZoneActions();
  const e = S.domains.ech;
  if (zone.missing) return null;
  const tone = zone.ech === "on" ? "warn" : zone.ech === "off" ? "ok" : "neutral";
  return (
    <div className="space-y-2.5 rounded-2xl border border-line bg-surface-2/50 p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone={tone} icon={zone.ech === "on" ? <ShieldOff aria-hidden className="size-3.5" /> : <ShieldCheck aria-hidden className="size-3.5" />}>
          {zone.ech === "on" ? e.on : zone.ech === "off" ? e.off : e.unknown}
        </Pill>
        <Jargon term="ech" />
      </div>
      <p className="text-sm text-muted">{zone.ech === "on" ? e.explainOn : zone.ech === "off" ? e.explainOff : (zone.echError?.hint ?? e.explainUnknown)}</p>
      {zone.ech === "on" ? (
        <Button size="sm" loading={echOff.isPending} aria-label={e.turnOffAria(zone.name)} onClick={() => echOff.mutate(zone)}>
          {e.turnOff}
        </Button>
      ) : null}
    </div>
  );
}

function ZoneCard({ zone }: { zone: Zone }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { patch } = useZoneActions();
  const [base, setBase] = useState(zone.proxyBase);
  const [conflict, setConflict] = useState(false);
  useEffect(() => setBase(zone.proxyBase), [zone.proxyBase]);

  const resolved = resolveProxyBase(base, zone.name);
  const baseError = resolved.ok ? undefined : resolved.reason === "outside_zone" ? S.domains.proxyBaseOutside(zone.name) : S.domains.proxyBaseInvalid;
  const effective = resolved.ok ? resolved.proxyBase : zone.proxyBase;
  const baseChanged = resolved.ok && resolved.proxyBase !== zone.proxyBase;

  const onError = (e: unknown) => {
    if (isConflict(e)) setConflict(true);
    else toast({ tone: "bad", title: e instanceof ApiError ? e.message : S.common.somethingWrong, ...(e instanceof ApiError ? { description: e.hint } : {}) });
  };

  return (
    <Card className={cn("lift space-y-4 p-5", zone.enabled && !zone.missing && "border-primary/40")} aria-label={zone.name}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span aria-hidden className={cn("flex size-11 shrink-0 items-center justify-center rounded-2xl", zone.missing ? "bg-bad-bg text-bad" : zone.enabled ? "bg-primary text-on-primary" : "bg-surface-2 text-muted")}><Globe className="size-5" /></span>
          <div className="min-w-0">
            <h3 className="text-xl break-all">{zone.name}</h3>
            <p className="text-sm text-muted">{S.domains.routeCount(zone.routeCount)}{!zone.missing ? ` · ${zone.enabled ? S.domains.enabledLabel : S.domains.notEnabledLabel}` : ""}</p>
          </div>
        </div>
        {!zone.missing ? (
          <Switch
            checked={zone.enabled}
            busy={patch.isPending && patch.variables?.zone.id === zone.id && patch.variables.enabled !== undefined}
            label={S.domains.enableAria(zone.name)}
            onChange={(enabled) => patch.mutate({ zone, enabled }, { onSuccess: () => toast({ title: enabled ? S.domains.enabledToast(zone.name) : S.domains.disabledToast(zone.name) }), onError })}
          />
        ) : null}
      </div>

      {zone.missing ? (
        <Callout tone="bad" urgent title={S.domains.missing.title}>{S.domains.missing.body}</Callout>
      ) : null}

      {conflict ? (
        <Callout tone="warn" urgent title={S.domains.conflictTitle} actions={<Button size="sm" onClick={() => { setConflict(false); void qc.invalidateQueries({ queryKey: qk.zones }); }}>{S.common.reload}</Button>}>
          {S.domains.conflictBody}
        </Callout>
      ) : null}

      {!zone.missing ? (
        <>
          <EchStatus zone={zone} />
          {zone.enabled ? (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!resolved.ok || !baseChanged) return;
                patch.mutate({ zone, proxyBase: base.trim() }, { onSuccess: () => toast({ title: S.domains.proxyBaseSaved }), onError });
              }}
            >
              <Field label={S.domains.proxyBaseLabel} hint={S.domains.proxyBaseHint} error={baseError} labelExtra={<Jargon term="proxyBase" />}>
                {(p) => <Input {...p} value={base} placeholder={S.domains.proxyBasePlaceholder(zone.name)} autoCapitalize="none" spellCheck={false} onChange={(e) => setBase(e.target.value)} />}
              </Field>
              <p className="rounded-xl bg-surface-2/60 px-3 py-2 text-sm break-all" aria-live="polite">
                {S.domains.proxyBasePreview(zone.name, effective === zone.name ? "" : effective)}
              </p>
              <Button type="submit" size="sm" loading={patch.isPending && patch.variables?.proxyBase !== undefined} disabled={!baseChanged || !resolved.ok}>{S.domains.proxyBaseSave}</Button>
            </form>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}

function ExternalSection({ onGuide, nav }: { onGuide: (domain: ExternalDomain) => void; nav: LocationApi }) {
  const q = useExternalDomains();
  const [adding, setAdding] = useState(false);
  const unavailable = q.isError && isUnavailable(q.error);
  const e = S.domains.external;

  return (
    <section aria-labelledby="ext-title" className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex items-start gap-3">
          <span aria-hidden className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"><Waypoints className="size-5" /></span>
          <div>
            <h2 id="ext-title" className="text-2xl">{e.title}</h2>
            <p className="max-w-xl text-sm text-muted">{e.help}</p>
          </div>
        </div>
        {!unavailable ? <Button variant="primary" icon={<Plus aria-hidden className="size-4" />} onClick={() => setAdding(true)}>{e.add}</Button> : null}
      </div>

      {q.isLoading ? <Card className="p-5"><Skeleton className="h-6 w-1/3" /></Card> : null}
      {unavailable ? (
        <FeatureUnavailable>
          <p className="mt-2 font-semibold">{e.unavailableTitle}</p>
          <p>{e.unavailableBody}</p>
        </FeatureUnavailable>
      ) : q.isError ? (
        <ErrorMessage error={q.error} onRetry={() => void q.refetch()} />
      ) : null}

      {q.data && q.data.domains.length === 0 ? <p className="text-sm text-muted">{e.empty}</p> : null}
      <ul className="grid items-start gap-4 lg:grid-cols-2">
        {q.data?.domains.map((d) => <ExternalCard key={d.id} domain={d} nav={nav} onGuide={onGuide} />)}
      </ul>

      {adding ? <AddExternalDialog onClose={() => setAdding(false)} onGuide={onGuide} nav={nav} /> : null}
    </section>
  );
}

function ExternalCard({ domain: d, nav, onGuide }: { domain: ExternalDomain; nav: LocationApi; onGuide: (domain: ExternalDomain) => void }) {
  const e = S.domains.external;
  const [removing, setRemoving] = useState(false);
  return (
    <li>
      <Card className="space-y-3 p-5" aria-label={d.name}>
        <div>
          <h3 className="text-xl break-all">{d.name}</h3>
          <p className="text-sm text-muted">{S.domains.routeCount(d.routeCount)} · {e.hostZone}: {d.hostZoneName ?? "?"}</p>
          <p className="text-sm text-muted break-all">{S.domains.proxyBasePreview(d.name, d.proxyBase)}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" onClick={() => nav.open({ type: "add", domainId: d.id })}>{e.addApp}</Button>
          <Button size="sm" onClick={() => onGuide(d)}>{e.seeGuide}</Button>
          <Button size="sm" variant="ghost" aria-label={e.removeAria(d.name)} disabled={d.routeCount > 0} title={d.routeCount > 0 ? e.removeBlocked : undefined} onClick={() => setRemoving(true)}>{e.remove}</Button>
        </div>
        <RouteStatus domain={d} />
        <HostZoneChecklist source={{ domainId: d.id }} heading={S.domains.setup.forDomain(d.name)} />
      </Card>
      {removing ? <RemoveExternalDialog domain={d} onClose={() => setRemoving(false)} /> : null}
    </li>
  );
}

function RemoveExternalDialog({ domain, onClose }: { domain: ExternalDomain; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const e = S.domains.external;
  const remove = useMutation({
    mutationFn: () => api.externalDomains.remove(domain.id),
    onSuccess: async () => {
      await Promise.all([qc.invalidateQueries({ queryKey: qk.externalDomains }), qc.invalidateQueries({ queryKey: ["audit"] })]);
      toast({ title: e.removedToast(domain.name) });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={e.removeTitle(domain.name)}
      footer={
        <>
          <Button onClick={onClose} disabled={remove.isPending}>{S.common.cancel}</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>{e.remove}</Button>
        </>
      }
    >
      <p className="text-sm">{e.removeBody}</p>
      {remove.error ? <div className="mt-3"><ErrorMessage error={remove.error} /></div> : null}
    </Dialog>
  );
}

function AddExternalDialog({ onClose, onGuide, nav }: { onClose: () => void; onGuide: (d: ExternalDomain) => void; nav: LocationApi }) {
  const { usable } = useZoneList();
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [hostZoneId, setHostZoneId] = useState("");
  const [added, setAdded] = useState<ExternalDomain | null>(null);
  const [addedWarnings, setAddedWarnings] = useState<ApiWarning[]>([]);
  const clean = name.trim().toLowerCase();
  const host = hostZoneId || usable[0]?.id || "";
  const hostName = usable.find((z) => z.id === host)?.name ?? "";
  const resolved = resolveExternalDomain({ name: clean, proxyBase: base, hostZoneName: hostName || "host.invalid" });
  const e = S.domains.external;
  // Typing is validated with the same rules as the server, but only after the first character, and never as an error while empty.
  const problem = clean === "" ? null : resolved.ok ? null : resolved.reason;
  const baseProblem = problem === "invalid_proxy_base" || problem === "outside_domain" ? problem : null;
  const nameProblem = problem === "invalid_domain" || problem === "inside_host_zone" ? problem : null;

  const create = useMutation({
    mutationFn: () => api.externalDomains.create({ name: clean, hostZoneId: host, ...(base.trim() === "" ? {} : { proxyBase: base.trim().toLowerCase() }) }),
    onSuccess: async (r) => {
      await Promise.all([qc.invalidateQueries({ queryKey: qk.externalDomains }), qc.invalidateQueries({ queryKey: ["audit"] })]);
      toast({ title: e.added(r.domain.name) });
      setAddedWarnings(r.warnings);
      setAdded(r.domain);
    },
  });
  const apiProblem = create.error instanceof ApiError ? e.errors[create.error.code] : undefined;

  if (added) {
    return (
      <Dialog open onClose={onClose} size="lg" title={e.added(added.name)} footer={<Button onClick={onClose}>{S.common.close}</Button>}>
        <div className="space-y-4">
          <h3 className="text-xl">{e.nextTitle}</h3>
          <p className="text-sm text-muted">{e.nextBody}</p>
          {addedWarnings.filter((w) => w.code === WARN.routePatternRejected).map((w) => <RouteRefused key={w.code} warning={w} zone={added.hostZoneName} />)}
          {added.route.state === "present" ? <Callout tone="ok">{e.route.createdNote(added.route.pattern)}</Callout> : null}
          <HostZoneChecklist source={{ domainId: added.id }} autoRun heading={S.domains.setup.title} />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => { onClose(); nav.open({ type: "add", domainId: added.id }); }}>{e.addApp}</Button>
            <Button onClick={() => { onClose(); onGuide(added); }}>{e.seeGuide}</Button>
          </div>
        </div>
      </Dialog>
    );
  }

  const submittable = clean !== "" && resolved.ok && host !== "";
  return (
    <Dialog
      open
      onClose={onClose}
      title={e.addTitle}
      footer={
        <>
          <Button onClick={onClose}>{S.common.cancel}</Button>
          <Button variant="primary" loading={create.isPending} disabled={!submittable} onClick={() => create.mutate()}>{e.submit}</Button>
        </>
      }
    >
      <form className="space-y-5" onSubmit={(ev) => { ev.preventDefault(); if (submittable) create.mutate(); }}>
        <Field label={e.nameLabel} hint={e.nameHint} error={nameProblem ? e.errors[nameProblem === "inside_host_zone" ? ERR.domainInHostZone : ERR.invalidDomain] : undefined}>
          {(p) => <Input {...p} data-autofocus placeholder="example.com" autoCapitalize="none" spellCheck={false} value={name} onChange={(ev) => setName(ev.target.value)} />}
        </Field>
        <Field label={e.baseLabel} hint={e.baseHint(clean)} optional={S.common.optional} error={baseProblem ? e.errors[ERR.invalidProxyBase] : undefined}>
          {(p) => <Input {...p} placeholder={`proxy.${clean || "example.com"}`} autoCapitalize="none" spellCheck={false} value={base} onChange={(ev) => setBase(ev.target.value)} />}
        </Field>
        <p className="rounded-xl bg-surface-2/60 px-3 py-2 text-sm text-muted">{e.baseRule}</p>
        {usable.length === 0 ? (
          <Callout tone="warn">{e.noHost}</Callout>
        ) : (
          <Field label={e.hostLabel} hint={e.hostHint}>
            {(p) => (
              <Select {...p} value={host} onChange={(ev) => setHostZoneId(ev.target.value)}>
                {usable.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </Select>
            )}
          </Field>
        )}
        {create.error ? (isUnavailable(create.error) ? <FeatureUnavailable><p className="mt-2 font-semibold">{e.unavailableTitle}</p></FeatureUnavailable> : apiProblem ? <Callout tone="bad" urgent>{apiProblem}</Callout> : <ErrorMessage error={create.error} />) : null}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}