import { Check, ChevronDown, ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import type { DnsRecord, DnsRecordsCard as Card } from "../../api/types";
import { publicDnsUrl, type Provider } from "../../guide/providers";
import { relativeHost } from "../../lib/hostnames";
import { S } from "../../strings";
import { cn } from "../../ui/cn";
import { CopyButton } from "../../ui/Copy";
import { InfoPopover, Jargon } from "../../ui/Popover";
import { Pill } from "../../ui/primitives";
import { StatusDot } from "../../ui/visuals";

const STATUS_TONE = { pending: "info", verified: "ok", error: "bad" } as const;

export function RecordStatus({ status }: { status: DnsRecord["status"] }) {
  return (
    <InfoPopover
      label={`${S.guide.s2.status[status]}: ${S.common.whatsThis}`}
      title={S.guide.s2.status[status]}
      triggerClassName="min-h-11"
      trigger={
        <Pill tone={STATUS_TONE[status]} className={status === "verified" ? "anim-bounce" : undefined} icon={status === "pending" ? <StatusDot tone="info" live className="size-2" /> : undefined}>
          {S.guide.s2.status[status]}
        </Pill>
      }
    >
      {S.guide.s2.statusExplain[status]}
    </InfoPopover>
  );
}

/** Compact read-only summary used in the route detail drawer: one line per record with its status. */
export function DnsRecordsSummary({ card }: { card: Card }) {
  return (
    <ul className="space-y-2">
      {card.records.map((r) => (
        <li key={r.id} className="flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface px-3.5 py-1.5">
          <span className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-xs font-bold">{r.type}</span>
          <span className="text-sm font-semibold">{S.guide.s2.records[r.purpose].title}</span>
          <span className="ml-auto"><RecordStatus status={r.status} /></span>
        </li>
      ))}
    </ul>
  );
}

/** One box of the drawn form: provider's own label above, a numbered callout, the value and a copy button. */
function MockBox({ n, label, callout, hot, children, action, className }: { n: number; label: string; callout: string; hot?: boolean; children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="mb-1 flex items-center gap-2">
        <span aria-hidden className={cn("flex size-5 shrink-0 items-center justify-center rounded-full text-[0.7rem] font-bold", hot ? "bg-accent text-canvas" : "bg-line text-ink")}>{n}</span>
        <span className="text-xs font-bold text-ink">{label}</span>
        <span className="ml-auto hidden text-xs text-muted sm:inline">{callout}</span>
      </div>
      <div className={cn("mock-field flex min-h-11 items-center gap-2 py-1 pr-1 pl-3", hot && "mock-field-hot")}>
        <div className="min-w-0 flex-1">{children}</div>
        {action}
      </div>
    </div>
  );
}

/**
 * A record drawn as the "add record" form it ends up in: the provider's names for the boxes, the value for each,
 * copy buttons, numbered callouts (1 type, 2 name, 3 value, 4 TTL) and a personal "I added this" tick.
 */
export function RecordFormCard({
  record,
  index,
  total,
  card,
  provider,
  shortNames,
  added,
  onAdded,
}: {
  record: DnsRecord;
  index: number;
  total: number;
  card: Card;
  provider: Provider;
  shortNames: boolean;
  added: boolean;
  onAdded: (v: boolean) => void;
}) {
  const g = S.guide.s2;
  const short = relativeHost(record.name, card.domain);
  const primaryName = shortNames ? short : record.name;
  const f = provider.fieldNames;
  return (
    <li className={cn("mock-window transition-shadow", added && "ring-2 ring-ok")}>
      <div className="mock-bar">
        <i />
        <i />
        <i />
        <span className="ml-2 min-w-0 truncate text-xs font-semibold text-muted">{g.formTitle(provider.id === "other" ? g.genericProvider : provider.name)}</span>
        <span className="ml-auto shrink-0 rounded-full bg-surface px-2 py-0.5 text-xs font-bold text-ink">{g.recordOf(index + 1, total)}</span>
      </div>
      <div className="space-y-4 p-4">
        <div>
          <p className="font-semibold">{g.records[record.purpose].title}</p>
          <p className="text-sm text-muted">{g.records[record.purpose].plain}</p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <MockBox n={1} label={f.type} callout={g.callouts.type} className="col-start-1 row-start-1">
            <span className="flex items-center justify-between font-mono text-sm font-bold">
              <span>
                {record.type} {record.type === "CNAME" ? <Jargon term="cname" /> : <Jargon term="txt" />}
              </span>
              <ChevronDown aria-hidden className="mr-2 size-4 text-muted" />
            </span>
          </MockBox>
          <MockBox n={2} label={f.host} callout={g.callouts.name} hot className="col-span-2 row-start-2" action={<CopyButton text={primaryName} label={g.copyName} />}>
            <code className="block font-mono text-sm break-all select-all">{primaryName}</code>
          </MockBox>
          <MockBox n={3} label={f.value} callout={g.callouts.value} hot className="col-span-2 row-start-3" action={<CopyButton text={record.value} label={g.copyValue} />}>
            <code className="block font-mono text-sm break-all select-all">{record.value}</code>
          </MockBox>
          <MockBox n={4} label={f.ttl} callout={g.callouts.ttl} className="col-start-2 row-start-1">
            <span className="text-sm text-muted">{g.ttlValue}</span>
          </MockBox>
        </div>
        <div className="space-y-1 text-sm text-muted">
          {shortNames && short !== record.name ? <p>{g.fullName}: <span className="font-mono break-all">{record.name}</span></p> : null}
          {!shortNames && short !== record.name ? <p>{g.shortName}: <span className="font-mono break-all">{short}</span></p> : null}
          {provider.id === "route53" && record.type === "TXT" ? <p className="font-semibold break-all text-warn">{g.route53Quote(record.value)}</p> : null}
        </div>
        <label className={cn("flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-3.5 text-sm font-semibold transition-colors", added ? "border-ok/40 bg-ok-bg text-ok" : "border-line bg-surface-2/50")}>
          <input type="checkbox" className="size-5 accent-(--ok)" checked={added} onChange={(e) => onAdded(e.target.checked)} />
          {g.markAdded}
          {added ? <Check aria-hidden className="anim-bounce ml-auto size-5" strokeWidth={3} /> : null}
        </label>
      </div>
    </li>
  );
}

/** Compact record list for the "Check" step: what we look for and whether we found it yet. */
export function RecordCheckList({ card, showStatus }: { card: Card; showStatus: boolean }) {
  return (
    <ul className="divide-y divide-line rounded-2xl border border-line bg-surface">
      {card.records.map((r) => {
        const short = relativeHost(r.name, card.domain);
        return (
          <li key={r.id} className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 transition-colors", showStatus && r.status === "verified" && "bg-ok-bg/40")}>
            <span className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-xs font-bold">{r.type}</span>
            <span className="min-w-0 flex-1 basis-40">
              <span className="block text-sm font-semibold">{S.guide.s2.records[r.purpose].title}</span>
              <span className="block font-mono text-xs break-all text-muted">{short}</span>
            </span>
            {showStatus ? <RecordStatus status={r.status} /> : null}
            {showStatus ? (
              <a
                href={publicDnsUrl(r.name, r.type)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={S.guide.s3.publicDnsFor(r.name)}
                title={S.guide.s3.publicDns}
                className="inline-flex size-11 items-center justify-center rounded-xl text-primary hover:bg-primary-soft"
              >
                <ExternalLink aria-hidden className="size-4" />
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
