import { createMockServer, DEMO, type MockServer, type Scenario } from "./server";

declare global {
  interface Window {
    __mock?: MockServer["controls"] & { demo: typeof DEMO; server: MockServer };
  }
}

export const isMockEnabled = (): boolean => import.meta.env.VITE_MOCK === "1";

/**
 * Replaces `window.fetch` for `/api` calls with the in-browser mock. Only ever called when the app was
 * started with VITE_MOCK=1; the real build never imports this module (see main.tsx).
 * Query string knobs: ?scenario=demo|setup|fresh, ?cert=<seconds>, ?latency=<ms>, ?reset=1.
 */
export function installMock(): MockServer {
  const params = new URLSearchParams(window.location.search);
  const scenario = (params.get("scenario") as Scenario | null) ?? "demo";
  const storage = (() => {
    try {
      return window.sessionStorage;
    } catch {
      return undefined;
    }
  })();
  if (params.get("reset") === "1" || params.has("scenario")) {
    try {
      storage?.removeItem("relay.mock.state");
    } catch {
      /* ignore */
    }
  }
  const server = createMockServer({
    scenario,
    storage,
    latency: params.has("latency") ? Number(params.get("latency")) : 180,
    certSeconds: params.has("cert") ? Number(params.get("cert")) : 12,
  });
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(url, window.location.href).pathname.startsWith("/api") ? server.fetch(input, init) : realFetch(input, init);
  };
  window.__mock = { ...server.controls, demo: DEMO, server };
  // eslint-disable-next-line no-console
  console.info(
    "[mock] Running against the in-browser mock API. Log in with user %s, password %s, code %s.",
    DEMO.username,
    DEMO.password,
    DEMO.code,
  );
  return server;
}
