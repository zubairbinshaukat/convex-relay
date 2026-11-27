import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { hasCode } from "../../api/client";
import { ERR } from "../../api/codes";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes } from "../../api/queries";
import type { HostnameEntry } from "../../lib/hostnames";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { showReminder } from "../../lib/reminders";

const DAY = 24 * 3_600_000;

const candidatesOf = (details: Record<string, unknown> | undefined): string[] =>
  Array.isArray(details?.["candidates"]) ? (details["candidates"] as unknown[]).filter((x): x is string => typeof x === "string") : [];

/**
 * Removes one address (main + `.site`) of an app with several addresses. E21: the last address cannot go
 * (`last_hostname`: the app has to be deleted). E22: removing the primary needs a new primary (`primary_required`,
 * `invalid_primary`); the answers carry the remaining addresses as `details.candidates`.
 */
export function RemoveHostnameDialog({
  entry,
  entries,
  group,
  onClose,
  onDeleteApp,
  onRemoved,
}: {
  entry: HostnameEntry;
  entries: HostnameEntry[];
  group: string;
  onClose: () => void;
  onDeleteApp: () => void;
  onRemoved: () => void;
}) {
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const others = entries.filter((e) => e.cloud.id !== entry.cloud.id);
  const [newPrimary, setNewPrimary] = useState(others[0]?.cloud.hostname ?? "");
  // The server can know better than the screen (someone made this address the primary a moment ago).
  const [serverSaysPrimary, setServerSaysPrimary] = useState(false);
  const needsPrimary = entry.isPrimary || serverSaysPrimary;

  const remove = useMutation({
    mutationFn: () => api.deployments.removeHostname(group, entry.cloud.hostname, needsPrimary ? { newPrimary } : {}),
    onSuccess: async (result) => {
      // E15: records to remove at the external DNS provider, shown by the always-mounted ReminderHost.
      if (result.reminder.length > 0) showReminder(result.reminder);
      await invalidate();
      toast({ title: S.hostnames.removedToast });
      onRemoved();
      onClose();
    },
    onError: async (error) => {
      if (hasCode(error, ERR.primaryRequired) || hasCode(error, ERR.invalidPrimary)) {
        setServerSaysPrimary(true);
        const [first] = candidatesOf(error.details);
        if (first && !candidatesOf(error.details).includes(newPrimary)) setNewPrimary(first);
      }
      await invalidate();
    },
  });

  // E21: the last address cannot be removed on its own.
  if (others.length === 0 || hasCode(remove.error, ERR.lastHostname)) {
    return (
      <Dialog open onClose={onClose} title={S.hostnames.lastBlockedTitle} footer={<><Button onClick={onClose}>{S.common.close}</Button><Button variant="danger" onClick={onDeleteApp}>{S.hostnames.deleteApp}</Button></>}>
        <p className="text-sm">{S.hostnames.lastBlockedBody}</p>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={S.hostnames.removeTitle(entry.cloud.hostname)}
      footer={
        <>
          <Button onClick={onClose}>{S.common.cancel}</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>{needsPrimary ? S.hostnames.newPrimaryCta : S.hostnames.removeConfirm}</Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm">{S.hostnames.removeBody}</p>
        <ul className="font-mono text-sm break-all">
          <li>{entry.cloud.hostname}</li>
          {entry.site ? <li>{entry.site.hostname}</li> : null}
        </ul>
        {entry.cloud.lastSeenAt && Date.now() - Date.parse(entry.cloud.lastSeenAt) < DAY ? <Callout tone="warn">{S.hostnames.stillUsed}</Callout> : null}
        {needsPrimary ? (
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">{S.hostnames.newPrimaryTitle}</legend>
            <p className="text-sm text-muted">{S.hostnames.newPrimaryBody}</p>
            {others.map((o) => (
              <label key={o.cloud.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-line px-3.5">
                <input type="radio" name="new-primary" className="size-5 accent-(--primary)" checked={newPrimary === o.cloud.hostname} onChange={() => setNewPrimary(o.cloud.hostname)} />
                <span className="font-mono text-sm break-all">{o.cloud.hostname}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {remove.error ? <ErrorMessage error={remove.error} /> : null}
      </div>
    </Dialog>
  );
}
