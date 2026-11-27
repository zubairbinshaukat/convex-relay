import { useSyncExternalStore } from "react";
import type { DnsReminderRecord } from "../api/types";

/**
 * E15: the records to remove at the DNS provider after an external address was deleted. They live outside the
 * screens that delete things, because deleting makes those screens go away (the route no longer exists); a host
 * that is always mounted (`ReminderHost`) shows them.
 */
let current: DnsReminderRecord[] | null = null;
const listeners = new Set<() => void>();

export function showReminder(records: DnsReminderRecord[]): void {
  current = records;
  listeners.forEach((l) => l());
}

export function dismissReminder(): void {
  current = null;
  listeners.forEach((l) => l());
}

export function useReminder(): DnsReminderRecord[] | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
}
