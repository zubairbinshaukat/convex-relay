import { BookOpen, Globe } from "lucide-react";
import type { DnsRecord, DnsRecordsCard, RouteStatus } from "../../api/types";
import { relativeHost } from "../../lib/hostnames";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { CopyButton } from "../../ui/Copy";
import { Callout, Pill } from "../../ui/primitives";
import { MoreDetails } from "../../ui/visuals";
import { RecordStatus } from "../guide/DnsRecordsCard";

/** One record: type, what it is for, copyable name (full and short) and value, and Cloudflare's live verdict. */
function RecordRow({ record, domain }: { record: DnsRecord; domain: string }) {
  const r = S.routes.detail.records;
  const short = relativeHost(record.name, domain);
  const differs = short !== record.name;
  return (
    <li className={cn("space-y-2 rounded-2xl border px-3.5 py-3", record.status === "verified" ? "border-ok/30 bg-ok-bg/30" : record.status === "error" ? "border-bad/40 bg-bad-bg/30" : "border-line bg-surface")} data-record={record.id} data-status={record.status}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-xs font-bold">{record.type}</span>
        <span className="min-w-0 flex-1 basis-40 text-sm font-semibold">{S.guide.s2.records[record.purpose].title}</span>
        <Pill tone={record.required ? "info" : "neutral"}>{record.required ? r.required : r.optional}</Pill>
        <RecordStatus status={record.status} />
      </div>
      {record.detail ? <p className="text-sm text-muted">{record.detail}</p> : null}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-20 shrink-0 text-xs text-muted">{differs ? r.shortName : r.nameLabel}</span>
          <code className="min-w-0 flex-1 font-mono text-sm break-all select-all">{short}</code>
          <CopyButton text={short} label={r.copyName} />
        </div>
        {differs ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-20 shrink-0 text-xs text-muted">{r.fullName}</span>
            <code className="min-w-0 flex-1 font-mono text-xs break-all text-muted select-all">{record.name}</code>
            <CopyButton text={record.name} label={`${r.copyName} (${r.fullName.toLowerCase()})`} />
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-20 shrink-0 text-xs text-muted">{r.valueLabel}</span>
          <code className="min-w-0 flex-1 font-mono text-sm break-all select-all">{record.value}</code>
          <CopyButton text={record.value} label={r.copyValue} />
        </div>
      </div>
    </li>
  );
}

/**
 * The records card of a Mode B route (PRD 3.2), driven by the real API: what to add at the external provider, each
 * record with copy buttons and Cloudflare's own verdict (Found / Not seen yet / Problem). The host-box helper tells
 * what to type when the provider wants only the part before the domain.
 */
export function DnsRecordsPanel({ card, status, reminderDue, onGuide }: { card: DnsRecordsCard; status: RouteStatus; reminderDue: boolean; onGuide: () => void }) {
  const r = S.routes.detail.records;
  const needed = card.records.filter((x) => x.required);
  const optional = card.records.filter((x) => !x.required);
  return (
    <section aria-labelledby="guide-title" className="space-y-3">
      <h3 id="guide-title" className="flex items-center gap-2 text-xl"><Globe aria-hidden className="size-5 text-primary" />{S.routes.detail.guideTitle}</h3>
      <p className="text-sm text-muted">{S.routes.detail.guideBody}</p>

      {reminderDue ? (
        <Callout tone="warn" urgent title={r.reminderTitle}>
          {r.reminderBody}
        </Callout>
      ) : null}

      <ul className="space-y-2.5">{needed.map((x) => <RecordRow key={x.id} record={x} domain={card.domain} />)}</ul>

      <div className="rounded-2xl border border-info/25 bg-info-bg p-3.5 text-sm">
        <p className="font-semibold text-info">{r.hostBoxTitle}</p>
        <p className="mt-1">{r.hostBoxBody(card.domain)}</p>
      </div>
      <p className="text-sm text-muted">{r.certMethod(card.certificateMethod)}</p>

      {optional.length > 0 ? (
        <MoreDetails summary={r.optionalHeading(optional.length)}>
          <p className="mb-3 text-sm text-muted">{r.optionalHelp}</p>
          <ul className="space-y-2.5">{optional.map((x) => <RecordRow key={x.id} record={x} domain={card.domain} />)}</ul>
        </MoreDetails>
      ) : null}

      {card.errors.length > 0 && status !== "active" ? (
        <div className="rounded-2xl border border-line bg-surface-2/50 p-3.5 text-sm">
          <p className="font-semibold">{r.cloudflareSays}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">{card.errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      ) : null}

      <Button icon={<BookOpen aria-hidden className="size-4" />} variant={status === "pending_dns" ? "primary" : "secondary"} onClick={onGuide}>
        {S.routes.detail.guideOpen}
      </Button>
    </section>
  );
}
