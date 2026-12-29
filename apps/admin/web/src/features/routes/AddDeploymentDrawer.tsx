import { parseDeploymentInput } from "@convex-relay/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRight, Globe, Lock } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiError, hasCode, isRateLimited } from "../../api/client";
import { ERR } from "../../api/codes";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes, useRouteDetail, useRoutes } from "../../api/queries";
import type { CheckView, DeploymentCreateResponse } from "../../api/types";
import { buildAgentMessage } from "../../lib/agentMessage";
import { deploymentName, envLines, previewHostnames, type NameProblem } from "../../lib/hostnames";
import { useDebounced } from "../../lib/hooks";
import type { LocationApi } from "../../lib/location";
import { readPref, removePref, writePref } from "../../lib/storage";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { CopyBlock } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Jargon } from "../../ui/Popover";
import { Callout, Field, Input, Pill } from "../../ui/primitives";
import { Celebration, RequestPath, Stepper, softBreaks } from "../../ui/visuals";
import { HostZoneChecklist } from "../external/HostZoneChecklist";
import { DnsRecordsPanel } from "./DnsRecordsPanel";
import { useDomainChoices } from "./useDomainChoices";
import { HealthChecklist } from "./HealthChecklist";

interface Draft {
  step: number;
  domainId: string;
  name: string;
  target: string;
  label: string;
  includeSite: boolean;
  saveAnyway: boolean;
}

const EMPTY: Draft = { step: 0, domainId: "", name: "", target: "", label: "", includeSite: true, saveAnyway: false };
const DRAFT_KEY = "draft.add";

