import { CircleHelp } from "lucide-react";
import type { RouteStatus } from "../api/types";
import { S } from "../strings";
import { InfoPopover } from "./Popover";
import { Pill, ToneIcon, type Tone } from "./primitives";

export interface StatusView {
  tone: Tone;
  label: string;
  explain: string;
  spin: boolean;
}

/** One place that maps an API route status to colour, icon, label and plain-language explanation. */
export function statusView(status: RouteStatus): StatusView {
  const text = S.routes.status[status];
  const tone: Record<RouteStatus, Tone> = {
    active: "ok",
    pending_cert: "info",
    pending_dns: "warn",
    provisioning: "info",
    error: "bad",
    disabled: "neutral",
  };
  return { tone: tone[status], label: text.label, explain: text.explain, spin: status === "provisioning" || status === "pending_cert" };
}

/** Status pill with a one-line explanation on hover, focus or tap. */
export function StatusBadge({ status }: { status: RouteStatus }) {
  const v = statusView(status);
  return (
    <InfoPopover
      label={`${v.label}: ${S.common.whatsThis}`}
      title={v.label}
      triggerClassName="min-h-11"
      trigger={
        <Pill tone={v.tone} icon={<ToneIcon tone={v.tone} spin={v.spin} className="size-3.5" />}>
          {v.label}
          <CircleHelp aria-hidden className="size-3 opacity-70" />
        </Pill>
      }
    >
      {v.explain}
    </InfoPopover>
  );
}

/** E10: shown next to the status when the domain's ECH is on. */
export function EchBadge() {
  return (
    <InfoPopover
      label={`${S.routes.echOn.label}: ${S.common.whatsThis}`}
      title={S.routes.echOn.label}
      triggerClassName="min-h-11"
      trigger={
        <Pill tone="warn">
          {S.routes.echOn.label}
          <CircleHelp aria-hidden className="size-3 opacity-70" />
        </Pill>
      }
    >
      {S.routes.echOn.explain}
    </InfoPopover>
  );
}

