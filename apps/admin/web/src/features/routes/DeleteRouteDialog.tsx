import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes } from "../../api/queries";
import type { DnsRecord, RouteDto } from "../../api/types";
import { groupHostnames } from "../../lib/hostnames";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyButton } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

/** The two addresses (main + .site) that disappear together with `route`. */
function doomedHostnames(route: RouteDto, all: RouteDto[]): string[] {
  const entry = groupHostnames(all.filter((r) => r.deploymentGroup === route.deploymentGroup)).find(
    (e) => e.cloud.id === route.id || e.site?.id === route.id,
  );
  return entry ? [entry.cloud.hostname, ...(entry.site ? [entry.site.hostname] : [])] : [route.hostname];
}

/**
 * Delete confirmation that explains the consequences, lists every address that goes away, and
 * (E15) afterwards lists the DNS records the owner can delete at an external provider.
 */
export function DeleteRouteDialog({ route, all, onClose, onDeleted }: { route: RouteDto; all: RouteDto[]; onClose: () => void; onDeleted?: () => void }) {
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const [reminder, setReminder] = useState<DnsRecord[] | null>(null);
  const hostnames = doomedHostnames(route, all);

  const remove = useMutation({
    mutationFn: () => api.routes.remove(route.id),
    onSuccess: async (result) => {
      await invalidate();
      toast({ title: S.routes.detail.deletedToast });
      if (result.reminder && result.reminder.length > 0) setReminder(result.reminder);
      else {
        onClose();
        onDeleted?.();
      }
    },
  });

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

  return (
    <Dialog
      open
      onClose={onClose}
      title={S.routes.detail.deleteTitle(route.hostname)}
      footer={
        <>
          <Button onClick={onClose} disabled={remove.isPending}>{S.common.cancel}</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()} data-autofocus>
            {S.routes.detail.deleteConfirm}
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
        {remove.error ? <ErrorMessage error={remove.error} /> : null}
      </div>
    </Dialog>
  );
}
