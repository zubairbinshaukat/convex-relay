import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useState } from "react";
import { AuthProvider, useAuth } from "./features/auth/AuthContext";
import { LoginScreen } from "./features/auth/LoginScreen";
import { Dashboard } from "./features/shell/Dashboard";
import { S } from "./strings";
import { Spinner } from "./ui/primitives";
import { ToastProvider } from "./ui/Toast";

// First-time setup (and its QR-code library) is only ever needed once, so it loads on demand.
const SetupWizard = lazy(() => import("./features/auth/SetupWizard").then((m) => ({ default: m.SetupWizard })));

function Gate() {
  const { state } = useAuth();
  // Keep the address bar honest: /setup while setting up, / otherwise (the server serves index.html for both).
  useEffect(() => {
    const want = state.phase === "setup" ? "/setup" : state.phase === "loading" ? null : "/";
    if (want && window.location.pathname !== want) window.history.replaceState(null, "", want + window.location.hash);
  }, [state.phase]);

  if (state.phase === "loading") {
    return (
      <div className="flex min-h-dvh items-center justify-center" role="status">
        <Spinner label={S.auth.loading} />
      </div>
    );
  }
  if (state.phase === "setup") {
    return (
      <Suspense fallback={<div className="flex min-h-dvh items-center justify-center"><Spinner label={S.auth.loading} /></div>}>
        <SetupWizard />
      </Suspense>
    );
  }
  if (state.phase === "login") return <LoginScreen />;
  return <Dashboard />;
}

function OfflineBanner() {
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  if (!offline) return null;
  return (
    <div role="status" className="fixed inset-x-0 top-0 z-[90] bg-warn-bg px-4 py-2 text-center text-sm font-semibold text-warn">
      {S.layout.offline}
    </div>
  );
}

export function App({ client }: { client: QueryClient }) {
  return (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthProvider>
          <OfflineBanner />
          <Gate />
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}

