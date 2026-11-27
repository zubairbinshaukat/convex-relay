import type { DnsReminderRecord } from "../../api/types";
import { dismissReminder, useReminder } from "../../lib/reminders";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyButton } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";

/**
 * E15: after an address on an external domain is deleted, its records are still at the owner's DNS provider. Lists
 * what to remove, with the names to copy. The TXT ones only exist if the owner added them.
 */
export function ReminderDialog({ records, onDone }: { records: DnsReminderRecord[]; onDone: () => void }) {
  return (
    <Dialog open onClose={onDone} title={S.routes.detail.externalReminderTitle} footer={<Button variant="primary" onClick={onDone}>{S.common.done}</Button>}>
      <p className="text-sm text-muted">{S.routes.detail.externalReminderBody}</p>
      <p className="mt-2 text-sm text-muted">{S.routes.detail.externalReminderWhy}</p>
      <ul className="mt-4 space-y-2" aria-label={S.routes.detail.externalReminderTitle}>
        {records.map((r) => (
          <li key={`${r.type} ${r.name}`} className="rounded-xl border border-line bg-surface-2/60 p-3 text-sm">
            <p className="font-semibold">{r.type}</p>
            <div className="flex items-center justify-between gap-2">
              <p className="font-mono break-all">{r.name}</p>
              <CopyButton text={r.name} />
            </div>
            <p className="mt-1 text-muted">{r.note}</p>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

/** Always mounted (Dashboard): shows the reminder that `showReminder` published, whatever screen deleted the address. */
export function ReminderHost() {
  const records = useReminder();
  return records ? <ReminderDialog records={records} onDone={dismissReminder} /> : null;
}