/** A drawn browser address bar showing the address being built; the typed name is highlighted. Decorative. */
function AddressBar({ host, name, muted }: { host: string | null; name: string; muted?: string }) {
  const rest = host && host.startsWith(`${name}.`) ? host.slice(name.length) : null;
  return (
    <div aria-hidden className="mock-window">
      <div className="mock-bar">
        <i className="max-sm:hidden" />
        <i className="max-sm:hidden" />
        <i className="max-sm:hidden" />
        <div className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg sm:ml-2 bg-surface px-2.5 font-mono text-sm">
          <Lock className={cn("size-3.5 shrink-0", host ? "text-ok" : "text-muted")} />
          {host ? (
            <span className="min-w-0 break-words">
              <span className="text-muted">https://<wbr /></span>
              {rest !== null ? (
                <>
                  <span className="rounded bg-accent-soft px-0.5 font-bold text-accent">{name}</span>
                  <span>{softBreaks(rest)}</span>
                </>
              ) : (
                <span>{softBreaks(host)}</span>
              )}
            </span>
          ) : (
            <span className="text-muted">
              https://<span className="anim-caret ml-px inline-block h-4 w-0.5 translate-y-0.5 bg-ink" />{muted}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * F2: Domain -> Name -> Target -> Review & Create, then a live progress checklist.
 * Drafts (no secrets) are saved in localStorage so an expired session or an accidental close loses nothing.
 */
export function AddDeploymentDrawer({ nav, presetDomainId }: { nav: LocationApi; presetDomainId?: string | undefined }) {
  const choices = useDomainChoices();
  const routes = useRoutes();
  const invalidate = useInvalidateRoutes();

  const saved = useMemo(() => readPref<Draft | null>(DRAFT_KEY, null), []);
  const [restored, setRestored] = useState(saved !== null && (saved.name !== "" || saved.target !== ""));
  const [draft, setDraft] = useState<Draft>(() => (saved ? { ...EMPTY, ...saved } : EMPTY));
  const [created, setCreated] = useState<DeploymentCreateResponse | null>(null);
  const [serverError, setServerError] = useState<ApiError | null>(null);
  const [touchedName, setTouchedName] = useState(false);
  const patch = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));

  // Persist the draft (never the result of a finished creation).
  useEffect(() => {
    if (created) return;
    writePref(DRAFT_KEY, draft);
  }, [draft, created]);

  // Default / preset domain.
  useEffect(() => {
    if (draft.domainId && choices.items.some((c) => c.id === draft.domainId)) return;
    const preset = presetDomainId ? choices.items.find((c) => c.id === presetDomainId) : undefined;
    const first = preset ?? (choices.items.length === 1 ? choices.items[0] : undefined);
    if (first) patch({ domainId: first.id });
  }, [choices.items, presetDomainId, draft.domainId]);

  const domain = choices.items.find((c) => c.id === draft.domainId) ?? null;
  const preview = previewHostnames(draft.name, domain?.proxyBase ?? null, draft.includeSite);
  const existing = preview.ok ? routes.data?.routes.find((r) => r.hostname === preview.cloud || (preview.site !== null && r.hostname === preview.site)) : undefined;

  const deployment = parseDeploymentInput(draft.target);
  const debouncedTarget = useDebounced(draft.target.trim());
  const probe = useQuery({
    queryKey: ["probe", parseDeploymentInput(debouncedTarget)],
    queryFn: ({ signal }) => api.probe(debouncedTarget, signal),
    enabled: deployment !== null && parseDeploymentInput(debouncedTarget) !== null && draft.step >= 2,
    staleTime: 30_000,
    retry: false,
  });
  const probing = deployment !== null && (debouncedTarget !== draft.target.trim() || probe.isFetching);
  const probeOk = probe.data ? probe.data.cloud.ok && (!draft.includeSite || probe.data.site.ok) : false;
  const probeFailed = deployment !== null && !probing && (probe.isError || (probe.data !== undefined && !probeOk));

  const create = useMutation({
    mutationFn: () =>
      api.deployments.create({
        domainId: draft.domainId,
        name: draft.name.trim().toLowerCase(),
        target: draft.target.trim(),
        includeSite: draft.includeSite,
        ...(draft.label.trim() ? { projectLabel: draft.label.trim() } : {}),
        ...(draft.saveAnyway ? { saveAnyway: true } : {}),
      }),
    onSuccess: async (result) => {
      removePref(DRAFT_KEY);
      setCreated(result);
      await invalidate();
    },
    onError: (e) => {
      const err = e instanceof ApiError ? e : null;
      setServerError(err);
      // Name problems send the owner back to the name; target problems to the target.
      if (hasCode(err, ERR.hostnameTaken) || hasCode(err, ERR.dnsRecordExists) || hasCode(err, ERR.invalidName) || hasCode(err, ERR.hostnameTooLong)) patch({ step: 1 });
      if (hasCode(err, ERR.targetUnreachable)) patch({ step: 2, saveAnyway: false });
      if (hasCode(err, ERR.invalidTarget)) patch({ step: 2 });
    },
  });

  const problemText = (p: NameProblem) => S.routes.add.errors[p];
  const nameError = touchedName || draft.name !== "" ? (!preview.ok && preview.problem !== "empty" ? problemText(preview.problem) : undefined) : undefined;
  const emptyNameError = touchedName && draft.name === "" ? problemText("empty") : undefined;

  // What blocks "Next" on each step, shown as text next to the button.
  const blocker: string | null = (() => {
    if (draft.step === 0) return domain ? null : S.routes.add.domainHelp;
    if (draft.step === 1) {
      if (!preview.ok) return problemText(preview.problem);
      if (existing) return S.routes.add.hostnameTaken;
      return null;
    }
    if (draft.step === 2) {
      if (!deployment) return S.routes.add.targetInvalid;
      if (probing) return S.routes.add.probing;
      if (probeFailed && !draft.saveAnyway) return S.routes.add.saveAnywayBody;
      return null;
    }
    return null;
  })();

  function closeDrawer() {
    nav.close();
  }
  function startOver() {
    removePref(DRAFT_KEY);
    setDraft({ ...EMPTY, domainId: draft.domainId });
    setRestored(false);
    setServerError(null);
  }

  // ---------------------------------------------------------------- progress
  if (created) {
    return (
      <Dialog open onClose={closeDrawer} variant="drawer" size="wide" title={S.routes.add.progressTitle} description={S.routes.add.progressIntro}
        footer={
          <>
            <Button onClick={closeDrawer}>{S.routes.add.closeAnd}</Button>
            <Button variant="primary" onClick={() => nav.open({ type: "route", id: created.routes[0]!.id })}>{S.routes.add.viewRoute}</Button>
          </>
        }
      >
        <Progress created={created} nav={nav} />
      </Dialog>
    );
  }

  // ---------------------------------------------------------------- steps
  const step = draft.step;
  const total = S.routes.add.steps.length;
  const typedName = draft.name.trim().toLowerCase();
  const reviewItems: [string, string][] = [
    [S.routes.add.reviewRows.domain, domain?.name ?? ""],
    [S.routes.add.reviewRows.main, preview.ok ? preview.cloud : ""],
    ...(preview.ok && preview.site ? ([[S.routes.add.reviewRows.site, preview.site]] as [string, string][]) : []),
    [S.routes.add.reviewRows.target, deployment ? `${deployment}.convex.cloud${draft.includeSite ? " + .convex.site" : ""}` : ""],
    ...(draft.label.trim() ? ([[S.routes.add.reviewRows.label, draft.label.trim()]] as [string, string][]) : []),
  ];

  return (
    <Dialog
      open
      onClose={closeDrawer}
      variant="drawer"
      size="wide"
      title={S.routes.add.title}
      description={S.routes.add.stepOf(step + 1, total, S.routes.add.steps[step] ?? "")}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <p id="add-blocker" className="min-w-0 flex-1 basis-48 text-sm text-muted" aria-live="polite">
            {blocker ?? ""}
          </p>
          <div className="flex gap-3">
            {step > 0 ? <Button onClick={() => patch({ step: step - 1 })}>{S.routes.add.back}</Button> : null}
            {step < total - 1 ? (
              <Button variant="primary" disabled={blocker !== null} aria-describedby="add-blocker" onClick={() => patch({ step: step + 1 })} icon={<ArrowRight aria-hidden className="size-4" />} className="flex-row-reverse">
                {S.routes.add.next}
              </Button>
            ) : (
              <Button variant="primary" loading={create.isPending} disabled={!domain || !preview.ok || !deployment || (probeFailed && !draft.saveAnyway)} onClick={() => { setServerError(null); create.mutate(); }}>
                {create.isPending ? S.routes.add.creating : S.routes.add.create}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <Stepper steps={S.routes.add.steps} current={step} label={S.routes.add.stepOf(step + 1, total, S.routes.add.steps[step] ?? "")} className="mb-7" />

      {restored ? (
        <Callout tone="info" className="mb-5" actions={<Button size="sm" onClick={startOver}>{S.routes.add.discardDraft}</Button>}>
          {S.routes.add.draftRestored}
        </Callout>
      ) : null}

      {serverError ? <ServerError error={serverError} onOpenExisting={(host) => {
        const hit = routes.data?.routes.find((r) => r.hostname === host);
        if (hit) nav.open({ type: "route", id: hit.id });
      }} onOpenDomains={() => nav.goSection("domains")} previewHost={preview.ok ? preview.cloud : null} /> : null}

      <div key={step} className="anim-rise">
        {step === 0 ? (
          <section className="space-y-4" aria-labelledby="add-step-domain">
            <h3 id="add-step-domain" className="text-2xl">{S.routes.add.domainTitle}</h3>
            <p className="text-sm text-muted">{S.routes.add.domainHelp}</p>
            {choices.items.length === 0 && !choices.isLoading ? (
              <Callout tone="warn" title={S.routes.add.noDomains} actions={<Button size="sm" onClick={() => nav.goSection("domains")}>{S.routes.add.goDomains}</Button>} />
            ) : (
              <fieldset className="grid gap-2.5">
                <legend className="sr-only">{S.routes.add.domainLabel}</legend>
                {choices.items.map((c, i) => {
                  const on = draft.domainId === c.id;
                  return (
                    <label key={c.id} className={cn("flex min-h-16 cursor-pointer items-center gap-3.5 rounded-2xl border p-3.5 transition-[border-color,background-color,box-shadow]", on ? "border-primary bg-primary-soft shadow-[0_0_0_3px_var(--primary-soft)]" : "border-line bg-surface hover:border-line-strong")}>
                      <input type="radio" name="domain" className="size-5 accent-(--primary)" data-autofocus={i === 0 ? true : undefined} checked={on} onChange={() => patch({ domainId: c.id })} />
                      <span aria-hidden className={cn("flex size-10 shrink-0 items-center justify-center rounded-xl", on ? "bg-primary text-on-primary" : "bg-surface-2 text-primary")}><Globe className="size-5" /></span>
                      <span className="min-w-0 flex-1">
                        <span className="block font-semibold break-all">{c.name}</span>
                        <span className="block text-sm text-muted">{S.routes.add.domainMode[c.mode]} · <span className="font-mono">{c.proxyBase}</span></span>
                      </span>
                      {c.ech === "on" ? <Pill tone="warn">{S.routes.add.echOnShort}</Pill> : c.ech === "off" ? <Pill tone="ok">{S.routes.add.echOkShort}</Pill> : null}
                    </label>
                  );
                })}
              </fieldset>
            )}
            {domain?.ech === "on" ? <Callout tone="warn">{S.routes.add.domainEchWarn(domain.name)}</Callout> : null}
            {domain?.mode === "external" ? <HostZoneChecklist key={domain.id} source={{ domainId: domain.id }} autoRun heading={S.domains.setup.forDomain(domain.name)} /> : null}
          </section>
        ) : null}

        {step === 1 ? (
          <section className="space-y-5" aria-labelledby="add-step-name">
            <h3 id="add-step-name" className="text-2xl">{S.routes.add.nameTitle}</h3>
            <Field label={S.routes.add.nameLabel} hint={S.routes.add.nameHelp} error={existing ? S.routes.add.hostnameTaken : (nameError ?? emptyNameError)} labelExtra={<Jargon term="hostname" />}>
              {(p) => (
                <Input {...p} data-autofocus placeholder={S.routes.add.namePlaceholder} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono text-lg" value={draft.name} onBlur={() => setTouchedName(true)} onChange={(e) => patch({ name: e.target.value })} />
              )}
            </Field>
            {existing ? (
              <Button size="sm" onClick={() => nav.open({ type: "route", id: existing.id })}>{S.routes.add.openExisting}</Button>
            ) : null}
            <div className="space-y-2.5">
              <p className="text-xs font-bold tracking-[0.12em] text-muted uppercase">{S.routes.add.previewTitle}</p>
              <AddressBar host={preview.ok ? preview.cloud : null} name={typedName} muted={domain ? `….${domain.proxyBase}` : ""} />
              {draft.includeSite ? <AddressBar host={preview.ok ? preview.site : null} name={`${typedName}-site`} muted={domain ? `…-site.${domain.proxyBase}` : ""} /> : null}
              <dl className="grid gap-x-4 gap-y-1 rounded-2xl bg-surface-2/60 px-4 py-3 text-sm sm:grid-cols-[auto_1fr]" aria-live="polite">
                <dt className="text-muted">{S.routes.add.previewMain}</dt>
                <dd className="font-mono break-all">{preview.ok ? preview.cloud : <span className="text-muted">{S.routes.add.previewNone}</span>}</dd>
                {draft.includeSite ? (
                  <>
                    <dt className="text-muted">{S.routes.add.previewSite}</dt>
                    <dd className="font-mono break-all">{preview.ok && preview.site ? preview.site : <span className="text-muted">{S.routes.add.previewNone}</span>}</dd>
                  </>
                ) : null}
              </dl>
            </div>
            <Field label={S.routes.add.labelLabel} hint={S.routes.add.labelHint} optional={S.common.optional}>
              {(p) => <Input {...p} maxLength={80} value={draft.label} onChange={(e) => patch({ label: e.target.value })} />}
            </Field>
          </section>
        ) : null}

        {step === 2 ? (
          <section className="space-y-5" aria-labelledby="add-step-target">
            <h3 id="add-step-target" className="text-2xl">{S.routes.add.targetTitle}</h3>
            <Field
              label={S.routes.add.targetLabel}
              hint={S.routes.add.targetHelp}
              labelExtra={<Jargon term="convex" />}
              error={draft.target.trim() !== "" && !deployment ? S.routes.add.targetInvalid : undefined}
            >
              {(p) => <Input {...p} data-autofocus placeholder={S.routes.add.targetPlaceholder} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono" value={draft.target} onChange={(e) => patch({ target: e.target.value, saveAnyway: false })} />}
            </Field>

            {deployment ? (
              <div className={cn("rounded-2xl border p-4 transition-colors", probing ? "border-info/30 bg-info-bg/40" : probeOk && probe.data ? "border-ok/30 bg-ok-bg/50" : probeFailed ? "border-warn/40 bg-warn-bg/40" : "border-line bg-surface")}>
                <RequestPath
                  compact
                  state={probing ? "waiting" : probeOk && probe.data ? "flowing" : probeFailed ? "blocked" : "idle"}
                  blockedAt={1}
                  details={[undefined, preview.ok ? preview.cloud : undefined, `${deployment}.convex.cloud`]}
                  label={S.routes.add.probeWaitingLabel}
                />
              </div>
            ) : null}

            <div aria-live="polite">
              {deployment && probing ? (
                <p className="flex items-center gap-2 text-sm text-muted"><span aria-hidden className="dot dot-live text-info" />{S.routes.add.probing}</p>
              ) : null}
              {deployment && !probing && probe.data && probeOk ? (
                <Callout tone="ok" title={S.routes.add.probeOk}>{S.routes.add.probeOkBody(deployment)}</Callout>
              ) : null}
              {probeFailed ? (
                <Callout tone="warn" title={S.routes.add.probeFail}>
                  <p>{probe.isError ? (probe.error instanceof ApiError ? `${probe.error.message} ${probe.error.hint}` : S.common.networkDown) : S.routes.add.probeFailBody}</p>
                  <label className="mt-3 flex min-h-11 cursor-pointer items-start gap-3 font-semibold">
                    <input type="checkbox" className="mt-0.5 size-5 accent-(--primary)" checked={draft.saveAnyway} onChange={(e) => patch({ saveAnyway: e.target.checked })} />
                    <span>{S.routes.add.saveAnyway}<span className="block font-normal text-ink/80">{S.routes.add.saveAnywayBody}</span></span>
                  </label>
                </Callout>
              ) : null}
            </div>

            <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-2xl border border-line bg-surface p-3.5">
              <input type="checkbox" className="mt-1 size-5 accent-(--primary)" checked={draft.includeSite} onChange={(e) => patch({ includeSite: e.target.checked })} />
              <span>
                <span className="font-semibold">{S.routes.add.includeSite}</span> <Jargon term="convexSite" />
                <span className="block text-sm text-muted">{S.routes.add.includeSiteHint}</span>
              </span>
            </label>
          </section>
        ) : null}

        {step === 3 ? (
          <section className="space-y-5" aria-labelledby="add-step-review">
            <h3 id="add-step-review" className="text-2xl">{S.routes.add.reviewTitle}</h3>
            <div className="rounded-3xl border border-line bg-surface p-4 sm:p-5">
              <p className="mb-4 text-xs font-bold tracking-[0.12em] text-muted uppercase">{S.routes.add.reviewPathTitle}</p>
              <RequestPath details={[undefined, preview.ok ? preview.cloud : undefined, deployment ?? undefined]} state={draft.saveAnyway && probeFailed ? "blocked" : "flowing"} blockedAt={1} />
            </div>
            <dl className="divide-y divide-line rounded-2xl border border-line bg-surface">
              {reviewItems.map(([k, v]) => (
                <div key={k} className="flex flex-col gap-0.5 px-4 py-3 sm:flex-row sm:gap-4">
                  <dt className="text-sm text-muted sm:w-40 sm:shrink-0">{k}</dt>
                  <dd className="font-mono text-sm break-words">{softBreaks(v)}</dd>
                </div>
              ))}
            </dl>
            {draft.saveAnyway && probeFailed ? <Callout tone="warn">{S.routes.add.saveAnywayBody}</Callout> : null}
            {domain?.ech === "on" ? <Callout tone="warn">{S.routes.add.domainEchWarn(domain.name)}</Callout> : null}
            <p className="text-sm text-muted">{S.common.liveWithin60}</p>
            <p className="text-sm text-muted">{S.clientIp.addNote}</p>
          </section>
        ) : null}
      </div>
    </Dialog>
  );
}

function ServerError({ error, previewHost, onOpenExisting, onOpenDomains }: { error: ApiError; previewHost: string | null; onOpenExisting: (host: string) => void; onOpenDomains: () => void }) {
  return (
    <div className="anim-wiggle mb-5 space-y-2">
      <Callout tone="bad" urgent title={S.routes.add.createFailed}>
        <p className="font-semibold">{error.message}</p>
        <p>{isRateLimited(error) ? S.common.rateLimited(error.retryAfter) : error.hint}</p>
        {error.code === ERR.hostnameTaken && previewHost ? (
          <Button size="sm" className="mt-2" onClick={() => onOpenExisting(previewHost)}>{S.routes.add.openExisting}</Button>
        ) : null}
        {error.code === ERR.hostZoneNotReady || error.code === ERR.customHostnamesNotEnabled ? (
          <Button size="sm" className="mt-2" onClick={onOpenDomains}>{S.routes.add.openChecklist}</Button>
        ) : null}
      </Callout>
    </div>
  );
}

/** Live checklist after Create. Polls like the rest of the app (15 s, then 5 min) and survives closing the drawer. */
function Progress({ created, nav }: { created: DeploymentCreateResponse; nav: LocationApi }) {
  const first = created.routes[0]!;
  const detail = useRouteDetail(first.id);
  const route = detail.data?.route ?? first;
  const external = first.cfResourceType === "custom_hostname";
  const checks: CheckView[] =
    detail.data?.checks ??
    (external
      ? [
          { key: "registered", state: "ok", at: null, detail: null },
          { key: "custom_hostname", state: "ok", at: null, detail: null },
          { key: "hostname_dns", state: "pending", at: null, detail: null },
          { key: "certificate", state: "pending", at: null, detail: null },
          { key: "relay", state: "pending", at: null, detail: null },
          { key: "ech", state: "unknown", at: null, detail: null },
        ]
      : [
          { key: "registered", state: "ok", at: null, detail: null },
          { key: "custom_domain", state: "pending", at: null, detail: null },
          { key: "relay", state: "pending", at: null, detail: null },
          { key: "ech", state: "unknown", at: null, detail: null },
        ]);
  const done = route.status === "active";
  const site = created.routes.find((r) => r.kind === "site");
  const lines = envLines(first.hostname, site?.hostname ?? null);
  const okCount = checks.filter((c) => c.state === "ok").length;

  return (
    <div className="space-y-6" aria-live="polite">
      {done ? (
        <Celebration title={S.routes.add.done} body={S.routes.add.doneBody} />
      ) : (
        <div className="rounded-3xl border border-info/30 bg-info-bg/60 p-5">
          <RequestPath state="waiting" details={[undefined, first.hostname, undefined]} />
          <p className="mt-4 font-semibold">{S.routes.add.stillWaiting}</p>
          <p className="text-sm text-ink/85">{S.routes.pendingNote}</p>
          <div aria-hidden className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface">
            <div className={cn("h-full rounded-full bg-info transition-[width] duration-700", ["w-1/12", "w-1/4", "w-1/2", "w-3/4", "w-11/12", "w-full"][Math.min(5, okCount + 1)])} />
          </div>
        </div>
      )}
      {detail.data?.dnsRecords && !done ? <DnsRecordsPanel card={detail.data.dnsRecords} status={route.status} reminderDue={detail.data.check?.reminderDue === true} onGuide={() => nav.open({ type: "guide", routeId: first.id })} /> : null}
      <HealthChecklist checks={checks} label={S.routes.detail.healthTitle} />
      <p className="text-sm text-muted">{created.note}</p>
      {created.warnings.map((w) => <Callout key={w.code} tone="warn">{w.message}</Callout>)}
      {detail.isError ? <ErrorMessage error={detail.error} onRetry={() => void detail.refetch()} /> : null}
      <CopyBlock label={S.routes.detail.envFor("Vite")} value={lines.vite} hint={S.routes.detail.envHint} />
      <CopyBlock
        label={S.routes.detail.agentLabel}
        hint={S.routes.detail.agentHint}
        copyAriaLabel={S.routes.detail.agentCopyAria}
        value={buildAgentMessage({ origin: window.location.origin, deployment: deploymentName(first.target), cloudHost: first.hostname, siteHost: site?.hostname ?? null })}
      />
      {!done ? <p className="text-sm text-muted">{S.routes.status[route.status].explain}</p> : null}
    </div>
  );
}
