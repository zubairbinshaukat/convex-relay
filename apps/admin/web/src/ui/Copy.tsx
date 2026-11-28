import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "../lib/clipboard";
import { S } from "../strings";
import { Button, type ButtonVariant } from "./Button";
import { cn } from "./cn";
import { useToast } from "./Toast";

/** Copy button: Clipboard API with a fallback, a success toast, and a text change for screen readers. */
export function CopyButton({
  text,
  label = S.common.copy,
  className,
  size = "sm",
  variant = "secondary",
  ariaLabel,
  icon,
  disabled,
}: {
  text: string;
  label?: string;
  className?: string;
  size?: "sm" | "md";
  variant?: ButtonVariant;
  /** Replaces the default "<label>: <text>" name (for long texts or secrets that should not be read out). */
  ariaLabel?: string;
  icon?: ReactNode;
  disabled?: boolean;
}) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      disabled={disabled}
      aria-label={ariaLabel !== undefined ? (done ? `${ariaLabel}: ${S.common.copied}` : ariaLabel) : `${label}: ${text.length > 60 ? `${text.slice(0, 60)}…` : text}`}
      icon={done ? <Check aria-hidden className="size-4" /> : (icon ?? <Copy aria-hidden className="size-4" />)}
      onClick={async () => {
        const ok = await copyText(text);
        if (ok) {
          setDone(true);
          toast({ title: S.common.copied });
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setDone(false), 1800);
        } else {
          toast({ tone: "bad", title: S.common.copyFailed });
        }
      }}
    >
      {done ? S.common.copied : label}
    </Button>
  );
}

/** A labelled, selectable value (address, env line) with a copy button. Wraps on small screens. */
export function CopyBlock({ label, value, hint, mono = true, className, copyAriaLabel }: { label: string; value: string; hint?: string; mono?: boolean; className?: string; copyAriaLabel?: string }) {
  return (
    <div className={cn("rounded-2xl border border-line bg-surface-2/60 p-3.5", className)}>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <p className="text-sm font-semibold">{label}</p>
        <CopyButton text={value} label={S.common.copy} {...(copyAriaLabel !== undefined ? { ariaLabel: copyAriaLabel } : {})} />
      </div>
      <pre className={cn("overflow-x-auto rounded-lg bg-canvas px-3 py-2 text-sm break-all whitespace-pre-wrap select-all", mono && "font-mono")} tabIndex={0} aria-label={label}>
        {value}
      </pre>
      {hint ? <p className="mt-1.5 text-sm text-muted">{hint}</p> : null}
    </div>
  );
}
