import { Check, DatabaseZap, MonitorSmartphone, Waypoints, X } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { S } from "../strings";
import { cn } from "./cn";
import type { Tone } from "./primitives";

const DOT_TONE: Record<Tone, string> = { ok: "text-ok", warn: "text-warn", bad: "text-bad", info: "text-info", neutral: "text-muted" };

/** A small coloured dot; `live` adds a soft pulse for things that are still happening. Always paired with text. */
export function StatusDot({ tone, live = false, className }: { tone: Tone; live?: boolean; className?: string }) {
  return <span aria-hidden className={cn("dot", live && "dot-live", DOT_TONE[tone], className)} />;
}

function hashHue(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 6;
}

/** Rounded tile with the first letter of an app, in one of six calm hues picked from its name. Decorative. */
export function Monogram({ name, seed, className }: { name: string; seed?: string; className?: string }) {
  const letter = (name.trim()[0] ?? "?").toUpperCase();
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center rounded-2xl font-serif text-xl font-semibold", `hue-${hashHue(seed ?? name)}`, className ?? "size-12")}>
      {letter}
    </span>
  );
}

/** Lets long hostnames wrap after their dots instead of in the middle of a word. */
export function softBreaks(text: string): ReactNode {
  // Flat text nodes with <wbr> between them, so the element's own text still reads as one string.
  const parts = text.split(".");
  return parts.map((p, i) => (
    <Fragment key={i}>
      {i < parts.length - 1 ? `${p}.` : p}
      {i < parts.length - 1 ? <wbr /> : null}
    </Fragment>
  ));
}

export type PathState = "flowing" | "waiting" | "blocked" | "paused" | "idle";

/**
 * The request path, drawn: visitors -> your address (the relay) -> Convex. Wires flow while traffic can pass,
 * slow down while something is being set up, and show a cross where the connection is blocked. Pure HTML/CSS;
 * every moving part is decorative and stops under reduced motion. The whole figure has one text alternative.
 */
export function RequestPath({
  state = "flowing",
  labels = [S.layout.path.visitors, S.layout.path.relay, S.layout.path.convex],
  details,
  blockedAt = 0,
  onHero = false,
  compact = false,
  label,
  className,
}: {
  state?: PathState;
  labels?: [string, string, string];
  details?: [ReactNode?, ReactNode?, ReactNode?];
  /** Which wire is cut when `state` is "blocked": 0 = visitor -> relay, 1 = relay -> Convex. */
  blockedAt?: 0 | 1;
  onHero?: boolean;
  compact?: boolean;
  label?: string;
  className?: string;
}) {
  const icons = [MonitorSmartphone, Waypoints, DatabaseZap];
  const nodeTile = onHero ? "hero-tile text-hero-ink" : "border border-line bg-surface text-primary shadow-card";
  const middleTile = onHero ? "bg-hero-ink text-[var(--hero-from)]" : "bg-primary text-on-primary shadow-card";
  const wireTone = (i: 0 | 1) => {
    if (state === "blocked" && i === blockedAt) return "text-bad";
    if (state === "paused" || state === "idle") return onHero ? "text-hero-muted" : "text-line-strong";
    if (state === "waiting") return onHero ? "text-hero-muted" : "text-info";
    return onHero ? "text-hero-ink" : "text-primary";
  };
  const wire = (i: 0 | 1) => {
    const cut = state === "blocked" && i === blockedAt;
    const moving = state === "flowing" || (state === "waiting" && i === 0);
    return (
      <div className={cn("relative flex flex-1 items-center self-start", compact ? "mt-5" : "mt-6 sm:mt-7")}>
        <span className={cn("wire", wireTone(i), cut ? "wire-solid" : state === "flowing" ? "wire-flow" : state === "waiting" ? "wire-slow" : "wire-solid")}>
          {moving && !cut ? (
            <>
              <span className="packet" />
              {state === "flowing" ? <span className="packet packet-2" /> : null}
            </>
          ) : null}
        </span>
        {cut ? (
          <span className="absolute top-1/2 left-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-bad text-canvas">
            <X className="size-4" strokeWidth={3} />
          </span>
        ) : null}
      </div>
    );
  };
  const node = (i: 0 | 1 | 2) => {
    const Icon = icons[i]!;
    return (
      <div className={cn("flex min-w-0 flex-col items-center text-center", compact ? "w-[4.25rem]" : "w-[4.5rem] sm:w-32")}>
        <span className={cn("relative flex items-center justify-center rounded-2xl", compact ? "size-10" : "size-12 sm:size-14", i === 1 ? middleTile : nodeTile)}>
          <Icon className={compact ? "size-5" : "size-6"} />
          {i === 2 && state === "flowing" ? (
            <span className={cn("absolute -right-1 -bottom-1 flex size-5 items-center justify-center rounded-full", onHero ? "bg-hero-ink text-[var(--hero-from)]" : "bg-ok text-canvas")}>
              <Check className="size-3.5" strokeWidth={3} />
            </span>
          ) : null}
        </span>
        <span className={cn("mt-2 text-xs leading-tight font-semibold", onHero ? "text-hero-ink" : "text-ink")}>{labels[i]}</span>
        {details?.[i] ? <span className={cn("mt-0.5 w-full text-[0.7rem] leading-tight break-words", onHero ? "text-hero-muted" : "text-muted")}>{typeof details[i] === "string" ? softBreaks(details[i] as string) : details[i]}</span> : null}
      </div>
    );
  };
  return (
    <div role="img" aria-label={label ?? S.layout.path.label(labels)} className={cn("flex w-full items-start", className)}>
      {node(0)}
      {wire(0)}
      {node(1)}
      {wire(1)}
      {node(2)}
    </div>
  );
}

