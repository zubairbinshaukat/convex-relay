import { X } from "lucide-react";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { S } from "../strings";
import { cn } from "./cn";
import { ToneIcon, type Tone } from "./primitives";

interface ToastItem {
  id: number;
  tone: Tone;
  title: string;
  description?: string | undefined;
}

type Notify = (toast: { tone?: Tone; title: string; description?: string }) => void;
const Ctx = createContext<Notify>(() => undefined);
export const useToast = (): Notify => useContext(Ctx);

/** Toasts render in a polite live region that is never made inert, so screen readers hear them even over a dialog. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const counter = useRef(0);

  const dismiss = useCallback((id: number) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const notify = useCallback<Notify>(
    ({ tone = "ok", title, description }) => {
      const id = ++counter.current;
      setItems((list) => [...list.slice(-3), { id, tone, title, description }]);
      window.setTimeout(() => dismiss(id), tone === "bad" ? 9000 : 5000);
    },
    [dismiss],
  );
  const value = useMemo(() => notify, [notify]);

  return (
    <Ctx.Provider value={value}>
      {children}
      {createPortal(
        <div
          data-keep-live
          role="region"
          aria-label="Notifications"
          aria-live="polite"
          className="pointer-events-none fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-[60] flex flex-col items-center gap-2 px-4 md:bottom-6 md:items-end md:px-6"
        >
          {items.map((t) => (
            <div
              key={t.id}
              className={cn(
                "anim-pop pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-2xl border border-line bg-surface p-3.5 text-sm shadow-card",
                t.tone === "bad" && "border-bad",
              )}
            >
              <span className={cn("mt-0.5", t.tone === "ok" && "text-ok", t.tone === "bad" && "text-bad", t.tone === "warn" && "text-warn", (t.tone === "info" || t.tone === "neutral") && "text-info")}>
                <ToneIcon tone={t.tone} className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{t.title}</p>
                {t.description ? <p className="mt-0.5 text-muted">{t.description}</p> : null}
              </div>
              <button type="button" onClick={() => dismiss(t.id)} aria-label={S.common.close} className="-m-2 inline-flex size-11 items-center justify-center rounded-xl text-muted hover:bg-surface-2">
                <X aria-hidden className="size-4" />
              </button>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </Ctx.Provider>
  );
}
