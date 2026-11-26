import { useSyncExternalStore } from "react";
import { readPref, writePref } from "./storage";

export type ThemePref = "system" | "light" | "dark";

export function applyTheme(pref: ThemePref): void {
  const root = document.documentElement;
  if (pref === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", pref);
}

function load(): ThemePref {
  const saved = readPref<string>("theme", "system");
  return saved === "light" || saved === "dark" ? saved : "system";
}

// A tiny shared store so the header toggle and the Settings picker always agree.
let current: ThemePref = load();
const listeners = new Set<() => void>();

export function setTheme(next: ThemePref): void {
  current = next;
  writePref("theme", next);
  applyTheme(next);
  listeners.forEach((l) => l());
}

export function initTheme(): void {
  current = load();
  applyTheme(current);
}

export function useTheme(): { theme: ThemePref; setTheme: (t: ThemePref) => void } {
  const theme = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
    () => current,
  );
  return { theme, setTheme };
}
