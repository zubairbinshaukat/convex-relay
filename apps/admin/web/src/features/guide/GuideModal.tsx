import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, BookOpen, ExternalLink, Hourglass, Info, MousePointerClick, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { fetchRouteDetail } from "../../api/loaders";
import { qk, useHostZoneSetup, useRouteDetail } from "../../api/queries";
import type { DnsRecordsCard, ExternalDomain, RouteDetailView as RouteDetail } from "../../api/types";
import { FIND_PROVIDER_STEPS, PROVIDERS, getProvider, publicDnsUrl, type Provider } from "../../guide/providers";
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
import { Celebration, Monogram, MoreDetails, ProgressRing, Stepper } from "../../ui/visuals";
import { RecordCheckList, RecordFormCard } from "./DnsRecordsCard";

/**
 * Before an app exists the guide shows an EXAMPLE address on the real external domain: the CNAME target is the host
 * zone's real fallback origin (from its setup status), nothing else is invented. `null` while the host zone has no
 * fallback origin yet, because then there is no real target to show.
 */
export function previewCard(domain: ExternalDomain, fallbackOrigin: string | null): DnsRecordsCard | null {
  if (fallbackOrigin === null) return null;
  const host = `shop.${domain.proxyBase}`;
  return {
    hostname: host,
    domain: domain.name,
    hostZoneName: domain.hostZoneName,
    fallbackOrigin,
    certificateMethod: "http",
    hostnameStatus: null,
    sslStatus: null,
    errors: [],
    records: [{ id: "preview-cname", purpose: "traffic", type: "CNAME", name: host, value: fallbackOrigin, status: "pending", required: true, detail: null }],
  };
}
/** Which screen of the guide the owner is on. Exported for tests. */
export type GuideStep = 0 | 1 | 2 | 3 | 4;
const LAST: GuideStep = 4;

const VERIFY_TONE = { verified: "ok", partial: "warn", generic: "neutral" } as const;

/**
 * The "Connect your own domain" guide (PRD 3.2, Mode B), one idea per screen: pick the provider, find its DNS
 * page, add the records (drawn like the provider's form), watch them being found, then use the address.
 * Driven by a real route (`routeId`) or, before one exists, by example records.
 */
