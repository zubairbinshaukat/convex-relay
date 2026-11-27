import { RefreshCw } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/endpoints";
import { qk } from "../../api/queries";
import type { ApiWarning, ExternalDomain, ExternalRouteState } from "../../api/types";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Pill } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

const TONE = { present: "ok", missing: "bad", manual: "info", unknown: "neutral" } as const satisfies Record<ExternalRouteState, string>;

/** The fallback instructions that go with a refused route pattern (README step 4), shown with Cloudflare's own message. */
export function RouteRefused({ warning, zone }: { warning: ApiWarning; zone: string | null }) {
  const r = S.domains.external.route;
  return (
    <Callout tone="warn" title={r.refusedTitle}>
      <p>{warning.message.split(" The domain has no managed route.")[0]}</p>
      <p className="mt-2 font-semibold">{r.fallbackTitle}</p>
      <p>{r.fallbackBody(zone ?? "your host zone")}</p>
    </Callout>
  );
}

/**
 * PRD 3.3.1: the Worker route the admin manages for an external domain. Shows present / missing (/ covered by your own
 * route / unknown) in words, and a Recreate route button when it is missing.
 */
export function RouteStatus({ domain }: { domain: ExternalDomain }) {
  const r = S.domains.external.route;
  const qc = useQueryClient();
  const toast = useToast();
  const route = domain.route;
  const recreate = useMutation({
    mutationFn: () => api.externalDomains.recreateRoute(domain.id),
    onSuccess: async (result) => {
      await Promise.all([qc.invalidateQueries({ queryKey: qk.externalDomains }), qc.invalidateQueries({ queryKey: ["audit"] }), qc.invalidateQueries({ queryKey: ["host-zone-setup"] })]);
      if (result.warnings.length > 0) toast({ tone: "warn", title: r.stillRefused, description: result.warnings[0]!.message.split(" The domain has no managed route.")[0] ?? "" });
      else toast({ title: result.changed ? r.recreated(route.pattern) : r.alreadyThere });
    },
  });
  return (
    <div className="space-y-2 rounded-2xl border border-line bg-surface-2/50 p-3.5" data-route-state={route.state}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{r.label}</span>
        <Pill tone={TONE[route.state]}>{r[route.state]}</Pill>
        <code className="min-w-0 flex-1 basis-40 font-mono text-xs break-all text-muted">{route.pattern}</code>
        {route.state === "missing" ? (
          <Button size="sm" variant="primary" loading={recreate.isPending} icon={<RefreshCw aria-hidden className="size-4" />} aria-label={r.recreateAria(domain.name)} onClick={() => recreate.mutate()}>
            {r.recreate}
          </Button>
        ) : null}
      </div>
      <p className="text-sm text-muted">{route.detail ?? r.explain[route.state]}</p>
      {route.state === "missing" ? <p className="text-sm text-muted">{r.explain.missing}</p> : null}
      {recreate.error ? <ErrorMessage error={recreate.error} /> : null}
    </div>
  );
}
