import "@fontsource-variable/fraunces";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createQueryClient } from "./api/queries";
import { App } from "./App";
import { initTheme } from "./lib/theme";
import "./styles.css";

async function boot() {
  // The mock is only bundled when the app is started with VITE_MOCK=1 (dev and e2e). Production builds drop this branch.
  if (import.meta.env.VITE_MOCK === "1") {
    const { installMock } = await import("./mock/install");
    installMock();
  }
  initTheme();
  const root = document.getElementById("root");
  if (!root) throw new Error("#root missing");
  createRoot(root).render(
    <StrictMode>
      <App client={createQueryClient()} />
    </StrictMode>,
  );
}

void boot();
