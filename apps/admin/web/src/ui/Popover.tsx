import * as RadixPopover from "@radix-ui/react-popover";
import { CircleHelp } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { S, type Glossary } from "../strings";
import { cn } from "./cn";

/**
 * Click/tap/keyboard popover (Radix handles focus, Esc and outside click). Mouse users also get it on hover.
 * Touch screens have no hover, which is why this is a popover and not a tooltip.
 */
export function InfoPopover({
  trigger,
  title,
  children,
  triggerClassName,
  label,
}: {
  trigger: ReactNode;
  title?: string;
  children: ReactNode;
  triggerClassName?: string;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  // A mouse hover opens the popover; the click that usually follows must not toggle it shut again.
  const hoverOpened = useRef(false);
  return (
    <RadixPopover.Root open={open} onOpenChange={setOpen}>
      <RadixPopover.Trigger
        aria-label={label}
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") {
            hoverOpened.current = true;
            setOpen(true);
          }
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") {
            hoverOpened.current = false;
            setOpen(false);
          }
        }}
        onClick={(e) => {
          if (hoverOpened.current) {
            hoverOpened.current = false;
            e.preventDefault();
          }
        }}
        className={cn("inline-flex items-center rounded-md", triggerClassName)}
      >
        {trigger}
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="anim-pop z-[70] max-w-[min(20rem,calc(100vw-1.5rem))] rounded-2xl border border-line bg-surface p-4 text-sm text-ink shadow-card"
        >
          {title ? <p className="mb-1 font-semibold">{title}</p> : null}
          <div className="text-muted [&_strong]:text-ink">{children}</div>
          <RadixPopover.Arrow className="fill-surface stroke-line" />
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}

/** Inline "What's this?" for a jargon term, using the shared glossary so wording is defined once. */
export function Jargon({ term, children }: { term: Glossary; children?: ReactNode }) {
  const entry = S.glossary[term];
  return (
    <span className="inline-flex items-baseline gap-1">
      {children}
      <InfoPopover
        label={`${S.common.whatsThis} ${entry.term}`}
        title={entry.title}
        triggerClassName="-m-3.5 min-h-11 min-w-11 justify-center p-3.5 text-primary hover:text-primary-hover"
        trigger={<CircleHelp aria-hidden className="size-4" />}
      >
        {entry.body}
      </InfoPopover>
    </span>
  );
}


