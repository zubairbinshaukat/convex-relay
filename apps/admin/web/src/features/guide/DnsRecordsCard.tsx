import { ExternalLink } from "lucide-react";
import type { DnsRecord, DnsRecordsCard as Card } from "../../api/types";
import { publicDnsUrl, type Provider } from "../../guide/providers";
import { relativeHost } from "../../lib/hostnames";
import { S } from "../../strings";
import { CopyButton } from "../../ui/Copy";
import { InfoPopover, Jargon } from "../../ui/Popover";
import { Pill } from "../../ui/primitives";

const STATUS_TONE = { pending: "info", verified: "ok", error: "bad" } as const;

export function RecordStatus({ status }: { status: DnsRecord["status"] }) {
  return (
    <InfoPopover label={`${S.guide.s2.status[status]}: ${S.common.whatsThis}`} title={S.guide.s2.status[status]} trigger={<Pill tone={STATUS_TONE[status]}>{S.guide.s2.status[status]}</Pill>}>
      {S.guide.s2.statusExplain[status]}
    </InfoPopover>
  );
}

/** Compact read-only summary used in the route detail drawer: one line per record with its status. */
export function DnsRecordsSummary({ card }: { card: Card }) {
  return (
    <ul className="space-y-2">
      {card.records.map((r) => (
        <li key={r.id} className="flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface px-3.5 py-2.5">
          <span className="text-sm font-semibold">{S.guide.s2.records[r.purpose].title}</span>
          <span className="ml-auto"><RecordStatus status={r.status} /></span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Full records card for the guide (step 2 and 3): what to add, with copy buttons, a "short name" helper
 * that strips the domain for providers that want relative names, and per-record status.
 */
export function DnsRecordsFull({ card, provider, shortNames, showStatus }: { card: Card; provider: Provider; shortNames: boolean; showStatus: boolean }) {
  return (
    <ul className="space-y-3">
      {card.records.map((r) => {
        const short = relativeHost(r.name, card.domain);
        const primaryName = shortNames ? short : r.name;
        return (
          <li key={r.id} className="rounded-2xl border border-line bg-surface p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold">{S.guide.s2.records[r.purpose].title}</p>
                <p className="text-sm text-muted">{S.guide.s2.records[r.purpose].plain}</p>
              </div>
              {showStatus ? <RecordStatus status={r.status} /> : null}
            </div>
            <dl className="mt-3 space-y-2.5 text-sm">
              <div className="flex items-center gap-2">
                <dt className="w-24 shrink-0 text-muted">
                  {S.guide.s2.type}
                </dt>
                <dd className="font-mono font-semibold">
                  {r.type} {r.type === "CNAME" ? <Jargon term="cname" /> : <Jargon term="txt" />}
                </dd>
              </div>
              <div className="flex flex-wrap items-start gap-2">
                <dt className="w-24 shrink-0 pt-1 text-muted">{S.guide.s2.name}</dt>
                <dd className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <code className="min-w-0 flex-1 rounded-lg bg-surface-2 px-2.5 py-1.5 font-mono break-all select-all">{primaryName}</code>
                    <CopyButton text={primaryName} label={S.guide.s2.copyName} />
                  </div>
                  {shortNames && short !== r.name ? (
                    <p className="mt-1 text-muted">{S.guide.s2.fullName}: <span className="font-mono break-all">{r.name}</span></p>
                  ) : null}
                  {!shortNames && short !== r.name ? (
                    <p className="mt-1 text-muted">{S.guide.s2.shortName}: <span className="font-mono break-all">{short}</span></p>
                  ) : null}
                </dd>
              </div>
              <div className="flex flex-wrap items-start gap-2">
                <dt className="w-24 shrink-0 pt-1 text-muted">{S.guide.s2.value}</dt>
                <dd className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <code className="min-w-0 flex-1 rounded-lg bg-surface-2 px-2.5 py-1.5 font-mono break-all select-all">{r.value}</code>
                    <CopyButton text={r.value} label={S.guide.s2.copyValue} />
                  </div>
                  {provider.id === "route53" && r.type === "TXT" ? (
                    <p className="mt-1 text-muted">Route 53: wrap it in double quotes, like <span className="font-mono break-all">&quot;{r.value}&quot;</span></p>
                  ) : null}
                </dd>
              </div>
            </dl>
            {showStatus ? (
              <a
                href={publicDnsUrl(r.name, r.type)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={S.guide.s3.publicDnsFor(r.name)}
                className="mt-3 inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-primary underline-offset-4 hover:underline"
              >
                <ExternalLink aria-hidden className="size-4" />
                {S.guide.s3.publicDns}
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
