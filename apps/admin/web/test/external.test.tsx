import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MockServer } from "../src/mock/server";
import { loginAsDemo, mountApp } from "./helpers";

/*
 * Mode B in the dashboard: the external domains list with its host zone checklist, the Add flow, creating an app on an
 * external domain, the records card of its page, the 24 hour reminder (E9) and the delete reminder (E15). Everything
 * runs against the mock server, whose answers are built from the shared schemas.
 */

const json = { "content-type": "application/json" };

async function post(path: string, body: unknown) {
  const res = await fetch(path, { method: "POST", headers: json, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** An external domain on the ready host zone (example.com) with one app, through the API like the dashboard does. */
async function externalApp(server: MockServer, name = "booking") {
  const zone = server.state.zones.find((z) => z.name === "example.com")!;
  const domain = (await post("/api/external-domains", { name: "myapp.dev", hostZoneId: zone.id })).body["domain"];
  const created = await post("/api/deployments", { domainId: domain.id, name, target: "happy-animal-123", includeSite: false });
  const route = server.state.routes.find((r) => r.hostname === `${name}.proxy.myapp.dev`)!;
  return { domain, route, created };
}

describe("external domains list and host zone checklist (F4)", () => {
  it("lists the external domain with its host zone and checks the host zone on demand, with the exact steps", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    const card = (await screen.findByRole("heading", { name: "quizapp.example.org" })).closest("div[aria-label]") as HTMLElement;
    expect(within(card).getByText(/No apps yet · Host zone: example\.com/)).toBeInTheDocument();
    // nothing is read from Cloudflare until it is asked for
    expect(within(card).getByText(/Not checked yet/)).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Check the setup" }));
    expect(await within(card).findByText("The host zone is ready")).toBeInTheDocument();
    const items = within(card).getAllByRole("listitem").filter((li) => li.hasAttribute("data-state"));
    expect(items.map((li) => li.getAttribute("data-state"))).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"]);
    await user.click(within(card).getByText("Show the exact steps and values"));
    expect(within(card).getByText("100::")).toBeInTheDocument();
    expect(within(card).getAllByText("*.proxy.quizapp.example.org/*").length).toBeGreaterThan(1); // the route status and the step
    expect(within(card).getAllByRole("button", { name: /^Copy/ }).length).toBeGreaterThan(5);
  });

  it("adds a domain on a host zone that is not set up and shows every open item with its plain-language fix", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Connect your own domain" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Your domain/), "shop-example.dev");
    await user.selectOptions(within(dialog).getByLabelText(/^Host zone/), "example.net");
    await user.click(within(dialog).getByRole("button", { name: "Add domain" }));
    expect(await within(dialog).findByText("shop-example.dev added")).toBeInTheDocument();
    expect(server.state.external.map((d) => d.name)).toContain("shop-example.dev");

    expect(await within(dialog).findByText("The host zone needs setup")).toBeInTheDocument();
    const open = within(dialog).getAllByRole("listitem").filter((li) => ["fail", "warn", "unknown"].includes(li.getAttribute("data-state") ?? ""));
    expect(open.length).toBeGreaterThanOrEqual(4);
    expect(within(dialog).getByText(/press Enable\. Cloudflare asks for payment details/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Press Turn off ECH for example\.net/)).toBeInTheDocument();
    // the owner, not the admin, does the one-time setup: the README step is named for each open item
    expect(within(dialog).getAllByText(/external-domains-step-\d/).length).toBeGreaterThan(0);
  });

  it("explains each invalid domain before sending it, including why the bare domain cannot be an address", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Connect your own domain" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/cannot be an app address/)).toBeInTheDocument();
    const name = within(dialog).getByLabelText(/^Your domain/);
    await user.type(name, "com");
    expect(await within(dialog).findByText(/That is not a domain name/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Add domain" })).toBeDisabled();
    await user.clear(name);
    await user.type(name, "www.example.com"); // inside the host zone example.com
    expect(await within(dialog).findByText(/inside your host zone/)).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, "fine-example.dev");
    expect(within(dialog).getByRole("button", { name: "Add domain" })).toBeEnabled();
    await user.type(within(dialog).getByLabelText(/^Address base/), "proxy.elsewhere.dev");
    expect(await within(dialog).findByText(/must be your domain or a name inside it/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Add domain" })).toBeDisabled();
  });

  it("removes a domain only while it has no apps", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    await externalApp(server);
    window.location.hash = "#domains";
    const withApp = (await screen.findByRole("heading", { name: "myapp.dev" })).closest("div[aria-label]") as HTMLElement;
    expect(within(withApp).getByRole("button", { name: "Remove domain myapp.dev" })).toBeDisabled();
    const empty = (await screen.findByRole("heading", { name: "quizapp.example.org" })).closest("div[aria-label]") as HTMLElement;
    await user.click(within(empty).getByRole("button", { name: "Remove domain quizapp.example.org" }));
    await user.click(await within(await screen.findByRole("dialog")).findByRole("button", { name: "Remove domain" }));
    await waitFor(() => expect(server.state.external.map((d) => d.name)).not.toContain("quizapp.example.org"));
  });
});

describe("adding an app on an external domain", () => {
  it("selects the external domain, shows the live host zone checklist, and ends with the records card", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#add";
    await user.click(await screen.findByRole("radio", { name: /quizapp\.example\.org/ }));
    expect(await screen.findByText("The host zone is ready")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText(/^Name/), "quiz");
    expect(screen.getByText("quiz.proxy.quizapp.example.org")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText("Convex deployment"), "https://happy-animal-123.convex.cloud");
    await screen.findByText("This Convex deployment is running", {}, { timeout: 3000 });
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Create" }));
    await waitFor(() => expect(server.state.routes.some((r) => r.hostname === "quiz.proxy.quizapp.example.org" && r.status === "pending_dns")).toBe(true));
    // the progress shows what to add at the DNS provider, with a copy button per value
    expect(await screen.findByText("DNS records for this address")).toBeInTheDocument();
    const record = (await screen.findByText("Sends visitors to the relay")).closest("li") as HTMLElement;
    expect(within(record).getByText("quiz.proxy")).toBeInTheDocument();
    expect(within(record).getByText("saas.example.com")).toBeInTheDocument();
    expect(within(record).getByRole("button", { name: /Copy value/ })).toBeInTheDocument();
  });

  it("an unprepared host zone is reported by the server with a plain error and creates nothing", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const zone = server.state.zones.find((z) => z.name === "example.net")!;
    const domain = (await post("/api/external-domains", { name: "elsewhere-example.dev", hostZoneId: zone.id })).body["domain"];
    const res = await post("/api/deployments", { domainId: domain.id, name: "quiz", target: "happy-animal-123" });
    expect(res.status).toBe(409);
    expect(res.body["error"]).toMatchObject({ code: "host_zone_not_ready" });
    expect(server.state.routes.some((r) => r.hostname.endsWith("elsewhere-example.dev"))).toBe(false);
  });
});

