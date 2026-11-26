import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BadgeCheck, ExternalLink, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api/endpoints";
import { qk, useRouteDetail } from "../../api/queries";
import type { DnsRecordsCard, RouteDetail } from "../../api/types";
import { FIND_PROVIDER_STEPS, PROVIDERS, REMINDER_AFTER_MS, getProvider, publicDnsUrl, type Provider } from "../../guide/providers";
import { envLines, groupHostnames } from "../../lib/hostnames";
import type { LocationApi } from "../../lib/location";
import { readPref, writePref } from "../../lib/storage";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { CopyBlock } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Field, Input, Pill, Select, Skeleton } from "../../ui/primitives";
import { Tab, TabList, TabPanel, Tabs } from "../../ui/Tabs";
import { DnsRecordsFull } from "./DnsRecordsCard";

/** Example records used before a real app exists, so the whole flow can be previewed and reviewed. */
export function previewCard(domain: string): DnsRecordsCard {
  const host = `quiz.proxy.${domain}`;
  return {
    hostname: host,
    domain,
    fallbackOrigin: "saas.your-host-zone.example",
    records: [
      { id: "p1", purpose: "traffic", type: "CNAME", name: host, value: "saas.your-host-zone.example", status: "pending" },
      { id: "p2", purpose: "ownership", type: "TXT", name: `_cf-custom-hostname.${host}`, value: "00000000-0000-0000-0000-000000000000", status: "pending" },
      { id: "p3", purpose: "cert", type: "TXT", name: `_acme-challenge.${host}`, value: "example-validation-code-shown-after-you-add-an-app", status: "pending" },
    ],
  };
}

/** Which tab of the stepper the owner is on. Exported for tests. */
export type GuideStep = 0 | 1 | 2 | 3;

/**
 * The "Connect your own domain" guide (PRD 3.2, Mode B). Four steps: pick provider tab, copy the records,
 * check them, use the address. Driven by a real route (`routeId`) or, before one exists, by example records.
 */
export function GuideModal({ routeId, previewDomain, onClose, nav }: { routeId?: string | undefined; previewDomain?: string | undefined; onClose: () => void; nav?: LocationApi | undefined }) {
  const [step, setStep] = useState<GuideStep>(0);
  const [providerId, setProviderId] = useState<string>(() => readPref("guide.provider", "other"));
  const [activeRoute, setActiveRoute] = useState<string | undefined>(routeId);
  const detail = useRouteDetail(activeRoute ?? null);
  const provider = getProvider(providerId);
  const [shortNames, setShortNames] = useState(true);

  useEffect(() => setShortNames(provider.hostField !== "full"), [provider.hostField]);
  useEffect(() => writePref("guide.provider", providerId), [providerId]);

  const live = detail.data;
  const card: DnsRecordsCard | null = live?.dnsRecords ?? (routeId ? null : previewCard(previewDomain ?? "example.com"));
  const isPreview = !routeId;
  const title = live ? S.guide.forAddress(live.route.hostname) : S.guide.title;

  return (
    <Dialog
      open
      variant="drawer"
      size="lg"
      onClose={onClose}
      title={S.guide.title}
      description={`${S.guide.stepOf(step + 1, S.guide.steps[step] ?? "")} · ${title}`}
      footer={
        <div className="flex w-full justify-between gap-3">
          <Button onClick={() => setStep((s) => (Math.max(0, s - 1) as GuideStep))} disabled={step === 0}>{S.guide.back}</Button>
          {step < 3 ? <Button variant="primary" onClick={() => setStep((s) => (Math.min(3, s + 1) as GuideStep))}>{S.guide.next}</Button> : <Button variant="primary" onClick={onClose}>{S.guide.finish}</Button>}
        </div>
      }
    >
      <ol className="mb-5 flex gap-2" aria-label={S.guide.steps.join(", ")}>
        {S.guide.steps.map((name, i) => (
          <li key={name} aria-current={i === step ? "step" : undefined} className="flex-1">
            <button type="button" onClick={() => setStep(i as GuideStep)} className="block w-full text-left" aria-label={S.guide.stepOf(i + 1, name)}>
              <span className={cn("block h-1.5 rounded-full", i <= step ? "bg-primary" : "bg-line")} />
              <span className={cn("mt-1 block text-xs", i === step ? "font-semibold" : "text-muted max-sm:sr-only")}>{name}</span>
            </button>
          </li>
        ))}
      </ol>

      {isPreview ? (
        <Callout tone="info" className="mb-5" title={S.guide.preview.badge}>{S.guide.preview.body}</Callout>
      ) : null}

      {routeId && detail.isLoading ? <div className="space-y-3" aria-busy="true"><Skeleton className="h-10" /><Skeleton className="h-32" /></div> : null}
      {routeId && detail.isError ? <ErrorMessage error={detail.error} onRetry={() => void detail.refetch()} /> : null}

      {step === 0 ? <StepProvider providerId={providerId} onPick={setProviderId} domain={card?.domain ?? previewDomain ?? ""} nav={nav} /> : null}
      {step === 1 && card ? (
        <StepRecords
          card={card}
          provider={provider}
          shortNames={shortNames}
          setShortNames={setShortNames}
          selector={live ? <AddressSwitch detail={live} active={activeRoute ?? live.route.id} onPick={setActiveRoute} /> : null}
        />
      ) : null}
      {step === 2 && card ? <StepCheck card={card} detail={live} preview={isPreview} /> : null}
      {step === 3 ? <StepDone detail={live} nav={nav} onClose={onClose} /> : null}
      {step > 0 && !card && !detail.isLoading && !detail.isError ? <Callout tone="info">{S.common.notAvailableBody}</Callout> : null}
    </Dialog>
  );
}

