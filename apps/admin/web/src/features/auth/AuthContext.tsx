import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { isUnauthenticated, onUnauthenticated } from "../../api/client";
import { api } from "../../api/endpoints";

export type AuthState =
  | { phase: "loading" }
  | { phase: "setup" }
  | { phase: "login"; reason: "fresh" | "expired" | "setup_done" | "logged_out"; username?: string }
  | { phase: "authed"; username: string };

interface AuthApi {
  state: AuthState;
  loggedIn: (username: string) => void;
  loggedOut: () => Promise<void>;
  setupFinished: (username: string) => void;
  /** Re-check the server (used when setup was completed elsewhere). */
  refresh: () => Promise<void>;
}

const Ctx = createContext<AuthApi | null>(null);
export function useAuth(): AuthApi {
  const value = useContext(Ctx);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}

/**
 * Owns the three-way gate: first-time setup, login, or the dashboard. A 401 from any protected call (E19)
 * drops back to login and clears every cached query, so no data is ever shown without a valid session.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<AuthState>({ phase: "loading" });

  const refresh = useCallback(async () => {
    try {
      const [status, me] = await Promise.allSettled([api.auth.status(), api.me()]);
      if (me.status === "fulfilled") return setState({ phase: "authed", username: me.value.username });
      if (status.status === "fulfilled" && status.value.setupRequired) return setState({ phase: "setup" });
      setState({ phase: "login", reason: "fresh" });
    } catch {
      setState({ phase: "login", reason: "fresh" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(
    () =>
      onUnauthenticated(() => {
        qc.clear();
        setState((current) => (current.phase === "authed" ? { phase: "login", reason: "expired" } : current));
      }),
    [qc],
  );

  const value = useMemo<AuthApi>(
    () => ({
      state,
      refresh,
      loggedIn: (username) => {
        qc.clear();
        setState({ phase: "authed", username });
      },
      loggedOut: async () => {
        try {
          await api.auth.logout();
        } catch (error) {
          if (!isUnauthenticated(error)) {
            /* even if the call failed, drop the local view; the cookie expires on its own */
          }
        }
        qc.clear();
        setState({ phase: "login", reason: "logged_out" });
      },
      setupFinished: (username) => setState({ phase: "login", reason: "setup_done", username }),
    }),
    [state, qc, refresh],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
