import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, vi } from "vitest";
import { createQueryClient } from "../src/api/queries";
import { App } from "../src/App";
import { dismissReminder } from "../src/lib/reminders";
import { createMockServer, DEMO, type MockServer, type Scenario } from "../src/mock/server";

export interface Harness {
  server: MockServer;
  user: ReturnType<typeof userEvent.setup>;
}

/** Mounts the whole app against the in-repo mock API (no network, no timers: latency 0). */
export function mountApp(scenario: Scenario = "demo", opts: { loggedIn?: boolean; certSeconds?: number } = {}): Harness {
  dismissReminder(); // the E15 reminder is app-wide state; do not leak it into the next test
  const server = createMockServer({ scenario, latency: 0, certSeconds: opts.certSeconds ?? 12 });
  if (opts.loggedIn) server.state.session = true;
  vi.stubGlobal("fetch", server.fetch);
  const user = userEvent.setup();
  render(<App client={createQueryClient()} />);
  return { server, user };
}

export async function loginAsDemo(user: Harness["user"]) {
  await user.type(await screen.findByLabelText("Username"), DEMO.username);
  await user.type(screen.getByLabelText("Password"), DEMO.password);
  await user.type(screen.getByLabelText(/6-digit code/), DEMO.code);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument());
}