function AddressSwitch({ detail, active, onPick }: { detail: RouteDetail; active: string; onPick: (id: string) => void }) {
  const entry = groupHostnames([detail.route, ...detail.siblings]).find((e) => e.cloud.id === detail.route.id || e.site?.id === detail.route.id);
  const options = entry ? [entry.cloud, ...(entry.site ? [entry.site] : [])] : [detail.route];
  if (options.length < 2) return null;
  return (
    <Field label={S.guide.s2.fullName}>
      {(p) => (
        <Select {...p} value={active} onChange={(e) => onPick(e.target.value)}>
          {options.map((r) => <option key={r.id} value={r.id}>{r.hostname}</option>)}
        </Select>
      )}
    </Field>
  );
}

function StepProvider({ providerId, onPick, domain, nav }: { providerId: string; onPick: (id: string) => void; domain: string; nav?: LocationApi | undefined }) {
  const [lookup, setLookup] = useState(domain);
  const provider = getProvider(providerId);
  return (
    <section aria-labelledby="g1" className="space-y-4">
      <div>
        <h3 id="g1" className="text-xl">{S.guide.s1.title}</h3>
        <p className="mt-1 text-sm text-muted">{S.guide.s1.intro}</p>
      </div>
      <Tabs value={providerId} onValueChange={onPick}>
        <TabList aria-label={S.guide.s1.tabsLabel}>
          {PROVIDERS.map((p) => <Tab key={p.id} value={p.id}>{p.name}</Tab>)}
        </TabList>
        {PROVIDERS.map((p) => (
          <TabPanel key={p.id} value={p.id}>
            <ProviderPanel provider={p} nav={nav} />
          </TabPanel>
        ))}
      </Tabs>

      {provider.id === "other" ? (
        <div className="space-y-3 rounded-2xl border border-line bg-surface p-4">
          <h4 className="text-lg">{S.guide.s1.findTitle}</h4>
          <ol className="list-decimal space-y-1.5 pl-5 text-sm">
            {FIND_PROVIDER_STEPS.map((t) => <li key={t}>{t}</li>)}
          </ol>
          <Field label={S.guide.s1.findDomainLabel} hint={S.guide.s1.findNsHint}>
            {(p) => <Input {...p} value={lookup} onChange={(e) => setLookup(e.target.value)} placeholder="example.com" autoCapitalize="none" spellCheck={false} />}
          </Field>
          <a
            href={lookup.trim() ? publicDnsUrl(lookup.trim(), "NS") : undefined}
            aria-disabled={!lookup.trim()}
            target="_blank"
            rel="noopener noreferrer"
            className={cn("inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-primary underline-offset-4 hover:underline", !lookup.trim() && "pointer-events-none opacity-50")}
          >
            <ExternalLink aria-hidden className="size-4" />
            {S.guide.s1.findOpen}
          </a>
        </div>
      ) : null}
    </section>
  );
}