/** Circular progress (x of y). The numbers are also given as text for assistive tech. */
export function ProgressRing({ value, total, size = 56, label, tone = "primary", children }: { value: number; total: number; size?: number; label: string; tone?: "primary" | "ok" | "warn" | "bad" | "onHero"; children?: ReactNode }) {
  const r = 22;
  const c = 2 * Math.PI * r;
  const pct = total === 0 ? 0 : Math.min(1, value / total);
  const stroke = { primary: "var(--primary)", ok: "var(--ok)", warn: "var(--warn)", bad: "var(--bad)", onHero: "var(--hero-ink)" }[tone];
  const track = tone === "onHero" ? "var(--hero-line)" : "var(--line)";
  return (
    <span role="img" aria-label={label} className="relative inline-flex shrink-0 items-center justify-center">
      <svg viewBox="0 0 56 56" width={size} height={size} aria-hidden className="-rotate-90">
        <circle cx="28" cy="28" r={r} fill="none" stroke={track} strokeWidth="5" />
        {pct > 0 ? <circle cx="28" cy="28" r={r} fill="none" stroke={stroke} strokeWidth="5" strokeLinecap="round" strokeDasharray={`${c * pct} ${c}`} className="transition-[stroke-dasharray] duration-700" /> : null}
      </svg>
      <span aria-hidden className="absolute inset-0 flex items-center justify-center text-sm font-bold">{children ?? `${value}/${total}`}</span>
    </span>
  );
}

/**
 * Numbered step indicator. Done steps show a tick, the current one is highlighted. When `onStep` is given the
 * steps are buttons (free navigation, as in the guide); otherwise they are a read-only list.
 */
