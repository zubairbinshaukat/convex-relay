import * as RadixTabs from "@radix-ui/react-tabs";
import type { ComponentPropsWithoutRef } from "react";
import { cn } from "./cn";

/** Keyboard-navigable tabs (arrow keys, Home/End) from Radix, styled with our tokens. */
export const Tabs = RadixTabs.Root;

export function TabList({ className, ...rest }: ComponentPropsWithoutRef<typeof RadixTabs.List>) {
  return (
    <RadixTabs.List
      className={cn("flex gap-1 overflow-x-auto rounded-2xl border border-line bg-surface-2/60 p-1 [scrollbar-width:thin]", className)}
      {...rest}
    />
  );
}

export function Tab({ className, ...rest }: ComponentPropsWithoutRef<typeof RadixTabs.Trigger>) {
  return (
    <RadixTabs.Trigger
      className={cn(
        "min-h-11 shrink-0 rounded-xl px-3.5 text-sm font-semibold text-muted transition-colors hover:text-ink",
        "data-[state=active]:bg-surface data-[state=active]:text-primary data-[state=active]:shadow-sm",
        className,
      )}
      {...rest}
    />
  );
}

export function TabPanel({ className, ...rest }: ComponentPropsWithoutRef<typeof RadixTabs.Content>) {
  return <RadixTabs.Content className={cn("mt-4 outline-none", className)} {...rest} />;
}
