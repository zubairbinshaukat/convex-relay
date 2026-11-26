import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { loginAsDemo, mountApp } from "./helpers";

describe("waiting routes move on only through a check", () => {
  it("'Re-check now' promotes the whole address (main and .site route), not just the route that was opened", async () => {
    const { user, server } = mountApp("demo", { certSeconds: 0.3 });
    await loginAsDemo(user);
    const created = await fetch("/api/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domainId: "dom-main", name: "studio", target: "calm-otter-456", includeSite: true }),
    }).then((r) => r.json() as Promise<{ routes: { id: string }[] }>);
    const id = created.routes[0]!.id;
    window.location.hash = `#route/${id}`;
    const dialog = await screen.findByRole("dialog");
    // Opened before the certificate time passed: still waiting.
    expect((await within(dialog).findAllByText("Pending certificate", { exact: false })).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 400));
    await user.click(within(dialog).getByRole("button", { name: "Re-check now" }));
    await waitFor(() => expect(within(dialog).queryByText("Pending certificate", { exact: false })).not.toBeInTheDocument());
    // Both routes of the address were checked: the server never promotes a route by itself.
    expect(server.state.routes.filter((r) => r.hostname.startsWith("studio")).map((r) => r.status)).toEqual(["active", "active"]);
  });
});
