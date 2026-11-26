import { isValidHostname, resolveProxyBase } from "@convex-relay/shared";
import { useMutation } from "@tanstack/react-query";
import { BookOpen, Globe, Plus, ShieldCheck, ShieldOff } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";
import { ApiError, isConflict, isUnavailable } from "../../api/client";
import { api } from "../../api/endpoints";
import { qk, useExternalDomains } from "../../api/queries";
import type { ExternalDomain } from "../../api/types";
import type { LocationApi } from "../../lib/location";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage, FeatureUnavailable } from "../../ui/Errors";
import { Jargon } from "../../ui/Popover";
import { Callout, Card, EmptyState, Field, Input, Pill, Select, Skeleton, Switch } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
const GuideModal = lazy(() => import("../guide/GuideModal").then((m) => ({ default: m.GuideModal })));
import { useZoneActions, useZoneList, type Zone } from "./hooks";
import { useQueryClient } from "@tanstack/react-query";

export function DomainsSection({ nav }: { nav: LocationApi }) {
  const { zones, isLoading, isError, error, refetch } = useZoneList();
  const [guide, setGuide] = useState<string | null>(null);

  return (
    <div className="space-y-10">
      <header>
        <h1 className="text-3xl sm:text-4xl" tabIndex={-1} data-section-heading>{S.domains.title}</h1>
        <p className="mt-1 max-w-xl text-muted">{S.domains.subtitle}</p>
      </header>

      <section aria-labelledby="cf-title" className="space-y-4">
        <div>
          <h2 id="cf-title" className="text-2xl">{S.domains.cloudflareTitle}</h2>
          <p className="text-sm text-muted">{S.domains.cloudflareHelp}</p>
        </div>
        {isError ? <ErrorMessage error={error} title={S.domains.loadFailed} onRetry={() => void refetch()} /> : null}
        {isLoading ? <Card className="space-y-3 p-5"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-10" /></Card> : null}
        {!isLoading && !isError && zones.length === 0 ? (
          <Card><EmptyState icon={<Globe aria-hidden className="size-7" />} title={S.domains.noZones} body={S.domains.noZonesBody} /></Card>
        ) : null}
        <div className="grid gap-4 lg:grid-cols-2">
          {zones.map((z) => <ZoneCard key={z.id} zone={z} />)}
        </div>
      </section>

      <ExternalSection onGuide={setGuide} nav={nav} />
      {guide !== null ? <Suspense fallback={null}><GuideModal previewDomain={guide} onClose={() => setGuide(null)} nav={nav} /></Suspense> : null}
    </div>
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
    <Card className="space-y-4 p-5" aria-label={zone.name}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-xl break-all">{zone.name}</h3>
          <p className="text-sm text-muted">{S.domains.routeCount(zone.routeCount)}</p>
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

function ExternalSection({ onGuide, nav }: { onGuide: (domain: string) => void; nav: LocationApi }) {
  const q = useExternalDomains();
  const [adding, setAdding] = useState(false);
  const unavailable = q.isError && isUnavailable(q.error);
  const e = S.domains.external;

  return (
    <section aria-labelledby="ext-title" className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="ext-title" className="text-2xl">{e.title}</h2>
          <p className="max-w-xl text-sm text-muted">{e.help}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon={<BookOpen aria-hidden className="size-4" />} onClick={() => onGuide("example.com")}>{e.previewGuide}</Button>
          {!unavailable ? <Button icon={<Plus aria-hidden className="size-4" />} onClick={() => setAdding(true)}>{e.add}</Button> : null}
        </div>
      </div>

      {q.isLoading ? <Card className="p-5"><Skeleton className="h-6 w-1/3" /></Card> : null}
      {unavailable ? (
        <FeatureUnavailable>
          <p className="mt-2 font-semibold">{e.comingTitle}</p>
          <p>{e.comingBody}</p>
        </FeatureUnavailable>
      ) : q.isError ? (
        <ErrorMessage error={q.error} onRetry={() => void q.refetch()} />
      ) : null}

      {q.data && q.data.domains.length === 0 ? <p className="text-sm text-muted">{e.empty}</p> : null}
      {q.data && q.data.hostZoneSetup?.some((h) => !h.fallbackOriginActive || !h.routePresent) ? (
        <Callout tone="warn" title={e.setupTitle}>{e.setupBody}</Callout>
      ) : null}
      <ul className="grid gap-4 lg:grid-cols-2">
        {q.data?.domains.map((d) => (
          <li key={d.id}>
            <Card className="space-y-2 p-5">
              <h3 className="text-xl break-all">{d.name}</h3>
              <p className="text-sm text-muted">{S.domains.routeCount(d.routeCount)} · {e.hostZone}: {d.hostZoneName}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => nav.open({ type: "add", domainId: d.id })}>{e.addApp}</Button>
                <Button size="sm" variant="ghost" onClick={() => onGuide(d.name)}>{e.seeGuide}</Button>
              </div>
            </Card>
          </li>
        ))}
      </ul>

      {adding ? <AddExternalDialog onClose={() => setAdding(false)} onAdded={(d) => { onGuide(d.name); }} nav={nav} /> : null}
    </section>
  );
}

function AddExternalDialog({ onClose, onAdded, nav }: { onClose: () => void; onAdded: (d: ExternalDomain) => void; nav: LocationApi }) {
  const { usable } = useZoneList();
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [hostZoneId, setHostZoneId] = useState("");
  const [added, setAdded] = useState<ExternalDomain | null>(null);
  const clean = name.trim().toLowerCase();
  const valid = isValidHostname(clean);
  const host = hostZoneId || usable[0]?.id || "";
  const e = S.domains.external;

  const create = useMutation({
    mutationFn: () => api.externalDomains.create({ name: clean, hostZoneId: host }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: qk.externalDomains });
      await qc.invalidateQueries({ queryKey: ["audit"] });
      toast({ title: e.added(r.domain.name) });
      setAdded(r.domain);
    },
  });

  if (added) {
    return (
      <Dialog open onClose={onClose} title={e.added(added.name)} footer={<Button onClick={onClose}>{S.common.close}</Button>}>
        <div className="space-y-4">
          <h3 className="text-xl">{e.nextTitle}</h3>
          <p className="text-sm text-muted">{e.nextBody}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => { onClose(); nav.open({ type: "add", domainId: added.id }); }}>{e.addApp}</Button>
            <Button onClick={() => { onClose(); onAdded(added); }}>{e.seeGuide}</Button>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={e.addTitle}
      footer={
        <>
          <Button onClick={onClose}>{S.common.cancel}</Button>
          <Button variant="primary" loading={create.isPending} disabled={!valid || !host} onClick={() => create.mutate()}>{e.submit}</Button>
        </>
      }
    >
      <form className="space-y-5" onSubmit={(ev) => { ev.preventDefault(); if (valid && host) create.mutate(); }}>
        <Field label={e.nameLabel} hint={e.nameHint} error={clean && !valid ? S.routes.add.errors.invalid_label : undefined}>
          {(p) => <Input {...p} data-autofocus placeholder="example.com" autoCapitalize="none" spellCheck={false} value={name} onChange={(ev) => setName(ev.target.value)} />}
        </Field>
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
        {create.error ? (isUnavailable(create.error) ? <FeatureUnavailable><p className="mt-2 font-semibold">{e.comingTitle}</p></FeatureUnavailable> : <ErrorMessage error={create.error} />) : null}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}