export function GuideModal({ routeId, previewDomain, onClose, nav }: { routeId?: string | undefined; previewDomain?: ExternalDomain | undefined; onClose: () => void; nav?: LocationApi | undefined }) {
  const [step, setStep] = useState<GuideStep>(0);
  const [providerId, setProviderId] = useState<string>(() => readPref("guide.provider", "other"));
  const [activeRoute, setActiveRoute] = useState<string | undefined>(routeId);
  const detail = useRouteDetail(activeRoute ?? null);
  const provider = getProvider(providerId);
  const [shortNames, setShortNames] = useState(true);
  const [added, setAdded] = useState<Record<string, boolean>>({});

  useEffect(() => setShortNames(provider.hostField !== "full"), [provider.hostField]);
  useEffect(() => writePref("guide.provider", providerId), [providerId]);

  // Without a route the guide previews an example address on the real domain, with the real fallback origin.
  const setup = useHostZoneSetup(!routeId && previewDomain ? { domainId: previewDomain.id } : null);
  const live = detail.data;
  const card: DnsRecordsCard | null = live?.dnsRecords ?? (routeId || !previewDomain ? null : previewCard(previewDomain, setup.data?.fallbackOrigin ?? null));
  const isPreview = !routeId;
  const title = live ? S.guide.forAddress(live.route.hostname) : S.guide.title;
  const total = S.guide.steps.length;
  const go = (s: number) => setStep(Math.max(0, Math.min(LAST, s)) as GuideStep);

  return (
    <Dialog
      open
      variant="drawer"
      size="lg"
      onClose={onClose}
      title={S.guide.title}
      description={`${S.guide.stepOf(step + 1, total, S.guide.steps[step] ?? "")} · ${title}`}
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <Button onClick={() => go(step - 1)} disabled={step === 0}>{S.guide.back}</Button>
          <span aria-hidden className="hidden text-sm text-muted sm:inline">{step + 1} / {total}</span>
          {step < LAST ? (
            <Button variant="primary" onClick={() => go(step + 1)} icon={<ArrowRight aria-hidden className="size-4" />} className="flex-row-reverse">{S.guide.next}</Button>
          ) : (
            <Button variant="primary" onClick={onClose}>{S.guide.finish}</Button>
          )}
        </div>
      }
    >
      <Stepper steps={S.guide.steps} current={step} onStep={go} label={S.guide.stepsLabel} className="mb-6" />

      {isPreview ? (
        step === 0 ? (
          <Callout tone="info" className="mb-5" title={S.guide.preview.badge}>{card ? S.guide.preview.body(card.hostname) : S.guide.preview.needsSetup}</Callout>
        ) : (
          <Pill tone="info" className="mb-4">{S.guide.preview.badge}</Pill>
        )
      ) : null}

      {routeId && detail.isLoading ? <div className="space-y-3" aria-busy="true"><Skeleton className="h-10" /><Skeleton className="h-32" /></div> : null}
      {routeId && detail.isError ? <ErrorMessage error={detail.error} onRetry={() => void detail.refetch()} /> : null}

      <div key={step} className="anim-rise">
        {step === 0 ? <StepProvider providerId={providerId} onPick={setProviderId} domain={card?.domain ?? previewDomain?.name ?? ""} nav={nav} /> : null}
        {step === 1 ? <StepOpenDns provider={provider} /> : null}
        {step === 2 && card ? (
          <StepRecords
            card={card}
            provider={provider}
            shortNames={shortNames}
            setShortNames={setShortNames}
            added={added}
            setAdded={(id, v) => setAdded((a) => ({ ...a, [id]: v }))}
            selector={live ? <AddressSwitch detail={live} active={activeRoute ?? live.route.id} onPick={setActiveRoute} /> : null}
          />
        ) : null}
        {step === 3 && card ? <StepCheck card={card} detail={live} preview={isPreview} /> : null}
        {step === 4 ? <StepDone detail={live} nav={nav} onClose={onClose} /> : null}
        {(step === 2 || step === 3) && !card && !detail.isLoading && !detail.isError && !setup.isLoading ? <Callout tone="info">{isPreview ? S.guide.preview.needsSetup : S.common.notAvailableBody}</Callout> : null}
      </div>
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

function StepHeading({ id, title, intro }: { id: string; title: string; intro?: ReactNode }) {
  return (
    <div>
      <h3 id={id} className="text-2xl">{title}</h3>
      {intro ? <p className="mt-1 text-sm text-muted">{intro}</p> : null}
    </div>
  );
}

function VerificationBadge({ provider }: { provider: Provider }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Pill tone={VERIFY_TONE[provider.verification]}>{S.guide.s1.verification[provider.verification]}</Pill>
      <span className="text-xs text-muted">{S.guide.s1.verifiedOn(provider.lastVerified)}</span>
    </div>
  );
}

// ------------------------------------------------------------------ step 1: provider

