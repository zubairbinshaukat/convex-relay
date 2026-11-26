/**
 * Non-sensitive UI preferences and form drafts only (theme, last section, unsent drafts without secrets).
 * Never store tokens, passwords, codes or session data here. Every access is wrapped: storage can be
 * blocked (private windows, site-data settings) and the app must work without it.
 */
const PREFIX = "relay.";

export function readPref<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function writePref(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage unavailable: ignore */
  }
}

export function removePref(key: string): void {
  try {
    window.localStorage.removeItem(PREFIX + key);
  } catch {
    /* ignore */
  }
}
