import type { CheckItem } from "../../api/types";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { cn } from "../../ui/cn";
import { ToneIcon, type Tone } from "../../ui/primitives";

const STATE_TONE: Record<CheckItem["state"], Tone> = { ok: "ok", pending: "info", failed: "bad", unknown: "neutral" };

/**
 * The checklist from PRD F2 step 4 / F3: one line per thing that has to be true for the address to work.
 * The state is spelled out in words next to an icon, so colour is never the only signal.
 */
export function HealthChecklist({ checks, now = Date.now(), label }: { checks: CheckItem[]; now?: number; label: string }) {
  return (
    <ol aria-label={label} className="space-y-2">
      {checks.map((c) => {
        const tone = STATE_TONE[c.state];
        return (
          <li key={c.key} className="flex items-start gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3">
            <span className={cn("mt-0.5", tone === "ok" && "text-ok", tone === "bad" && "text-bad", tone === "info" && "text-info", tone === "neutral" && "text-muted")}>
              <ToneIcon tone={tone} spin={c.state === "pending"} className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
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
