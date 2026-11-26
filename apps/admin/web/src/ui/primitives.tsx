import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle } from "lucide-react";
import { forwardRef, useId, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "./cn";

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

const TONE: Record<Tone, string> = {
  ok: "bg-ok-bg text-ok",
  warn: "bg-warn-bg text-warn",
  bad: "bg-bad-bg text-bad",
  info: "bg-info-bg text-info",
  neutral: "bg-neutral-bg text-neutral",
};

export function ToneIcon({ tone, className = "size-4", spin = false }: { tone: Tone; className?: string; spin?: boolean }) {
  const common = { "aria-hidden": true, className } as const;
  if (spin) return <Loader2 {...common} className={cn(className, "anim-spin")} />;
  if (tone === "ok") return <CheckCircle2 {...common} />;
  if (tone === "bad") return <XCircle {...common} />;
  if (tone === "warn") return <AlertTriangle {...common} />;
  return <Info {...common} />;
}

/** Small coloured pill. Colour is never the only signal: there is always an icon and a text label. */
export function Pill({ tone, children, icon, className }: { tone: Tone; children: ReactNode; icon?: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap", TONE[tone], className)}>
      {icon ?? <ToneIcon tone={tone} className="size-3.5" />}
      {children}
    </span>
  );
}

export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("rounded-(--radius-card) border border-line bg-surface shadow-card", className)} {...rest}>
      {children}
    </div>
  );
}

/** Banner with a role that matches its urgency (`alert` interrupts screen readers; `status` does not). */
export function Callout({
  tone = "info",
  title,
  children,
  actions,
  urgent = false,
  className,
}: {
  tone?: Tone;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  urgent?: boolean;
  className?: string;
}) {
  return (
    <div role={urgent ? "alert" : "status"} className={cn("flex gap-3 rounded-2xl border border-transparent p-4", TONE[tone], className)}>
      <ToneIcon tone={tone} className="mt-0.5 size-5 shrink-0" />
      <div className="min-w-0 flex-1 text-sm">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className={cn(title && "mt-1", "text-ink/90 [&_a]:underline")}>{children}</div> : null}
        {actions ? <div className="mt-3 flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("skeleton h-4 w-full", className)} />;
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted" role="status">
      <Loader2 aria-hidden className="size-4 anim-spin" />
      {label}
    </span>
  );
}

export function EmptyState({ icon, title, body, action }: { icon: ReactNode; title: string; body: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      <div aria-hidden className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-primary-soft text-primary">
        {icon}
      </div>
      <h3 className="text-xl">{title}</h3>
      <p className="mt-2 max-w-md text-sm text-muted">{body}</p>
      {action ? <div className="mt-6">{action}</div> : null}
    </div>
  );
}

// --- form fields -----------------------------------------------------------

const INPUT =
  "block min-h-11 w-full rounded-xl border border-line-strong bg-surface px-3.5 text-base text-ink placeholder:text-muted/70 focus-visible:border-primary aria-[invalid=true]:border-bad disabled:opacity-60";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={cn(INPUT, className)} {...rest} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, children, ...rest }, ref) {
  return (
    <select ref={ref} className={cn(INPUT, "pr-8", className)} {...rest}>
      {children}
    </select>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return <textarea ref={ref} className={cn(INPUT, "py-2.5", className)} {...rest} />;
});

/**
 * Label + control + hint + error, wired together with ids so screen readers announce all of it.
 * `children` is a render function receiving the aria props to spread on the control.
 */
export function Field({
  label,
  hint,
  error,
  optional,
  labelExtra,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  optional?: string;
  labelExtra?: ReactNode;
  className?: string;
  children: (props: { id: string; "aria-describedby": string | undefined; "aria-invalid": boolean | undefined }) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const described = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("space-y-1.5", className)}>
      <div className="flex items-center gap-2">
        <label htmlFor={id} className="text-sm font-semibold">
          {label}
          {optional ? <span className="ml-1.5 font-normal text-muted">({optional})</span> : null}
        </label>
        {labelExtra}
      </div>
      {children({ id, "aria-describedby": described, "aria-invalid": error ? true : undefined })}
      {hint ? (
        <p id={hintId} className="text-sm text-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="flex items-start gap-1.5 text-sm font-medium text-bad">
          <XCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

/** An on/off switch exposed as a real `role="switch"` button with a visible text state. */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
  busy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled || busy}
      onClick={() => onChange(!checked)}
      className="group inline-flex min-h-11 items-center gap-3 rounded-xl px-1 disabled:opacity-60"
    >
      <span
        aria-hidden
        className={cn("relative h-7 w-12 shrink-0 rounded-full border transition-colors", checked ? "border-primary bg-primary" : "border-line-strong bg-surface-2")}
      >
        <span className={cn("absolute top-0.5 left-0.5 size-5.5 rounded-full shadow transition-transform", checked ? "translate-x-5 bg-on-primary" : "bg-muted")} />
      </span>
      <span className="text-sm font-semibold">{busy ? <Loader2 aria-hidden className="size-4 anim-spin" /> : checked ? "On" : "Off"}</span>
    </button>
  );
}
