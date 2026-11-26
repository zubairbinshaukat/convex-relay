import { Check, Loader2, Minus, X } from "lucide-react";
import type { CheckItem } from "../../api/types";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { cn } from "../../ui/cn";

const BUBBLE: Record<CheckItem["state"], string> = {
  ok: "bg-ok text-canvas",
  pending: "bg-info-bg text-info ring-2 ring-info/40",
  failed: "bg-bad text-canvas",
  unknown: "border-2 border-dashed border-line-strong bg-surface text-muted",
};

/**
 * The checklist from PRD F2 step 4 / F3, drawn as a timeline: one stop per thing that has to be true for the
 * address to work. The state is spelled out in words next to an icon, so colour is never the only signal.
 */
export function HealthChecklist({ checks, now = Date.now(), label }: { checks: CheckItem[]; now?: number; label: string }) {
  return (
    <ol aria-label={label} className="relative">
      {checks.map((c, i) => {
        const last = i === checks.length - 1;
        return (
          <li key={c.key} className="relative flex gap-3.5 pb-4 last:pb-0">
            {!last ? <span aria-hidden className={cn("absolute top-9 bottom-0 left-[1.0625rem] w-0.5 rounded-full", c.state === "ok" ? "bg-ok/60" : "bg-line")} /> : null}
            <span aria-hidden className={cn("relative z-10 flex size-9 shrink-0 items-center justify-center rounded-full transition-colors", BUBBLE[c.state])}>
              {c.state === "ok" ? <Check className="anim-bounce size-5" strokeWidth={3} /> : c.state === "failed" ? <X className="size-5" strokeWidth={3} /> : c.state === "pending" ? <Loader2 className="anim-spin size-5" /> : <Minus className="size-4" />}
            </span>
            <div className={cn("min-w-0 flex-1 rounded-2xl border px-3.5 py-2.5", c.state === "failed" ? "border-bad/40 bg-bad-bg/40" : c.state === "pending" ? "border-info/30 bg-surface" : "border-line bg-surface")}>
              <p className="font-semibold">{S.routes.detail.checkLabels[c.key]}</p>
              <p className="text-sm text-muted">
                {S.routes.detail.checkState[c.state]}
                {c.at ? ` · ${timeAgo(c.at, now)}` : ""}
              </p>
              {c.detail ? <p className="mt-0.5 text-sm">{c.detail}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
