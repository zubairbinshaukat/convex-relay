import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { hasCode } from "../../api/client";
import { ERR } from "../../api/codes";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes } from "../../api/queries";
import type { DnsRecord, RouteView } from "../../api/types";
import { groupHostnames } from "../../lib/hostnames";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyButton } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { RemoveHostnameDialog } from "./RemoveHostnameDialog";

interface FailedRoute {
  hostname: string;
  stage: string | null;
  message: string;
}

/** `details.routes` of a 502 `deployment_delete_incomplete`: the routes that are still there. */
function failedRoutes(details: Record<string, unknown> | undefined): FailedRoute[] {
  const routes = details?.["routes"];
  if (!Array.isArray(routes)) return [];
  return routes
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && r["outcome"] === "error")
    .map((r) => ({
      hostname: String(r["hostname"] ?? ""),
      stage: typeof r["stage"] === "string" ? r["stage"] : null,
      message: typeof r["error"] === "object" && r["error"] !== null ? String((r["error"] as Record<string, unknown>)["message"] ?? "") : "",
    }));
}

/**
 * Delete confirmation that explains the consequences and lists every address that goes away.
 * An app with several addresses loses only this address (and its `.site` partner); an app with a single address is
 * deleted as a whole (`DELETE /api/deployments/:group`). If Cloudflare refuses part of it, the server keeps what is
 * left with an error and answers `deployment_delete_incomplete`; sending the delete again finishes the job.
 */
export function DeleteRouteDialog({ route, all, onClose, onDeleted }: { route: RouteView; all: RouteView[]; onClose: () => void; onDeleted?: () => void }) {
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const [reminder, setReminder] = useState<DnsRecord[] | null>(null);
  const [wholeApp, setWholeApp] = useState(false);
  const entries = groupHostnames(all.filter((r) => r.deploymentGroup === route.deploymentGroup));
  const entry = entries.find((e) => e.cloud.id === route.id || e.site?.id === route.id);
  const hostnames = entry ? [entry.cloud.hostname, ...(entry.site ? [entry.site.hostname] : [])] : [route.hostname];

  const remove = useMutation({
    mutationFn: () => api.deployments.remove(route.deploymentGroup),
    onSuccess: async (result) => {
      await invalidate();
      toast({ title: S.routes.detail.deletedToast });
      if (result.reminder && result.reminder.length > 0) setReminder(result.reminder);
      else {
        onClose();
        onDeleted?.();
      }
    },
    // Part of the app may be gone already: show the list as it is now.
    onError: () => void invalidate(),
  });

  // Several addresses: only this one goes (the dialog also asks for a new primary when needed).
  // `wholeApp` is set when the server says this turned out to be the last address.
  if (entry && entries.length > 1 && !wholeApp) {
    return (
      <RemoveHostnameDialog
        entry={entry}
        entries={entries}
        group={route.deploymentGroup}
        onClose={onClose}
        onDeleteApp={() => setWholeApp(true)}
        onRemoved={() => onDeleted?.()}
      />
    );
  }

  if (reminder) {
    return (
      <Dialog
        open
        onClose={() => {
          onClose();
          onDeleted?.();
        }}
        title={S.routes.detail.externalReminderTitle}
        footer={<Button variant="primary" onClick={() => { onClose(); onDeleted?.(); }}>{S.common.done}</Button>}
      >
        <p className="text-sm text-muted">{S.routes.detail.externalReminderBody}</p>
        <ul className="mt-4 space-y-2">
          {reminder.map((r) => (
            <li key={r.id} className="rounded-xl border border-line bg-surface-2/60 p-3 text-sm">
              <p className="font-semibold">{r.type}</p>
              <p className="font-mono break-all">{r.name}</p>
              <div className="mt-1 flex items-center justify-between gap-2">
                <p className="font-mono text-muted break-all">{r.value}</p>
                <CopyButton text={r.name} />
              </div>
            </li>
          ))}
        </ul>
      </Dialog>
    );
  }

  const incomplete = hasCode(remove.error, ERR.deploymentDeleteIncomplete) ? failedRoutes(remove.error.details) : [];

  return (
    <Dialog
      open
      onClose={onClose}
      title={S.routes.detail.deleteTitle(route.hostname)}
      footer={
        <>
          <Button onClick={onClose} disabled={remove.isPending}>{S.common.cancel}</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()} data-autofocus>
            {incomplete.length > 0 ? S.routes.detail.deleteAgain : S.routes.detail.deleteConfirm}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Callout tone="warn" title={S.routes.detail.deleteBody} />
        <div>
          <p className="text-sm font-semibold">{S.routes.detail.deleteHostnamesHeading}</p>
          <ul className="mt-2 space-y-1 font-mono text-sm break-all">
            {hostnames.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        </div>
        {incomplete.length > 0 ? (
          <Callout tone="bad" urgent title={S.routes.detail.deleteIncompleteTitle}>
            <p>{S.routes.detail.deleteIncompleteBody}</p>
            <ul className="mt-2 space-y-1 text-sm">
              {incomplete.map((r) => (
                <li key={r.hostname}>
                  <span className="font-mono break-all">{r.hostname}</span>
                  {r.stage ? ` (${S.routes.detail.deleteStage[r.stage] ?? r.stage})` : ""}
                  {r.message ? `: ${r.message}` : ""}
                </li>
              ))}
            </ul>
          </Callout>
        ) : remove.error ? (
          <ErrorMessage error={remove.error} />
        ) : null}
      </div>
    </Dialog>
  );
}