function StepProvider({ providerId, onPick, domain, nav }: { providerId: string; onPick: (id: string) => void; domain: string; nav?: LocationApi | undefined }) {
  const [lookup, setLookup] = useState(domain);
  return (
    <section aria-labelledby="g1" className="space-y-5">
      <StepHeading id="g1" title={S.guide.s1.title} intro={S.guide.s1.intro} />
      <Tabs value={providerId} onValueChange={onPick}>
        <TabList tiles aria-label={S.guide.s1.tabsLabel}>
          {PROVIDERS.map((p) => (
            <Tab
              key={p.id}
              value={p.id}
              tile

            >
              <Monogram name={p.name} seed={p.id} className="size-9 rounded-xl text-base" />
              <span className="min-w-0">
                <span className="block text-sm leading-tight font-semibold">{p.name}</span>
                <span className="mt-0.5 block text-xs font-normal text-muted">{S.guide.s1.verificationShort[p.verification]}</span>
              </span>
            </Tab>
          ))}
        </TabList>
        {PROVIDERS.map((p) => (
          <TabPanel key={p.id} value={p.id} className="mt-5">
            <ProviderSummary provider={p} nav={nav} />
          </TabPanel>
        ))}
      </Tabs>

      {providerId === "other" ? (
        <div className="space-y-3 rounded-2xl border border-line bg-surface p-4">
          <h4 className="text-lg">{S.guide.s1.findTitle}</h4>
          <ol className="space-y-2 text-sm">
            {FIND_PROVIDER_STEPS.map((t, i) => (
              <li key={t} className="flex gap-3">
                <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-xs font-bold">{i + 1}</span>
                <span>{t}</span>
              </li>
            ))}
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

/** The provider's own menu path (from its tagline, e.g. "Domain Portfolio → DNS") as breadcrumb chips. */
function Breadcrumb({ text }: { text: string }) {
  const parts = text.split("→").map((s) => s.trim()).filter(Boolean);
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {parts.map((p, i) => (
        <span key={p} className="inline-flex items-center gap-1.5">
          {i > 0 ? <ArrowRight aria-hidden className="size-3.5 text-muted" /> : null}
          <span className="rounded-lg border border-line bg-canvas px-2 py-0.5 text-sm font-semibold">{p}</span>
        </span>
      ))}
    </span>
  );
}

function ProviderSummary({ provider, nav }: { provider: Provider; nav?: LocationApi | undefined }) {
  return (
    <div className="flex flex-wrap items-start gap-4 rounded-2xl border border-line bg-surface p-4">
      <Monogram name={provider.name} seed={provider.id} className="size-14 text-2xl" />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="font-serif text-xl font-semibold">{S.guide.s1.youPicked(provider.name)}</p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">{S.guide.s1.whereLabel}:</span>
          <Breadcrumb text={provider.tagline} />
        </div>
        <VerificationBadge provider={provider} />
        {provider.id === "cloudflare" ? (
          <div className="space-y-2 pt-1">
            <p className="text-sm">{S.guide.s1.cloudflareNote}</p>
            {nav ? <Button size="sm" onClick={() => nav.goSection("domains")}>{S.guide.s1.cloudflareCta}</Button> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ step 2: open the DNS page

function StepOpenDns({ provider }: { provider: Provider }) {
  const s1 = S.guide.s1;
  return (
    <section aria-labelledby="g2" className="space-y-5">
      <div className="flex items-start gap-3">
        <Monogram name={provider.name} seed={provider.id} className="size-12" />
        <div className="min-w-0">
          <StepHeading id="g2" title={provider.id === "other" ? s1.stepsHeading : `${provider.name}: ${s1.stepsHeading.toLowerCase()}`} intro={provider.id === "other" ? s1.stepsIntroGeneric : s1.stepsIntro(provider.name)} />
          <div className="mt-2"><VerificationBadge provider={provider} /></div>
        </div>
      </div>

      {provider.verification !== "verified" && provider.note ? (
        <Callout tone="warn" title={s1.noteHeading}>{provider.note}</Callout>
      ) : null}

      <ol className="relative space-y-3 before:absolute before:top-4 before:bottom-4 before:left-[1.1875rem] before:w-0.5 before:bg-line" aria-label={s1.stepsHeading}>
        {provider.steps.map((t, i) => (
          <li key={t} className="relative flex gap-4">
            <span aria-hidden className={cn("relative z-10 flex size-10 shrink-0 items-center justify-center rounded-full border-2 font-serif text-lg font-semibold", i === 0 ? "border-primary bg-primary text-on-primary" : "border-line-strong bg-surface text-ink")}>
              {i === 0 ? <MousePointerClick className="size-5" /> : i + 1}
            </span>
            <p className="min-w-0 flex-1 rounded-2xl border border-line bg-surface px-4 py-3 text-[0.95rem]">{t}</p>
          </li>
        ))}
      </ol>

      <div className="rounded-2xl border border-line bg-surface-2/50 p-4">
        <p className="mb-3 text-sm font-semibold">{s1.fieldsHeading}</p>
        <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
          {(["type", "host", "value", "ttl"] as const).map((k, i) => (
            <div key={k} className="rounded-xl bg-surface px-3 py-2">
              <dt className="flex items-center gap-1.5 text-xs text-muted">
                <span aria-hidden className="flex size-4 items-center justify-center rounded-full bg-line text-[0.6rem] font-bold text-ink">{i + 1}</span>
                {s1.fields[k]}
              </dt>
              <dd className="mt-0.5 font-semibold break-words">{provider.fieldNames[k]}</dd>
            </div>
          ))}
        </dl>
      </div>

      <MoreDetails summary={<span className="inline-flex items-center gap-2"><TriangleAlert aria-hidden className="size-4 text-warn" />{s1.gotchasHeading} ({provider.gotchas.length})</span>}>
        <ul className="space-y-2">
          {provider.gotchas.map((t) => (
            <li key={t} className="flex gap-2"><span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-warn" /><span>{t}</span></li>
          ))}
        </ul>
      </MoreDetails>

      <div>
        <h4 className="flex items-center gap-2 text-lg"><BookOpen aria-hidden className="size-5 text-primary" />{s1.docsHeading}</h4>
        <ul className="mt-1">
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

      {provider.verification === "verified" && provider.note ? (
        <MoreDetails summary={<span className="inline-flex items-center gap-2"><Info aria-hidden className="size-4 text-info" />{s1.aboutHeading}</span>}>
          <p className="font-semibold">{s1.noteHeading}</p>
          <p className="mt-1 text-muted">{provider.note}</p>
        </MoreDetails>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------------ step 3: add the records

function StepRecords({
  card,
  provider,
  shortNames,
  setShortNames,
  added,
  setAdded,
  selector,
}: {
  card: DnsRecordsCard;
  provider: Provider;
  shortNames: boolean;
  setShortNames: (v: boolean) => void;
  added: Record<string, boolean>;
  setAdded: (id: string, v: boolean) => void;
  selector: ReactNode;
}) {
  const g = S.guide.s2;
  const help = provider.hostField === "relative" ? g.hostRelative(provider.name) : provider.hostField === "full" ? g.hostFull(provider.name) : g.hostUnknown;
  const needed = card.records.filter((r) => r.required);
  const optional = card.records.filter((r) => !r.required);
  const count = needed.filter((r) => added[r.id]).length;
  const total = needed.length;
  return (
    <section aria-labelledby="g3" className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <StepHeading id="g3" title={g.title} intro={g.intro(total)} />
        <ProgressRing value={count} total={total} size={58} label={g.addedProgress(count, total)} tone={count === total ? "ok" : "primary"} />
      </div>
      {selector}
      <div className="rounded-2xl border border-info/25 bg-info-bg p-4 text-sm">
        <p className="font-semibold text-info">{g.hostHelperTitle}</p>
        <p className="mt-1 text-ink/90">{help}</p>
        <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-3 font-semibold">
          <input type="checkbox" className="size-5 accent-(--primary)" checked={shortNames} onChange={(e) => setShortNames(e.target.checked)} />
          {g.showShort}
        </label>
      </div>
      <p className="flex items-start gap-2 text-xs text-muted"><Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />{g.drawingNote[provider.verification](provider.name)}</p>
      <ol className="space-y-5">
        {needed.map((r, i) => (
          <RecordFormCard key={r.id} record={r} index={i} total={total} card={card} provider={provider} shortNames={shortNames} added={added[r.id] === true} onAdded={(v) => setAdded(r.id, v)} />
        ))}
      </ol>
      <p className="text-sm text-muted" aria-live="polite">{g.addedProgress(count, total)}. {g.addedHint}</p>
      <p className="text-sm text-muted">{S.routes.detail.records.certMethod(card.certificateMethod)}</p>
      {optional.length > 0 ? (
        <MoreDetails summary={g.optionalTitle(optional.length)}>
          <p className="mb-3 text-sm text-muted">{g.optionalBody}</p>
          <ol className="space-y-5">
            {optional.map((r, i) => (
              <RecordFormCard key={r.id} record={r} index={i} total={optional.length} card={card} provider={provider} shortNames={shortNames} added={added[r.id] === true} onAdded={(v) => setAdded(r.id, v)} />
            ))}
          </ol>
        </MoreDetails>
      ) : null}
      <MoreDetails summary={g.goodToKnow}>
        <ul className="space-y-2 text-muted">
          <li>{g.ttlHint}</li>
          <li>{g.keepRecords}</li>
          <li>{g.caaHint}</li>
        </ul>
      </MoreDetails>
    </section>
  );
}

// ------------------------------------------------------------------ step 4: check

type StageState = "done" | "now" | "later";

function Stages({ states }: { states: [StageState, StageState, StageState] }) {
  const g = S.guide.s3;
  const names = [g.stages.records, g.stages.padlock, g.stages.live];
  return (
    <ol aria-label={g.stagesLabel} className="grid grid-cols-3 gap-2">
      {names.map((n, i) => {
        const st = states[i]!;
        return (
          <li key={n} className={cn("rounded-xl border px-2.5 py-2 text-center text-xs font-semibold transition-colors", st === "done" && "border-ok/30 bg-ok-bg text-ok", st === "now" && "border-info/40 bg-info-bg text-info", st === "later" && "border-line text-muted")}>
            <span className={cn("mx-auto mb-1 block h-1 rounded-full", st === "done" ? "bg-ok" : st === "now" ? "skeleton bg-info" : "bg-line")} aria-hidden />
            {n}
            <span className="sr-only"> ({g.stageState[st]})</span>
          </li>
        );
      })}
    </ol>
  );
}

function StepCheck({ card, detail, preview }: { card: DnsRecordsCard; detail: RouteDetail | undefined; preview: boolean }) {
  const qc = useQueryClient();
  // "Check now" runs the whole read again AND asks Cloudflare to look again (it restarts its own waiting time).
  const check = useMutation({
    mutationFn: async () => {
      const fresh = await fetchRouteDetail(detail!.route.id, undefined, { refresh: true });
      qc.setQueryData(qk.route(detail!.route.id), fresh);
      await qc.invalidateQueries({ queryKey: qk.routes });
    },
  });
  const needed = card.records.filter((r) => r.required);
  const verified = needed.filter((r) => r.status === "verified").length;
  const total = needed.length;
  const status = detail?.route.status;
  // E9: the server decides (24 hours without the records); it never gives up on its own side.
  const overdue = detail?.check?.reminderDue === true && status === "pending_dns";
  const g = S.guide.s3;
  const active = status === "active";
  const summary = active ? g.active : verified === total ? (status === "pending_cert" ? g.waitingCert : g.allFound) : g.waitingRecords(verified, total);
  const recordsDone = verified === total && !preview;
  const stages: [StageState, StageState, StageState] = preview
    ? ["later", "later", "later"]
    : [recordsDone ? "done" : "now", active ? "done" : recordsDone ? "now" : "later", active ? "done" : "later"];

  return (
    <section aria-labelledby="g4" className="space-y-5">
      <StepHeading id="g4" title={g.title} intro={g.intro} />
      {preview ? (
        <Callout tone="info">{g.previewOnly}</Callout>
      ) : (
        <div className={cn("flex flex-wrap items-center gap-5 rounded-3xl border p-5 transition-colors", active ? "border-ok/30 bg-ok-bg" : "border-line bg-surface")}>
          {active ? (
            <span aria-hidden className="anim-bounce flex size-20 shrink-0 items-center justify-center rounded-full bg-ok text-canvas">
              <svg viewBox="0 0 24 24" className="size-10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" className="draw-check" /></svg>
            </span>
          ) : (
            <span aria-hidden className="radar flex size-20 shrink-0 items-center justify-center text-info">
              <span className="relative z-10 font-serif text-xl font-semibold text-ink">{verified}/{total}</span>
            </span>
          )}
          <div className="min-w-0 flex-1 basis-52" aria-live="polite">
            <p className="font-serif text-xl font-semibold">{summary}</p>
            <p className="mt-1 text-sm text-muted">{detail?.route.lastCheckedAt ? g.lastChecked(timeAgo(detail.route.lastCheckedAt)) : S.routes.neverChecked} · {g.noTimeout}</p>
          </div>
          <Button size="sm" variant={active ? "secondary" : "primary"} loading={check.isPending} icon={<RefreshCw aria-hidden className="size-4" />} onClick={() => check.mutate()}>{check.isPending ? g.checking : g.checkNow}</Button>
        </div>
      )}
      <Stages states={stages} />
      {check.error ? <ErrorMessage error={check.error} /> : null}
      {overdue ? (
        <Callout tone="warn" title={g.reminderTitle} urgent>
          <p>{g.reminderBody}</p>
          <p className="mt-1">{g.expiryHint}</p>
        </Callout>
      ) : null}
      {status === "pending_dns" && card.hostnameStatus === "moved" ? <Callout tone="warn">{g.cloudflareGaveUp}</Callout> : null}
      <RecordCheckList card={card} showStatus={!preview} />
      {!preview ? <p className="flex items-start gap-2 text-sm text-muted"><ExternalLink aria-hidden className="mt-0.5 size-4 shrink-0" />{g.publicDnsHint}</p> : null}
    </section>
  );
}

// ------------------------------------------------------------------ step 5: done

function StepDone({ detail, nav, onClose }: { detail: RouteDetail | undefined; nav?: LocationApi | undefined; onClose: () => void }) {
  const g = S.guide.s4;
  if (!detail) {
    return (
      <section aria-labelledby="g5" className="space-y-3">
        <h3 id="g5" className="text-2xl">{g.title}</h3>
        <Callout tone="info">{g.notReady}</Callout>
      </section>
    );
  }
  const entry = groupHostnames([detail.route, ...detail.siblings]).find((e) => e.cloud.id === detail.route.id || e.site?.id === detail.route.id);
  const lines = envLines(entry?.cloud.hostname ?? detail.route.hostname, entry?.site?.hostname ?? null);
  const active = detail.route.status === "active";
  return (
    <section aria-labelledby="g5" className="space-y-5">
      <h3 id="g5" className="sr-only">{g.title}</h3>
      {active ? (
        <Celebration title={g.celebrate} body={g.body} />
      ) : (
        <div className="flex items-start gap-4 rounded-3xl border border-info/30 bg-info-bg p-5">
          <span aria-hidden className="anim-float flex size-12 shrink-0 items-center justify-center rounded-2xl bg-surface text-info"><Hourglass className="size-6" /></span>
          <div>
            <p className="font-serif text-xl font-semibold">{g.waitingTitle}</p>
            <p className="mt-1 text-sm text-ink/90">{g.notReady}</p>
          </div>
        </div>
      )}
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