const VERIFY_TONE = { verified: "ok", partial: "warn", generic: "neutral" } as const;

function ProviderPanel({ provider, nav }: { provider: Provider; nav?: LocationApi | undefined }) {
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-muted">{provider.tagline}</p>
        <Pill tone={VERIFY_TONE[provider.verification]}>{S.guide.s1.verification[provider.verification]}</Pill>
        <span className="text-xs text-muted">{S.guide.s1.verifiedOn(provider.lastVerified)}</span>
      </div>
      {provider.id === "cloudflare" && nav ? (
        <Button size="sm" onClick={() => nav.goSection("domains")}>{S.guide.s1.cloudflareCta}</Button>
      ) : null}
      <div>
        <h4 className="text-lg">{S.guide.s1.stepsHeading}</h4>
        <ol className="mt-2 list-decimal space-y-2 pl-5">
          {provider.steps.map((t) => <li key={t}>{t}</li>)}
        </ol>
      </div>
      <dl className="grid grid-cols-2 gap-2 rounded-2xl border border-line bg-surface-2/50 p-3.5 text-sm" aria-label={S.guide.s1.fieldsHeading}>
        {(["type", "host", "value", "ttl"] as const).map((k) => (
          <div key={k}>
            <dt className="text-muted">{S.guide.s1.fields[k]}</dt>
            <dd className="font-semibold">{provider.fieldNames[k]}</dd>
          </div>
        ))}
      </dl>
      <div>
        <h4 className="text-lg">{S.guide.s1.gotchasHeading}</h4>
        <ul className="mt-2 list-disc space-y-2 pl-5 text-sm">
          {provider.gotchas.map((t) => <li key={t}>{t}</li>)}
        </ul>
      </div>
      <div>
        <h4 className="text-lg">{S.guide.s1.docsHeading}</h4>
        <ul className="mt-2 space-y-1">
          {provider.officialDocs.map((d) => (
            <li key={d.url}>
              <a href={d.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-primary underline-offset-4 hover:underline">
                <ExternalLink aria-hidden className="size-4 shrink-0" />
                <span>{d.label}</span>
              </a>
            </li>
          ))}
        </ul>
      </div>
      {provider.note ? (
        <Callout tone={provider.verification === "verified" ? "neutral" : "warn"} title={S.guide.s1.noteHeading}>{provider.note}</Callout>
      ) : null}
    </div>
  );
}

function StepRecords({ card, provider, shortNames, setShortNames, selector }: { card: DnsRecordsCard; provider: Provider; shortNames: boolean; setShortNames: (v: boolean) => void; selector: React.ReactNode }) {
  const g = S.guide.s2;
  const help = provider.hostField === "relative" ? g.hostRelative(provider.name) : provider.hostField === "full" ? g.hostFull(provider.name) : g.hostUnknown;
  return (
    <section aria-labelledby="g2" className="space-y-4">
      <div>
        <h3 id="g2" className="text-xl">{g.title}</h3>
        <p className="mt-1 text-sm text-muted">{g.intro(card.records.length)}</p>
      </div>
      {selector}
      <Callout tone="info" title={g.hostHelperTitle}>
        <p>{help}</p>
        <p className="mt-1">{g.fieldsHint(provider.fieldNames)}</p>
        <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 font-semibold">
          <input type="checkbox" className="size-5 accent-(--primary)" checked={shortNames} onChange={(e) => setShortNames(e.target.checked)} />
          {g.showShort}
        </label>
      </Callout>
      <DnsRecordsFull card={card} provider={provider} shortNames={shortNames} showStatus={false} />
      <p className="text-sm text-muted">{g.ttlHint}</p>
      <Callout tone="warn">
        <p>{g.keepRecords}</p>
        <p className="mt-1">{g.caaHint}</p>
      </Callout>
    </section>
  );
}

