import { CheckCircle2, Circle } from "lucide-react";
import type { ReactNode } from "react";
import { useHealth } from "../../api/queries";
import type { HealthResponse } from "../../api/types";
import type { LocationApi } from "../../lib/location";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { useZoneActions, useZoneList } from "../domains/hooks";

interface Item {
  key: string;
  done: boolean;
  title: string;
  body: string;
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
 * when there is one. Hidden once everything is in place.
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
      body: problem === null ? t.token.okBody : t.token.badBody(problem),
      fix: problem !== null ? <Button size="sm" onClick={() => nav.goSection("settings")}>{t.token.fix}</Button> : undefined,
    },
    {
      key: "domain",
      done: usable.length > 0,
      title: t.domain.title,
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
      body: echOn.length === 0 ? t.ech.okBody : t.ech.badBody(echOn.map((z) => z.name).join(", ")),
      fix: echOn.slice(0, 3).map((z) => (
        <Button key={z.id} size="sm" variant="primary" loading={echOff.isPending && echOff.variables?.id === z.id} onClick={() => echOff.mutate(z)}>
          {`${t.ech.fix}: ${z.name}`}
        </Button>
      )),
    },
  ];

  if (items.every((i) => i.done)) return null;

  return (
    <Card className="p-5 sm:p-6" aria-labelledby="setup-title">
      <h2 id="setup-title" className="text-2xl">{t.title}</h2>
      <p className="mt-1 text-sm text-muted">{t.intro}</p>
      <ol className="mt-4 space-y-3">
        {items.map((item) => (
          <li key={item.key} className="flex gap-3 rounded-2xl border border-line p-3.5">
            {item.done ? <CheckCircle2 aria-label="Done" className="mt-0.5 size-6 shrink-0 text-ok" /> : <Circle aria-label="To do" className="mt-0.5 size-6 shrink-0 text-muted" />}
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{item.title}</p>
              <p className="text-sm text-muted">{item.body}</p>
              {!item.done && item.fix ? <div className="mt-3 flex flex-wrap gap-2">{item.fix}</div> : null}
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}