export function Stepper({ steps, current, onStep, label, className }: { steps: readonly string[]; current: number; onStep?: (i: number) => void; label: string; className?: string }) {
  return (
    <ol aria-label={label} className={cn("flex items-start", className)}>
      {steps.map((name, i) => {
        const done = i < current;
        const active = i === current;
        const bubble = (
          <>
            <span
              aria-hidden
              className={cn(
                "relative z-10 flex size-8 shrink-0 items-center justify-center rounded-full border-2 text-sm font-bold transition-colors",
                done && "border-primary bg-primary text-on-primary",
                active && "border-primary bg-surface text-primary shadow-[0_0_0_4px_var(--primary-soft)]",
                !done && !active && "border-line-strong bg-surface text-muted",
              )}
            >
              {done ? <Check className="size-4" strokeWidth={3} /> : i + 1}
            </span>
            <span className={cn("mt-1.5 block text-center text-xs leading-tight", active ? "font-semibold text-ink" : "text-muted max-sm:sr-only")}>{name}</span>
          </>
        );
        return (
          <li key={name} aria-current={active ? "step" : undefined} className="relative flex flex-1 flex-col items-center">
            {i > 0 ? <span aria-hidden className={cn("absolute top-4 right-1/2 h-0.5 w-full -translate-y-1/2", i <= current ? "bg-primary" : "bg-line")} /> : null}
            {onStep ? (
              <button type="button" onClick={() => onStep(i)} className="flex min-h-11 w-full flex-col items-center rounded-xl px-1">
                {bubble}
                {done ? <span className="sr-only"> ({S.common.done.toLowerCase()})</span> : null}
              </button>
            ) : (
              <div className="flex w-full flex-col items-center px-1">
                {bubble}
                <span className="sr-only">{done ? ` (${S.common.done.toLowerCase()})` : ""}</span>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** A big friendly tick with a short confetti burst (decorative; nothing moves under reduced motion). */
export function Celebration({ title, body, children }: { title: string; body?: ReactNode; children?: ReactNode }) {
  return (
    <div className="relative overflow-hidden rounded-3xl border border-ok/30 bg-ok-bg px-5 py-7 text-center">
      <div className="confetti" aria-hidden>
        {Array.from({ length: 16 }, (_, i) => <i key={i} />)}
      </div>
      <span aria-hidden className="anim-bounce relative mx-auto flex size-16 items-center justify-center rounded-full bg-ok text-canvas shadow-card">
        <svg viewBox="0 0 24 24" className="size-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12.5l4.5 4.5L19 7.5" className="draw-check" />
        </svg>
      </span>
      <p className="relative mt-4 font-serif text-2xl font-semibold text-ink">{title}</p>
      {body ? <div className="relative mx-auto mt-1.5 max-w-md text-sm text-ink/85">{body}</div> : null}
      {children ? <div className="relative mt-4">{children}</div> : null}
    </div>
  );
}

/** Page title block shared by every section. */
export function PageHeader({ eyebrow, title, subtitle, actions, icon }: { eyebrow?: string; title: string; subtitle?: ReactNode; actions?: ReactNode; icon?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div className="flex min-w-0 items-start gap-4">
        {icon ? <span aria-hidden className="mt-1 hidden size-12 shrink-0 items-center justify-center rounded-2xl bg-primary-soft text-primary sm:flex">{icon}</span> : null}
        <div className="min-w-0">
          {eyebrow ? <p className="text-xs font-bold tracking-[0.14em] text-accent uppercase">{eyebrow}</p> : null}
          <h1 className="text-3xl sm:text-4xl" tabIndex={-1} data-section-heading>{title}</h1>
          {subtitle ? <p className="mt-1.5 max-w-2xl text-muted">{subtitle}</p> : null}
        </div>
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

/** A titled card section with an optional icon tile and actions on the right. */
export function SectionCard({ id, icon, title, help, actions, children, className, level = 2 }: { id: string; icon?: ReactNode; title: string; help?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; level?: 2 | 3 }) {
  const H = level === 2 ? "h2" : "h3";
  return (
    <section aria-labelledby={id} className={cn("rounded-(--radius-card) border border-line bg-surface p-5 shadow-card sm:p-6", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {icon ? <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">{icon}</span> : null}
          <div className="min-w-0">
            <H id={id} className={level === 2 ? "text-2xl" : "text-xl"}>{title}</H>
            {help ? <p className="mt-0.5 text-sm text-muted">{help}</p> : null}
          </div>
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      {children ? <div className="mt-5">{children}</div> : null}
    </section>
  );
}

/** Disclosure for the "nerdy bits": native <details> (keyboard and screen-reader friendly), styled. */
export function MoreDetails({ summary, children, className, defaultOpen }: { summary: ReactNode; children: ReactNode; className?: string; defaultOpen?: boolean }) {
  return (
    <details className={cn("group rounded-2xl border border-line bg-surface", className)} open={defaultOpen}>
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 rounded-2xl px-4 py-2.5 text-sm font-semibold">
        <svg aria-hidden viewBox="0 0 16 16" className="chev size-4 shrink-0 text-muted" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 3.5L10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className="min-w-0 flex-1">{summary}</span>
      </summary>
      <div className="px-4 pt-1 pb-4 text-sm">{children}</div>
    </details>
  );
}
