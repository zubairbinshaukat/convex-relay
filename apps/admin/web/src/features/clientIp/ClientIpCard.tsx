import type { ClientIpConfigDto } from "@convex-relay/shared";
import { MapPin, Trash2, Upload } from "lucide-react";
import { useState } from "react";
import { useClientIp } from "../../api/queries";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { ErrorMessage } from "../../ui/Errors";
import { Card, Pill, Skeleton } from "../../ui/primitives";
import { CombinedJson, ImportDialog, RemoveClientIpDialog } from "./parts";

const T = S.clientIp;

/**
 * Account-level "Real visitor IP" (Settings): every saved entry, the combined CLIENT_IP_SECRETS line and the one-time
 * import of what is live on the relay. Each app's own panel (app details) edits its entry.
 */
export function ClientIpCard() {
  const q = useClientIp();
  const [importing, setImporting] = useState(false);
  const [removing, setRemoving] = useState<ClientIpConfigDto | null>(null);
  const A = T.account;
  return (
    <Card className="space-y-4 p-5 sm:p-6" aria-labelledby="client-ip-card-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary"><MapPin className="size-5" /></span>
          <div className="min-w-0">
            <h2 id="client-ip-card-title" className="text-2xl">{A.title}</h2>
            <p className="text-sm text-muted">{A.help}</p>
          </div>
        </div>
        <Button size="sm" icon={<Upload aria-hidden className="size-4" />} onClick={() => setImporting(true)}>{A.importOpen}</Button>
      </div>

      {q.isLoading ? (
        <div className="space-y-2" aria-busy="true" aria-label={S.common.loading}><Skeleton className="h-14" /><Skeleton className="h-24" /></div>
      ) : q.isError ? (
        <ErrorMessage error={q.error} title={T.loadFailed} onRetry={() => void q.refetch()} />
      ) : q.data ? (
        <>
          {q.data.configs.length > 0 ? (
            <div className="space-y-2">
              <h3 className="font-semibold">{A.entriesTitle}</h3>
              <ul className="divide-y divide-line rounded-2xl border border-line">
                {q.data.configs.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5">
                    <div className="min-w-0 flex-1 basis-56">
                      <p className="font-mono text-sm font-semibold break-all">{c.siteHost}</p>
                      <p className="text-sm text-muted">
                        {c.appName ?? A.unlinked} · {A.paths(c.paths.length)}
                      </p>
                    </div>
                    {c.secret === null ? <Pill tone="bad">{A.unreadable}</Pill> : null}
                    <Button size="sm" variant="ghost" aria-label={A.removeAria(c.siteHost)} icon={<Trash2 aria-hidden className="size-4" />} onClick={() => setRemoving(c)}>{A.remove}</Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-muted">{A.importHint}</p>
          )}
          <CombinedJson state={q.data} headingLevel="h3" />
        </>
      ) : null}

      {importing ? <ImportDialog onClose={() => setImporting(false)} /> : null}
      {removing ? <RemoveClientIpDialog config={removing} onClose={() => setRemoving(null)} /> : null}
    </Card>
  );
}
