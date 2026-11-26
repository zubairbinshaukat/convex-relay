import { Loader2 } from "lucide-react";
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "./cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "inverse";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-primary text-on-primary hover:bg-primary-hover border-transparent shadow-sm",
  secondary: "bg-surface text-ink border-line-strong hover:bg-surface-2",
  ghost: "bg-transparent text-primary border-transparent hover:bg-primary-soft",
  danger: "bg-bad text-canvas border-transparent hover:opacity-90",
  /** For use on the dark teal hero bands. */
  inverse: "bg-hero-ink text-[var(--hero-from)] border-transparent shadow-card hover:opacity-90",
};

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  loading?: boolean;
  icon?: ReactNode;
  size?: "md" | "sm";
}

/** Touch target is always at least 44 px tall (WCAG 2.5.5); `sm` only shrinks padding on wide screens. */
export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { variant = "secondary", loading = false, icon, size = "md", className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border px-4 text-sm font-semibold transition-[color,background-color,box-shadow,transform] active:scale-[0.98]",
        "disabled:cursor-not-allowed disabled:opacity-55",
        size === "sm" && "md:min-h-9 md:px-3",
        VARIANTS[variant],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 aria-hidden className="size-4 anim-spin" /> : icon}
      {children}
    </button>
  );
});

export const IconButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; icon: ReactNode }
>(function IconButton({ label, icon, className, type = "button", ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex size-11 shrink-0 items-center justify-center rounded-xl text-muted transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-50",
        className,
      )}
      {...rest}
    >
      {icon}
    </button>
  );
});

