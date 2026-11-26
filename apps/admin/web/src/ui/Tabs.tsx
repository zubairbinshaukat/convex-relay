import * as RadixTabs from "@radix-ui/react-tabs";
import type { ComponentPropsWithoutRef } from "react";
import { cn } from "./cn";

/** Keyboard-navigable tabs (arrow keys, Home/End) from Radix, styled with our tokens. */
export const Tabs = RadixTabs.Root;

/** `tiles`: the tabs wrap into a grid of large picker tiles (provider picker) instead of a segmented bar. */
export function TabList({ className, tiles = false, ...rest }: ComponentPropsWithoutRef<typeof RadixTabs.List> & { tiles?: boolean }) {
  return (
    <RadixTabs.List
      className={cn(
        tiles ? "grid grid-cols-2 gap-2 sm:grid-cols-3" : "flex gap-1 overflow-x-auto rounded-2xl border border-line bg-surface-2/60 p-1 [scrollbar-width:thin]",
        className,
      )}
      {...rest}
    />
  );
}

export function Tab({ className, tile = false, ...rest }: ComponentPropsWithoutRef<typeof RadixTabs.Trigger> & { tile?: boolean }) {
  return (
    <RadixTabs.Trigger
      className={cn(
        tile
          ? "flex min-h-16 items-center gap-2.5 rounded-2xl border border-line bg-surface px-3 py-2 text-left text-ink transition-[border-color,background-color,box-shadow] hover:border-line-strong data-[state=active]:border-primary data-[state=active]:bg-primary-soft data-[state=active]:shadow-[0_0_0_3px_var(--primary-soft)]"
          : "min-h-11 shrink-0 rounded-xl px-3.5 text-sm font-semibold text-muted transition-colors hover:text-ink data-[state=active]:bg-surface data-[state=active]:text-primary data-[state=active]:shadow-sm",
        className,
      )}
      {...rest}
    />
  );
}

export function TabPanel({ className, ...rest }: ComponentPropsWithoutRef<typeof RadixTabs.Content>) {
  return <RadixTabs.Content className={cn("mt-4 outline-none", className)} {...rest} />;
}
