import { Check, Globe, KeyRound, ShieldOff } from "lucide-react";
import type { ReactNode } from "react";
import { useHealth } from "../../api/queries";
import type { HealthResponse } from "../../api/types";
import type { LocationApi } from "../../lib/location";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { Card } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { ProgressRing } from "../../ui/visuals";
import { useZoneActions, useZoneList } from "../domains/hooks";

interface Item {
  key: string;
  done: boolean;
  title: string;
  body: string;
  icon: ReactNode;
  fix?: ReactNode;
}

/** Tokens/permissions state from /api/health, summarised for a first-time owner. */
export function tokenProblem(health: HealthResponse | undefined): string | null {
  if (!health) return null;
  if (!health.checks.token.ok) return health.checks.token.error?.message ?? "the API token";
  if (!health.checks.permissions.ok) return health.checks.permissions.missing.join(", ") || "a token permission";
  return null;
}

/**
 * First-run checklist (PRD UX): driven by /api/health and /api/zones, each item with a one-click fix
 * when there is one. A ring shows how far along the owner is. Hidden once everything is in place.
 */
export function SetupChecklist({ nav }: { nav: LocationApi }) {
  const health = useHealth();
  const { zones, usable, echOn, isLoading } = useZoneList();
  const { patch, echOff } = useZoneActions();
  const toast = useToast();
  const t = S.routes.setup;

  if (isLoading || health.isLoading) return null;
  const problem = tokenProblem(health.data);
  const candidates = zones.filter((z) => !z.enabled && !z.missing);
  const firstCandidate = candidates[0];

  const items: Item[] = [
    {
      key: "token",
      done: health.isSuccess && problem === null,
      title: t.token.title,
      icon: <KeyRound aria-hidden className="size-5" />,
      body: problem === null ? t.token.okBody : t.token.badBody(problem),
      fix: problem !== null ? <Button size="sm" onClick={() => nav.goSection("settings")}>{t.token.fix}</Button> : undefined,
    },
    {
      key: "domain",
      done: usable.length > 0,
      title: t.domain.title,
      icon: <Globe aria-hidden className="size-5" />,
      body: usable.length > 0 ? t.domain.okBody : t.domain.badBody,
      fix: firstCandidate ? (
        <>
          <Button
            size="sm"
            variant="primary"
            loading={patch.isPending}
            onClick={() =>
              patch.mutate({ zone: firstCandidate, enabled: true }, { onSuccess: () => toast({ title: t.domain.fixedToast(firstCandidate.name) }) })
            }
          >
            {`${t.domain.fix}: ${firstCandidate.name}`}
          </Button>
          {candidates.length > 1 ? <Button size="sm" variant="ghost" onClick={() => nav.goSection("domains")}>{S.layout.nav.domains}</Button> : null}
        </>
      ) : undefined,
    },
    {
      key: "ech",
      done: usable.length > 0 && echOn.length === 0,
      title: t.ech.title,
      icon: <ShieldOff aria-hidden className="size-5" />,
      body: usable.length === 0 ? t.needDomainFirst : echOn.length === 0 ? t.ech.okBody : t.ech.badBody(echOn.map((z) => z.name).join(", ")),
      fix: echOn.slice(0, 3).map((z) => (
        <Button key={z.id} size="sm" loading={echOff.isPending && echOff.variables?.id === z.id} onClick={() => echOff.mutate(z)}>
          {`${t.ech.fix}: ${z.name}`}
        </Button>
      )),
    },
  ];

  if (items.every((i) => i.done)) return null;
  const doneCount = items.filter((i) => i.done).length;
  const nextKey = items.find((i) => !i.done)?.key;

  return (
    <Card className="p-5 sm:p-6" aria-labelledby="setup-title">
      <div className="flex items-center gap-4">
        <ProgressRing value={doneCount} total={items.length} size={60} label={t.progress(doneCount, items.length)} />
        <div className="min-w-0">
          <h2 id="setup-title" className="text-2xl">{t.title}</h2>
          <p className="text-sm text-muted">{t.intro} <span className="font-semibold text-ink">{t.progress(doneCount, items.length)}</span></p>
        </div>
      </div>
      <ol className="mt-5 grid gap-3 lg:grid-cols-3">
        {items.map((item, i) => (
          <li
            key={item.key}
            className={cn(
              "relative flex flex-col rounded-2xl border p-4 transition-colors",
              item.done ? "border-ok/25 bg-ok-bg/50" : item.key === nextKey ? "border-primary bg-primary-soft/40 shadow-[0_0_0_3px_var(--primary-soft)]" : "border-line bg-canvas/50",
            )}
          >
            <div className="flex items-center gap-3">
              <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-full", item.done ? "bg-ok text-canvas" : "bg-surface text-primary ring-1 ring-line")}>
                {item.done ? <Check aria-hidden className="anim-bounce size-5" strokeWidth={3} /> : item.icon}
              </span>
              <span className="sr-only">{item.done ? t.doneLabel : t.todoLabel}: </span>
              <p className="min-w-0 font-semibold"><span aria-hidden className="mr-1 text-muted">{i + 1}.</span>{item.title}</p>
            </div>
            <p className="mt-2 text-sm text-muted">{item.body}</p>
            {!item.done && item.fix ? <div className="mt-3 flex flex-wrap gap-2">{item.fix}</div> : null}
          </li>
        ))}
      </ol>
    </Card>
  );
}
