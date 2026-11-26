import { FlaskConical } from "lucide-react";
import { useState } from "react";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";

/**
 * Only rendered when the app runs against the in-browser mock (VITE_MOCK=1). Lets a reviewer trigger the
 * awkward situations (conflicts, expired session, ECH switched back on) without a real backend.
 */
export function MockTools({ onChange }: { onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const m = S.layout.mock;
  const run = (fn: () => void) => () => {
    fn();
    setOpen(false);
    onChange();
  };
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed right-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-40 inline-flex min-h-11 items-center gap-2 rounded-full border border-line-strong bg-surface px-3.5 text-xs font-semibold shadow-card md:right-5 md:bottom-5"
      >
        <FlaskConical aria-hidden className="size-4" />
        {m.button}
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title={m.title} description={m.intro} size="sm">
        <div className="flex flex-col gap-2">
          <Button onClick={run(() => window.__mock?.touchRoute())}>{m.conflict}</Button>
          <Button onClick={run(() => window.__mock?.expireSession())}>{m.expire}</Button>
          <Button onClick={run(() => window.__mock?.turnEchOn("example.com"))}>{m.ech}</Button>
          <Button onClick={run(() => window.__mock?.verifyAllRecords())}>{m.dns}</Button>
          <Button variant="danger" onClick={() => { window.__mock?.reset(); window.location.hash = "#routes"; window.location.reload(); }}>{m.reset}</Button>
        </div>
      </Dialog>
    </>
  );
}

