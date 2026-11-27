import { BookOpen, CircleAlert, CircleCheck, CircleHelp, CircleX, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useHostZoneSetup } from "../../api/queries";
import type { HostZoneSetupResponse, SetupCheckDto, SetupCheckState } from "../../api/types";
import { readmeUrl } from "../../lib/links";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { CopyButton } from "../../ui/Copy";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Pill, Skeleton } from "../../ui/primitives";
import { MoreDetails } from "../../ui/visuals";

const TONE = { pass: "ok", fail: "bad", warn: "warn", unknown: "neutral" } as const;
const ICON: Record<SetupCheckState, typeof CircleCheck> = { pass: CircleCheck, fail: CircleX, warn: CircleAlert, unknown: CircleHelp };

/** One prerequisite: the state in words next to an icon (colour is never the only signal), the detail and the plain-language fix. */
function CheckRow({ check }: { check: SetupCheckDto }) {
  const s = S.domains.setup;
  const Icon = ICON[check.state];
  const link = check.readme ? readmeUrl(check.readme) : null;
  return (
    <li className={cn("rounded-2xl border px-3.5 py-3", check.state === "fail" ? "border-bad/40 bg-bad-bg/40" : check.state === "warn" ? "border-warn/40 bg-warn-bg/40" : "border-line bg-surface")} data-state={check.state}>
      <div className="flex flex-wrap items-center gap-2">
        <Icon aria-hidden className={cn("size-5 shrink-0", check.state === "pass" ? "text-ok" : check.state === "fail" ? "text-bad" : check.state === "warn" ? "text-warn" : "text-muted")} />
        <span className="min-w-0 flex-1 basis-48 font-semibold">{check.label}</span>
        <Pill tone={TONE[check.state]}>{s.state[check.state]}</Pill>
        {!check.required ? <Pill tone="neutral">{s.optional}</Pill> : null}
      </div>
      {check.detail ? <p className="mt-1.5 text-sm text-muted">{check.detail}</p> : null}
      {check.fix && check.state !== "pass" ? (
        <p className="mt-1.5 text-sm">
          <span className="font-semibold">{s.fix}: </span>
          {check.fix}
          {check.readme ? (
            <>
              {" "}
              {link ? (
                <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-1 font-semibold text-primary underline-offset-4 hover:underline">
                  <BookOpen aria-hidden className="size-4" />
                  {s.readme}
                </a>
              ) : (
                <span className="text-muted">({s.readme}: <code className="font-mono">{check.readme}</code>)</span>
              )}
            </>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}

/** The exact manual steps with the values to type, each value copyable. */
export function SetupSteps({ steps }: { steps: HostZoneSetupResponse["steps"] }) {
  const s = S.domains.setup;
  return (
    <MoreDetails summary={s.stepsToggle}>
      <p className="mb-3 text-sm text-muted">{s.stepsHelp}</p>
      <ol className="space-y-3">
        {steps.map((step, i) => (
          <li key={step.id} className="rounded-2xl border border-line bg-surface p-3.5">
            <p className="font-semibold">
              <span aria-hidden className="mr-2 inline-flex size-6 items-center justify-center rounded-full bg-surface-2 text-xs font-bold">{i + 1}</span>
              {step.title}
            </p>
            <p className="mt-1 text-sm text-muted">{step.detail}</p>
            {step.values.length > 0 ? (
              <ul className="mt-2 space-y-1.5" aria-label={step.title}>
                {step.values.map((v) => (
                  <li key={v.label} className="flex flex-wrap items-center gap-2">
                    <span className="w-32 shrink-0 text-xs text-muted">{v.label}</span>
                    <code className="min-w-0 flex-1 font-mono text-sm break-all">{v.value}</code>
                    <CopyButton text={v.value} label={`${s.copy} ${v.label}`} />
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ol>
    </MoreDetails>
  );
}

type Source = { domainId: string } | { hostZoneId: string; proxyBase: string };

/**
 * The host zone setup checklist (PRD F4): each prerequisite passes or fails with its fix. It reads five things from
 * Cloudflare, so it runs when it is shown with `autoRun`, or when the owner presses the button. It never changes anything.
 */
export function HostZoneChecklist({ source, autoRun = false, heading }: { source: Source | null; autoRun?: boolean; heading?: string }) {
  const s = S.domains.setup;
  const [asked, setAsked] = useState(autoRun);
  const q = useHostZoneSetup(asked ? source : null);
  const data = q.data;

  return (
    <section aria-label={heading ?? s.title} className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {heading ? <h4 className="min-w-0 flex-1 basis-48 text-lg">{heading}</h4> : <span className="flex-1" />}
        {data ? <Pill tone={data.ready ? "ok" : "warn"}>{data.ready ? s.ready : s.notReady}</Pill> : null}
        <Button
          size="sm"
          icon={<RefreshCw aria-hidden className={cn("size-4", q.isFetching && "anim-spin")} />}
          loading={q.isFetching}
          disabled={source === null}
          onClick={() => (asked ? void q.refetch() : setAsked(true))}
        >
          {q.isFetching ? s.checking : data ? s.checkAgain : s.check}
        </Button>
      </div>

      {!asked ? <p className="text-sm text-muted">{s.notChecked}</p> : null}
      {asked && q.isLoading ? <div className="space-y-2" aria-busy="true"><Skeleton className="h-14" /><Skeleton className="h-14" /><Skeleton className="h-14" /></div> : null}
      {q.isError ? <ErrorMessage error={q.error} title={s.loadFailed} onRetry={() => void q.refetch()} /> : null}
      {data ? (
        <>
          {data.ready ? <Callout tone="ok" title={s.readyBody} /> : null}
          <ul className="space-y-2" aria-live="polite">
            {data.checks.map((c) => <CheckRow key={c.id} check={c} />)}
          </ul>
          <SetupSteps steps={data.steps} />
        </>
      ) : null}
    </section>
  );
}
