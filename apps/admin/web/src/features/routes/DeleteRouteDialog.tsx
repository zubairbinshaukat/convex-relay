import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { hasCode } from "../../api/client";
import { ERR } from "../../api/codes";
import { api } from "../../api/endpoints";
import { qk, useClientIp, useInvalidateRoutes } from "../../api/queries";
import type { RouteView } from "../../api/types";
import { groupHostnames } from "../../lib/hostnames";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { showReminder } from "../../lib/reminders";
import { RemoveHostnameDialog } from "./RemoveHostnameDialog";
import { useStoreClientIp } from "../clientIp/parts";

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
  const [wholeApp, setWholeApp] = useState(false);
  // Real visitor IP: the app's saved entry (if any). Deleting the app asks whether it goes too; kept, it becomes "not linked".
  const qc = useQueryClient();
  const storeClientIp = useStoreClientIp();
  const clientIp = useClientIp();
  const ipConfig = clientIp.data?.configs.find((c) => c.deploymentGroup === route.deploymentGroup) ?? null;
  const [removeIp, setRemoveIp] = useState(true);
  const entries = groupHostnames(all.filter((r) => r.deploymentGroup === route.deploymentGroup));
  const entry = entries.find((e) => e.cloud.id === route.id || e.site?.id === route.id);
  const hostnames = entry ? [entry.cloud.hostname, ...(entry.site ? [entry.site.hostname] : [])] : [route.hostname];

  const remove = useMutation({
    mutationFn: () => api.deployments.remove(route.deploymentGroup),
    onSuccess: async (result) => {
      // The reminder is published first: deleting makes this very dialog (and the route page) go away.
      if (result.reminder.length > 0) showReminder(result.reminder);
      let note: string | undefined;
      if (ipConfig && removeIp) {
        try {
          storeClientIp(await api.clientIp.remove(ipConfig.id));
          note = S.clientIp.savedToastBody;
        } catch {
          await qc.invalidateQueries({ queryKey: qk.clientIp });
        }
      } else if (ipConfig) {
        await qc.invalidateQueries({ queryKey: qk.clientIp });
        note = S.clientIp.deleteApp.keptToast;
      }
      await invalidate();
      toast({ title: S.routes.detail.deletedToast, ...(note ? { description: note } : {}) });
      onClose();
      onDeleted?.();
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
        {ipConfig ? (
          <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-2xl border border-line bg-surface p-3.5 text-sm">
            <input type="checkbox" className="mt-0.5 size-5 accent-(--primary)" checked={removeIp} onChange={(e) => setRemoveIp(e.target.checked)} />
            <span>
              <span className="font-semibold">{S.clientIp.deleteApp.label}</span>
              <span className="block text-muted">{S.clientIp.deleteApp.hint(ipConfig.siteHost)}</span>
            </span>
          </label>
        ) : null}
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