describe("the records card of an external app (PRD 3.2)", () => {
  it("shows the CNAME with copy buttons and the short host name, each record's live state, and optional records apart", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { route } = await externalApp(server);
    window.location.hash = `#route/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    const section = (await within(dialog).findByRole("heading", { name: "DNS records for this address" })).closest("section") as HTMLElement;
    const cname = within(section).getByText("Sends visitors to the relay").closest("li") as HTMLElement;
    expect(cname).toHaveAttribute("data-status", "pending");
    expect(within(cname).getByText("Not seen yet")).toBeInTheDocument();
    expect(within(cname).getByText("booking.proxy")).toBeInTheDocument(); // what to type in the Host box
    expect(within(cname).getByText("booking.proxy.myapp.dev")).toBeInTheDocument(); // the full name under it
    expect(within(cname).getByText("saas.example.com")).toBeInTheDocument();
    expect(within(cname).getByText("custom hostname does not CNAME to this zone.")).toBeInTheDocument();
    expect(within(section).getByText("What to type in the Host box")).toBeInTheDocument();
    expect(within(section).getByText(/needs no extra record/)).toBeInTheDocument();
    // the ownership TXT is optional and tucked away
    expect(within(section).getByText("Optional records (1)")).toBeInTheDocument();

    // as the checks run Cloudflare "sees" the CNAME: the card flips to Found, then the route is active
    server.controls.verifyAllRecords();
    await user.click(within(dialog).getByRole("button", { name: "Re-check now" }));
    await waitFor(() => expect(within(cname).getByText("Found")).toBeInTheDocument());
    await waitFor(() => expect(server.state.routes.find((r) => r.id === route.id)!.status).toBe("active"));
  });

  it("the Re-check button asks Cloudflare to look again (refresh)", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { route } = await externalApp(server);
    window.location.hash = `#route/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    const seen: string[] = [];
    const inner = server.fetch;
    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => (seen.push(`${init?.method ?? "GET"} ${String(input)}`), inner(input, init))) as typeof fetch;
    try {
      await user.click(await within(dialog).findByRole("button", { name: "Re-check now" }));
      await waitFor(() => expect(seen.some((s) => s.includes(`/check?refresh=1`))).toBe(true));
    } finally {
      globalThis.fetch = original;
    }
  });

  it("E9: after 24 hours of waiting a reminder explains the usual causes; the status stays pending (no timeout)", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { route } = await externalApp(server);
    route.createdAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    window.location.hash = `#route/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Still waiting after more than a day")).toBeInTheDocument();
    expect(within(dialog).getByText(/there is no time limit on our side, but Cloudflare stops waiting after 7 days/)).toBeInTheDocument();
    expect(server.state.routes.find((r) => r.id === route.id)!.status).toBe("pending_dns");
  });

  it("the health checklist uses the external steps, and the ECH warning names the HOST zone", async () => {
    // ECH is switched on before the dashboard loads its zones (they are cached for a few seconds once read).
    const { server } = mountApp("demo", { loggedIn: true });
    server.controls.turnEchOn("example.com");
    const { route } = await externalApp(server);
    window.location.hash = `#route/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    for (const label of ["Address created at Cloudflare", "Cloudflare sees your DNS record", "Secure padlock (certificate) issued"]) {
      expect(await within(dialog).findByText(label)).toBeInTheDocument();
    }
    expect(await within(dialog).findByText("ECH is on for example.com, the zone your CNAME leads to.")).toBeInTheDocument();
  });

  it("E15: deleting the app reminds the owner of the records to remove at the provider", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { route } = await externalApp(server);
    window.location.hash = `#route/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Delete app…" }));
    const confirm = (await screen.findAllByRole("dialog")).at(-1)!;
    await user.click(within(confirm).getByRole("button", { name: /^Delete/ }));
    const reminder = (await screen.findAllByText("One more step at your DNS provider"))[0]!.closest("[role=dialog]") as HTMLElement;
    const list = within(reminder).getByRole("list", { name: "One more step at your DNS provider" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      expect.stringContaining("booking.proxy.myapp.dev"),
      expect.stringContaining("_acme-challenge.booking.proxy.myapp.dev"),
      expect.stringContaining("_cf-custom-hostname.booking.proxy.myapp.dev"),
    ]);
    expect(server.state.routes.some((r) => r.id === route.id)).toBe(false);
  });
});

describe("the relay route of an external domain (PRD 3.3.1)", () => {
  it("shows the route status of each domain in words", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    const card = (await screen.findByRole("heading", { name: "quizapp.example.org" })).closest("div[aria-label]") as HTMLElement;
    expect(await within(card).findByText("Route in place")).toBeInTheDocument();
    expect(within(card).getByText("*.proxy.quizapp.example.org/*")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Recreate the relay route/ })).not.toBeInTheDocument();
  });

  it("a deleted route shows as missing and Recreate route puts it back", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    server.controls.deleteExternalRoute("quizapp.example.org");
    window.location.hash = "#domains";
    const card = (await screen.findByRole("heading", { name: "quizapp.example.org" })).closest("div[aria-label]") as HTMLElement;
    expect(await within(card).findByText("Route missing")).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Recreate the relay route of quizapp.example.org" }));
    expect(await within(card).findByText("Route in place")).toBeInTheDocument();
    expect(server.state.audit.some((a) => a.action === "external_domain.route")).toBe(true);
  });

  it("adding a domain whose route Cloudflare refuses still adds it, explains the refusal and offers the */* fallback", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Connect your own domain" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Your domain/), "shop-example.dev");
    await user.selectOptions(within(dialog).getByLabelText(/^Host zone/), "example.net");
    await user.click(within(dialog).getByRole("button", { name: "Add domain" }));
    expect(await within(dialog).findByText("Cloudflare did not accept the route")).toBeInTheDocument();
    expect(within(dialog).getByText(/Route pattern must include your zone name/)).toBeInTheDocument();
    expect(within(dialog).getByText("One-time fallback")).toBeInTheDocument();
    expect(within(dialog).getByText(/PASSTHROUGH_ZONE/)).toBeInTheDocument();
    expect(server.state.external.find((d) => d.name === "shop-example.dev")!.route.state).toBe("missing");
  });

  it("a successful add says which route the admin created; removing the domain deletes it", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Connect your own domain" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Your domain/), "fine-example.dev");
    await user.click(within(dialog).getByRole("button", { name: "Add domain" }));
    expect(await within(dialog).findByText("The admin created the route *.proxy.fine-example.dev/* on the host zone.")).toBeInTheDocument();
    await user.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    const card = (await screen.findByRole("heading", { name: "fine-example.dev" })).closest("div[aria-label]") as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "Remove domain fine-example.dev" }));
    const confirm = (await screen.findAllByRole("dialog")).at(-1)!;
    expect(within(confirm).getByText(/deletes its relay route on the host zone/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Remove domain" }));
    await waitFor(() => expect(server.state.external.map((d) => d.name)).not.toContain("fine-example.dev"));
  });
});
