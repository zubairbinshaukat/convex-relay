import { X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { S } from "../strings";
import { IconButton } from "./Button";
import { cn } from "./cn";

/**
 * Accessible modal dialog / side drawer, written without a library so it needs no injected <style>
 * (the app ships a strict CSP). Traps focus, closes on Esc and on backdrop click, makes everything
 * else `inert` while open, and restores focus to the opener on close. Stacked dialogs (a confirm on
 * top of a drawer) work: only the topmost handles Esc/Tab.
 */
const stack: symbol[] = [];

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  /** `drawer`: side sheet on desktop, full-screen on phones. `modal`: centred card (bottom sheet on phones). */
  variant?: "modal" | "drawer";
  size?: "sm" | "md" | "wide" | "lg";
  footer?: ReactNode;
  children: ReactNode;
  /** Set false for dialogs that must be answered explicitly. */
  dismissible?: boolean;
  /** Extra header content next to the title (e.g. a status badge). */
  headerExtra?: ReactNode;
}

export function Dialog({ open, onClose, title, description, variant = "modal", size = "md", footer, children, dismissible = true, headerExtra }: DialogProps) {
  const titleId = useId();
  const descId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const dismissRef = useRef(dismissible);
  dismissRef.current = dismissible;

  useEffect(() => {
    if (!open) return;
    const token = Symbol("dialog");
    stack.push(token);
    const opener = document.activeElement as HTMLElement | null;
    document.body.classList.add("modal-open");

    // Everything else on the page becomes inert (also hides it from screen readers).
    const container = panel.current?.closest("[data-dialog-root]") as HTMLElement | null;
    const inerted: HTMLElement[] = [];
    for (const el of Array.from(document.body.children)) {
      if (el === container || !(el instanceof HTMLElement) || el.hasAttribute("data-keep-live") || el.hasAttribute("inert")) continue;
      el.setAttribute("inert", "");
      inerted.push(el);
    }

    const first = panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current?.querySelector<HTMLElement>(FOCUSABLE) ?? panel.current;
    first?.focus({ preventScroll: true });

    const onKey = (event: KeyboardEvent) => {
      if (stack[stack.length - 1] !== token) return;
      if (event.key === "Escape" && dismissRef.current) {
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel.current) return;
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (items.length === 0) {
        event.preventDefault();
        panel.current.focus();
        return;
      }
      const firstEl = items[0]!;
      const lastEl = items[items.length - 1]!;
      if (event.shiftKey && (document.activeElement === firstEl || document.activeElement === panel.current)) {
        event.preventDefault();
        lastEl.focus();
      } else if (!event.shiftKey && document.activeElement === lastEl) {
        event.preventDefault();
        firstEl.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);

    return () => {
      document.removeEventListener("keydown", onKey, true);
      stack.splice(stack.indexOf(token), 1);
      inerted.forEach((el) => el.removeAttribute("inert"));
      if (stack.length === 0) document.body.classList.remove("modal-open");
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  // `wide`: the app sheets (add, details). 576 px on tablets, 672 px from 1024 px, 720 px from 1440 px; phones stay full width.
  const widths = { sm: "sm:max-w-md", md: "sm:max-w-xl", wide: "sm:max-w-xl lg:max-w-[42rem] min-[90rem]:max-w-[45rem]", lg: "sm:max-w-3xl" } as const;
  const isDrawer = variant === "drawer";

  return createPortal(
    <div data-dialog-root className={cn("fixed inset-0 z-50 flex", isDrawer ? "items-stretch justify-end" : "items-end justify-center sm:items-center")}>
      <div
        className="anim-fade absolute inset-0 bg-(--overlay)"
        aria-hidden
        onMouseDown={() => dismissible && onClose()}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        className={cn(
          "relative flex w-full flex-col bg-canvas text-ink shadow-card outline-none",
          isDrawer
            ? cn("anim-drawer h-dvh max-sm:anim-sheet sm:border-l sm:border-line", widths[size])
            : cn("anim-sheet max-h-[92dvh] rounded-t-3xl border border-line sm:anim-pop sm:rounded-3xl", widths[size]),
        )}
      >
        <header className="flex items-start gap-3 border-b border-line px-5 pt-4 pb-3 sm:px-6">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-xl break-words">{title}</h2>
            {description ? (
              <p id={descId} className="mt-1 text-sm text-muted">
                {description}
              </p>
            ) : null}
            {headerExtra}
          </div>
          <IconButton label={S.common.close} onClick={onClose} icon={<X aria-hidden className="size-5" />} className="-mr-2" />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
        {footer ? <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line bg-surface px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}