function StepCheck({ card, detail, preview }: { card: DnsRecordsCard; detail: RouteDetail | undefined; preview: boolean }) {
  const qc = useQueryClient();
  const check = useMutation({
    mutationFn: () => api.routes.check(detail!.route.id),
    onSuccess: (fresh) => qc.setQueryData(qk.route(fresh.route.id), fresh),
  });
  const verified = card.records.filter((r) => r.status === "verified").length;
  const total = card.records.length;
  const status = detail?.route.status;
  const overdue = detail ? Date.now() - Date.parse(detail.route.createdAt) > REMINDER_AFTER_MS && status === "pending_dns" : false;
  const g = S.guide.s3;
  const summary = status === "active" ? g.active : verified === total ? (status === "pending_cert" ? g.waitingCert : g.allFound) : g.waitingRecords(verified, total);

  return (
    <section aria-labelledby="g3" className="space-y-4">
      <div>
        <h3 id="g3" className="text-xl">{g.title}</h3>
        <p className="mt-1 text-sm text-muted">{g.intro}</p>
      </div>
      {preview ? (
        <Callout tone="info">{g.previewOnly}</Callout>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-4">
          <div aria-live="polite">
            <p className="flex items-center gap-2 font-semibold">
              {status === "active" ? <BadgeCheck aria-hidden className="size-5 text-ok" /> : <RefreshCw aria-hidden className="size-4 text-info anim-spin" />}
              {summary}
            </p>
            <p className="text-sm text-muted">{detail?.route.lastCheckedAt ? g.lastChecked(timeAgo(detail.route.lastCheckedAt)) : S.routes.neverChecked} · {g.noTimeout}</p>
          </div>
          <Button size="sm" loading={check.isPending} icon={<RefreshCw aria-hidden className="size-4" />} onClick={() => check.mutate()}>{check.isPending ? g.checking : g.checkNow}</Button>
        </div>
      )}
      {check.error ? <ErrorMessage error={check.error} /> : null}
      {overdue ? (
        <Callout tone="warn" title={g.reminderTitle} urgent>
          <p>{g.reminderBody}</p>
          <p className="mt-1">{g.expiryHint}</p>
        </Callout>
      ) : null}
      <DnsRecordsFull card={card} provider={getProvider("other")} shortNames showStatus={!preview} />
      <p className="flex items-start gap-2 text-sm text-muted"><TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />{g.publicDnsHint}</p>
    </section>
  );
}

function StepDone({ detail, nav, onClose }: { detail: RouteDetail | undefined; nav?: LocationApi | undefined; onClose: () => void }) {
  const g = S.guide.s4;
  if (!detail) {
    return (
      <section aria-labelledby="g4" className="space-y-3">
        <h3 id="g4" className="text-xl">{g.title}</h3>
        <Callout tone="info">{g.notReady}</Callout>
      </section>
    );
  }
  const entry = groupHostnames([detail.route, ...detail.siblings]).find((e) => e.cloud.id === detail.route.id || e.site?.id === detail.route.id);
  const lines = envLines(entry?.cloud.hostname ?? detail.route.hostname, entry?.site?.hostname ?? null);
  const active = detail.route.status === "active";
  return (
    <section aria-labelledby="g4" className="space-y-4">
      <h3 id="g4" className="text-xl">{g.title}</h3>
      <Callout tone={active ? "ok" : "info"}>{active ? g.body : g.notReady}</Callout>
      <Tabs defaultValue="vite">
        <TabList aria-label={g.title}>
          <Tab value="vite">{g.vite}</Tab>
          <Tab value="next">{g.next}</Tab>
          <Tab value="other">{g.other}</Tab>
        </TabList>
        {(["vite", "next", "other"] as const).map((k) => (
          <TabPanel key={k} value={k}><CopyBlock label={S.routes.detail.envFor(g[k])} value={lines[k]} hint={S.routes.detail.envHint} /></TabPanel>
        ))}
      </Tabs>
      {nav ? <Button onClick={() => { onClose(); nav.open({ type: "route", id: detail.route.id }); }}>{g.open}</Button> : null}
    </section>
  );
}
