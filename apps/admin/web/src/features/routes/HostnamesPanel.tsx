import { useMutation } from "@tanstack/react-query";
import { Plus, Star, Trash2 } from "lucide-react";
import { useState } from "react";
import { ApiError, hasCode, isUnavailable } from "../../api/client";
import { ERR, WARN } from "../../api/codes";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes } from "../../api/queries";
import type { RouteView } from "../../api/types";
import { MAX_ALIASES_PER_DEPLOYMENT } from "@convex-relay/shared";
import { deploymentVersion, groupHostnames, previewHostnames, worstStatus, type HostnameEntry } from "../../lib/hostnames";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyButton } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage, FeatureUnavailable } from "../../ui/Errors";
import { Callout, Field, Input, Pill, Select } from "../../ui/primitives";
import { EchBadge, StatusBadge } from "../../ui/StatusBadge";
import { useToast } from "../../ui/Toast";
import { useZoneActions, useZoneList } from "../domains/hooks";
import { DeleteRouteDialog } from "./DeleteRouteDialog";
import { RemoveHostnameDialog } from "./RemoveHostnameDialog";
import { useDomainChoices } from "./useDomainChoices";

const DAY = 24 * 3_600_000;

/** Aliases (PRD 4.5.1): every address of this deployment, each with its own status, copy and remove. */
export function HostnamesPanel({ routes, current, onChanged }: { routes: RouteView[]; current: RouteView; onChanged: () => void }) {
  const entries = groupHostnames(routes);
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const { zones } = useZoneList();
  const { echOff } = useZoneActions();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<HostnameEntry | null>(null);
  const [deleteApp, setDeleteApp] = useState(false);
  const full = entries.length >= MAX_ALIASES_PER_DEPLOYMENT;

  // E14: the primary change carries the version of the deployment the screen is showing.
  const makePrimary = useMutation({
    mutationFn: (e: HostnameEntry) =>
      api.deployments.setPrimary(current.deploymentGroup, { hostname: e.cloud.hostname, expectedUpdatedAt: deploymentVersion(routes) }),
    onSuccess: async (_r, e) => {
      await invalidate();
      toast({ title: S.hostnames.primaryToast(e.cloud.hostname) });
    },
    onError: async (err) => {
      await invalidate(); // a conflict means the screen is stale: show what is there now
      toast({ tone: "bad", title: isUnavailable(err) ? S.common.notAvailableTitle : err instanceof ApiError ? err.message : S.common.somethingWrong });
    },
  });

  return (
    <section aria-labelledby="hostnames-title" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id="hostnames-title" className="text-xl">{S.hostnames.title}</h3>
          <p className="text-sm text-muted">{S.hostnames.help}</p>
        </div>
        <Button size="sm" icon={<Plus aria-hidden className="size-4" />} disabled={full} onClick={() => setAdding(true)}>{S.hostnames.add}</Button>
      </div>
      {full ? <p className="text-sm text-muted">{S.hostnames.tooMany(MAX_ALIASES_PER_DEPLOYMENT)}</p> : null}

      <ul className="space-y-2">
        {entries.map((e) => {
          const zone = zones.find((z) => z.name === e.cloud.domainName);
          const echOn = zone?.ech === "on";
          const seen = e.cloud.lastSeenAt;
          const recent = seen !== null && Date.now() - Date.parse(seen) < DAY;
          return (
            <li key={e.cloud.id} className="rounded-2xl border border-line bg-surface p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 flex-1 font-mono text-sm font-semibold break-all">{e.cloud.hostname}</p>
                {e.isPrimary ? <Pill tone="info" icon={<Star aria-hidden className="size-3.5" />}>{S.hostnames.primary}</Pill> : null}
              </div>
              {e.site ? <p className="mt-0.5 font-mono text-sm text-muted break-all">{e.site.hostname}</p> : null}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <StatusBadge status={worstStatus([e.cloud.status, ...(e.site ? [e.site.status] : [])])} />
                {echOn ? <EchBadge /> : null}
              </div>
              <p className="mt-2 text-sm text-muted">
                {seen === null ? S.hostnames.neverSeen : S.hostnames.lastSeen(timeAgo(seen))}
                {recent && entries.length > 1 ? <span className="block text-warn">{S.hostnames.stillUsed}</span> : null}
              </p>
              {echOn && zone ? (
                <Callout tone="warn" className="mt-3" actions={<Button size="sm" loading={echOff.isPending} onClick={() => echOff.mutate(zone)}>{S.hostnames.echShortcut}</Button>}>
                  {S.hostnames.echWarn}
                </Callout>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                <CopyButton text={`https://${e.cloud.hostname}`} label={S.routes.rowActions.copyUrl} />
                {!e.isPrimary ? <Button size="sm" loading={makePrimary.isPending && makePrimary.variables?.cloud.id === e.cloud.id} onClick={() => makePrimary.mutate(e)}>{S.hostnames.makePrimary}</Button> : null}
                <Button size="sm" variant="ghost" icon={<Trash2 aria-hidden className="size-4" />} onClick={() => setRemoving(e)}>{S.hostnames.remove}</Button>
              </div>
            </li>
          );
        })}
      </ul>

      {adding ? <AddAliasDialog group={current.deploymentGroup} existing={routes} onClose={() => setAdding(false)} onAdded={onChanged} /> : null}
      {removing ? (
        <RemoveHostnameDialog
          entry={removing}
          entries={entries}
          group={current.deploymentGroup}
          onClose={() => setRemoving(null)}
          onDeleteApp={() => { setRemoving(null); setDeleteApp(true); }}
          onRemoved={onChanged}
        />
      ) : null}
      {deleteApp ? <DeleteRouteDialog route={current} all={routes} onClose={() => setDeleteApp(false)} onDeleted={onChanged} /> : null}
    </section>
  );
}

function AddAliasDialog({ group, existing, onClose, onAdded }: { group: string; existing: RouteView[]; onClose: () => void; onAdded: () => void }) {
  const choices = useDomainChoices();
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const [domainId, setDomainId] = useState("");
  const [name, setName] = useState("");
  const hasSite = existing.some((r) => r.kind === "site");
  const domain = choices.items.find((c) => c.id === (domainId || choices.items[0]?.id)) ?? null;
  const preview = previewHostnames(name, domain?.proxyBase ?? null, hasSite);
  const taken = preview.ok && existing.some((r) => r.hostname === preview.cloud);

  const add = useMutation({
    mutationFn: () => api.deployments.addHostname(group, { domainId: domain!.id, name: name.trim().toLowerCase() }),
    onSuccess: async (result) => {
      await invalidate();
      // E24: an address on a zone whose ECH is on works, but the answer carries a warning to show.
      const echWarn = result.warnings.some((w) => w.code === WARN.echOn);
      toast(
        echWarn && domain
          ? { tone: "warn", title: S.hostnames.addedToast, description: S.hostnames.addedEchWarn(domain.name) }
          : { title: S.hostnames.addedToast, description: result.note },
      );
      onAdded();
      onClose();
    },
    onError: (error) => {
      // Someone else filled the last slot (or removed hostnames): the list is stale, refresh it.
      if (hasCode(error, ERR.tooManyHostnames) || hasCode(error, ERR.hostnameTaken)) void invalidate();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={S.hostnames.addTitle}
      description={S.hostnames.addBody}
      footer={
        <>
          <Button onClick={onClose}>{S.common.cancel}</Button>
          <Button variant="primary" loading={add.isPending} disabled={!preview.ok || taken || !domain} onClick={() => add.mutate()}>{S.hostnames.addCta}</Button>
        </>
      }
    >
      <div className="space-y-5">
        <Field label={S.routes.add.domainLabel}>
          {(p) => (
            <Select {...p} value={domain?.id ?? ""} onChange={(e) => setDomainId(e.target.value)}>
              {choices.items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          )}
        </Field>
        <Field label={S.routes.add.nameLabel} error={taken ? S.routes.add.hostnameTaken : !preview.ok && name ? S.routes.add.errors[preview.problem] : undefined}>
          {(p) => <Input {...p} data-autofocus placeholder={S.routes.add.namePlaceholder} autoCapitalize="none" spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <div className="rounded-2xl border border-line bg-surface-2/60 p-4" aria-live="polite">
          <p className="font-mono text-sm break-all">{preview.ok ? preview.cloud : S.routes.add.previewNone}</p>
          {preview.ok && preview.site ? <p className="mt-1 font-mono text-sm break-all">{preview.site}</p> : null}
        </div>
        {add.error ? (isUnavailable(add.error) ? <FeatureUnavailable>{null}</FeatureUnavailable> : <ErrorMessage error={add.error} />) : null}
      </div>
    </Dialog>
  );
}
