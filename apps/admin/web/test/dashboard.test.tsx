import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { describeAudit } from "../src/lib/audit";
import { PROVIDERS } from "../src/guide/providers";
import { loginAsDemo, mountApp } from "./helpers";

describe("apps list", () => {
  it("shows one card per app, most urgent first, with a plain summary, traffic and a live count", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    const cards = await screen.findAllByRole("heading", { level: 3 });
    const names = cards.map((h) => h.textContent);
    expect(names).toEqual(["Habit tracker", "Team chat", "Notes", "Storefront", "Booking page"]);
    const shop = screen.getByRole("heading", { name: "Storefront" }).closest("li") as HTMLElement;
    expect(within(shop).getByText(/2 addresses · Traffic seen/)).toBeInTheDocument();
    expect(within(shop).getAllByText("All good").length).toBeGreaterThan(0);
    expect(within(shop).getByRole("img", { name: /passing requests to the Convex deployment calm-otter-456/ })).toBeInTheDocument();
    expect(within(shop).getAllByRole("link", { name: /Open details for/ })).toHaveLength(4);
    const habits = screen.getByRole("heading", { name: "Habit tracker" }).closest("li") as HTMLElement;
    expect(within(habits).getAllByText("Needs attention").length).toBeGreaterThan(0);

    expect(screen.getByText("Need attention").closest("div")).toHaveTextContent("1");
  });

  it("filters by status and offers to clear the filters", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    await screen.findByRole("heading", { name: "Storefront" });
    await user.selectOptions(screen.getByLabelText("Status"), "disabled");
    expect(screen.getByText("Showing 1 of 5 apps")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Storefront" })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Search by address or app name"), "nothing-matches");
    await user.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(await screen.findByRole("heading", { name: "Storefront" })).toBeInTheDocument();
  });
});

describe("domains (F4)", () => {
  it("shows ECH state with a plain explanation and turns it off in one click (E10)", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    const card = (await screen.findByRole("heading", { name: "example.net" })).closest("div[aria-label]") as HTMLElement;
    expect(within(card).getByText("ECH is on")).toBeInTheDocument();
    expect(within(card).getByText(/Some internet providers block connections that use it/)).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Turn off ECH for example.net" }));
    await within(card).findByText("ECH is off");
    expect(server.state.zones.find((z) => z.name === "example.net")!.ech).toBe("off");
  });

  it("previews the proxy base live and validates it against the zone", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    const input = (await screen.findAllByLabelText("Address base"))[0]!;
    await user.clear(input);
    expect(screen.getByText(/would be reached at shop\.example\.com/)).toBeInTheDocument();
    await user.type(input, "relay.other.com");
    expect(await screen.findByText("The address base must be example.com or end with .example.com.")).toBeInTheDocument();
  });

  it("marks a zone removed from Cloudflare instead of hiding it (E16)", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    expect(await screen.findByText("No longer in your Cloudflare account")).toBeInTheDocument();
  });

  it("shows a clear 'not available on this server' state, not a crash, when the server has no external domains", async () => {
    const { user, server } = mountApp("demo");
    const original = server.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/external-domains")
        ? Promise.resolve(new Response(JSON.stringify({ error: { code: "not_found", message: "Not found.", hint: "x" } }), { status: 404 }))
        : original(input, init),
    );
    await loginAsDemo(user);
    window.location.hash = "#domains";
    expect(await screen.findByText("Not available in this version yet")).toBeInTheDocument();
    expect(screen.getByText("Not available on this server")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect your own domain" })).not.toBeInTheDocument();
  });
});

describe("first-run checklist", () => {
  it("lists what is missing from /api/health and fixes it in one click", async () => {
    const { user, server } = mountApp("fresh");
    await loginAsDemo(user);
    expect(await screen.findByText("Let's get you ready")).toBeInTheDocument();
    expect(screen.getByText(/Missing permission: Zone > Zone Settings > Edit/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /Enable a domain: example\.com/ }));
    expect(await screen.findByText("At least one of your domains can be used for apps.")).toBeInTheDocument();
    expect(server.state.zones.find((z) => z.name === "example.com")!.enabled).toBe(true);
  });

  it("shows the empty state with a single call to action when there are no apps", async () => {
    const { user } = mountApp("fresh");
    await loginAsDemo(user);
    expect(await screen.findByText("No apps connected yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Add your first app" })).toHaveLength(1);
  });

  it("shows the ECH banner on the home page when a used zone has ECH on (E10)", async () => {
    const { user, server } = mountApp("demo");
    server.controls.turnEchOn("example.com");
    await loginAsDemo(user);
    expect(await screen.findByText("ECH is switched on for some domains")).toBeInTheDocument();
    const banner = screen.getByText("ECH is switched on for some domains").closest("[role=alert]") as HTMLElement;
    expect(banner).toHaveTextContent(/example\.com/);
  });
});

describe("settings (F6)", () => {
  it("names the exact missing permission and how to fix it (E12)", async () => {
    const { user } = mountApp("fresh");
    await loginAsDemo(user);
    window.location.hash = "#settings";
    expect(await screen.findByText("1 thing needs attention.")).toBeInTheDocument();
    expect(screen.getAllByText("Zone > Zone Settings > Edit").length).toBeGreaterThan(0);
    expect(screen.getByText(/Edit the token you gave the admin/)).toBeInTheDocument();
  });

  it("previews an import before applying it, and skips conflicts", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#settings";
    const doc = {
      version: 1,
      exportedAt: "2026-11-27T10:00:00.000Z",
      domains: [{ name: "example.com", mode: "cloudflare", proxyBase: "proxy.example.com", enabled: true }],
      deployments: [
        { group: "grp-new", projectLabel: null, primary: "new.proxy.example.com", hostnames: [{ hostname: "new.proxy.example.com", domain: "example.com", kind: "cloud", target: "https://happy-animal-123.convex.cloud", enabled: true }] },
        { group: "grp-lost", projectLabel: null, primary: "lost.proxy.nowhere.org", hostnames: [{ hostname: "lost.proxy.nowhere.org", domain: "nowhere.org", kind: "cloud", target: "https://x.convex.cloud", enabled: true }] },
      ],
    };
    const file = new File([JSON.stringify(doc)], "x.json", { type: "application/json" });
    await user.upload(await screen.findByLabelText("Import a file"), file);
    expect(await screen.findByText("1 to create · 0 to update · 1 skipped")).toBeInTheDocument();
    expect(screen.getByText("These will be skipped")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Apply import" }));
    expect(await screen.findByText("1 created · 0 updated · 0 already up to date · 1 skipped · 0 failed")).toBeInTheDocument();
    expect(server.state.routes.some((r) => r.hostname === "new.proxy.example.com")).toBe(true);
    expect(server.state.audit[0]!.action).toBe("transfer.import");
  });

  it("switches theme", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#settings";
    await user.click(await screen.findByRole("radio", { name: "Dark" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(JSON.parse(window.localStorage.getItem("relay.theme")!)).toBe("dark");
  });
});

describe("activity (F5)", () => {
  it("reads like sentences, filters by action, and paginates with 'Load more'", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#activity";
    expect((await screen.findAllByText(/turned off ECH for example\.com/)).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("listitem").length).toBeLessThanOrEqual(60);
    const before = screen.getAllByText(/Technical details/).length;
    for (let i = 0; i < 5 && screen.queryByRole("button", { name: "Load more" }); i += 1) {
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(screen.getAllByText(/Technical details/).length).toBeGreaterThan(before));
    }
    await screen.findByText("That is everything.");
    expect(screen.getAllByText(/Technical details/).length).toBeGreaterThan(before);
    await user.selectOptions(screen.getByLabelText("What happened"), "zone.ech_off");
    await screen.findAllByText(/turned off ECH/);
    expect(screen.queryByText(/signed in/)).not.toBeInTheDocument();
  });

  it("builds sentences from action, subject and result", () => {
    expect(describeAudit({ actor: "demo", action: "zone.ech_off", subject: "example.com", result: "ok" })).toBe("demo turned off ECH for example.com");
    expect(describeAudit({ actor: "demo", action: "zone.ech_off", subject: "example.com", result: "error" })).toBe("demo tried to turn off ECH for example.com, but it failed");
    expect(describeAudit({ actor: "anonymous", action: "auth.login", subject: null, result: "error" })).toBe("A sign-in attempt failed");
    expect(describeAudit({ actor: "demo", action: "weird.thing", subject: "x", result: "ok" })).toBe("demo: weird.thing · x");
  });
});

/** Provider tiles are named by the provider plus how well its steps were checked, e.g. "Namecheap Checked". */
const providerTab = (name: string) => new RegExp(`^${name.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&")}\\s*(Checked|Partly checked|General steps)$`);

describe("external-domain guide", () => {
  it("has a picker tile per provider, then that provider's steps, gotchas, official links and verification date", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Open the DNS guide" }));
    const dialog = await screen.findByRole("dialog");
    const tabs = within(dialog).getByRole("tablist", { name: "DNS providers" });
    for (const p of ["Cloudflare", "Spaceship", "Namecheap", "GoDaddy", "Porkbun", "Hostinger", "Squarespace / Google Domains", "Amazon Route 53", "Other / I don't know"]) {
      expect(within(tabs).getByRole("tab", { name: providerTab(p) })).toBeInTheDocument();
    }

    await user.click(within(tabs).getByRole("tab", { name: providerTab("Namecheap") }));
    expect(within(dialog).getByText("You picked Namecheap")).toBeInTheDocument();
    expect(within(dialog).getAllByText(/Advanced DNS/).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText(/2026-11-27/).length).toBeGreaterThan(0);
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(within(dialog).getByText(/Click Manage next to your domain/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: /Namecheap: create a CNAME record/ })).toHaveAttribute("href", expect.stringContaining("namecheap.com"));
    expect(within(dialog).getByText(/Watch out for/)).toBeInTheDocument();

    // honest labelling stays visible for providers we could only partly check
    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    await user.click(within(dialog).getByRole("tab", { name: providerTab("Spaceship") }));
    expect(within(dialog).getAllByText("Partly checked").length).toBeGreaterThan(0);
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(within(dialog).getByText("What we could not confirm")).toBeInTheDocument();
    expect(within(dialog).getByText(/refused automated access/)).toBeInTheDocument();
  });

  it("supports arrow-key navigation between provider tiles", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Open the DNS guide" }));
    const dialog = await screen.findByRole("dialog");
    const first = within(dialog).getAllByRole("tab")[0]!;
    first.focus();
    await user.keyboard("{ArrowRight}");
    expect(within(dialog).getAllByRole("tab")[1]).toHaveFocus();
  });

  it("draws each record as the provider's form with copy buttons, the short Host helper and a personal tick", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "Open the DNS guide" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("tab", { name: providerTab("Porkbun") }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText("Add these records")).toBeInTheDocument();
    // the boxes carry the provider's own names (Porkbun calls the value box "Answer")
    // The example address uses the REAL fallback origin of the host zone (no demo constants) and needs one record only.
    expect(await within(dialog).findByText("saas.example.com")).toBeInTheDocument();
    expect(within(dialog).queryByText(/your-host-zone/)).not.toBeInTheDocument();
    expect(within(dialog).getAllByText("Answer")).toHaveLength(1);
    expect(within(dialog).getByText("Record 1 of 1")).toBeInTheDocument();
    // short names are on by default: only what to type in the Host box
    expect(within(dialog).getByText("shop.proxy")).toBeInTheDocument();
    expect(within(dialog).queryByText(/_acme-challenge/)).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: /Copy name/ }).length).toBe(1);
    await user.click(within(dialog).getByLabelText("Show only what to type in the Host box"));
    expect(within(dialog).getByText("shop.proxy.quizapp.example.org")).toBeInTheDocument();
    // ticking a card updates the progress (local only)
    expect(within(dialog).getByRole("img", { name: "0 of 1 added" })).toBeInTheDocument();
    await user.click(within(dialog).getAllByLabelText("I added this one")[0]!);
    expect(within(dialog).getByRole("img", { name: "1 of 1 added" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText(/Checking starts once you have added an app/)).toBeInTheDocument();
  });

  it("drives a real route end to end: pending records become found, then active, then celebrates", async () => {
    const { user, server } = mountApp("demo");
    // an external domain with an app on it
    await loginAsDemo(user);
    const r = await fetch("/api/external-domains", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "myapp.dev", hostZoneId: server.state.zones[0]!.id }) });
    const ext = (await r.json()).domain;
    await fetch("/api/deployments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domainId: ext.id, name: "booking", target: "happy-animal-123", includeSite: false }) });
    const route = server.state.routes.find((x) => x.hostname === "booking.proxy.myapp.dev")!;
    window.location.hash = `#guide/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("tab", { name: providerTab("Namecheap") }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText("booking.proxy")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    // the needed CNAME and the optional ownership TXT, each with Cloudflare's own verdict
    expect((await within(dialog).findAllByText("Not seen yet")).length).toBe(2);
    server.controls.verifyAllRecords();
    await user.click(within(dialog).getByRole("button", { name: "Check now" }));
    expect((await within(dialog).findAllByText("Found")).length).toBe(2);
    expect(await within(dialog).findByText("Everything is active.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText("Your address is live")).toBeInTheDocument();
    expect(await within(dialog).findByText(/VITE_CONVEX_URL=https:\/\/booking\.proxy\.myapp\.dev/)).toBeInTheDocument();
  });
  it("keeps provider data honest: every provider has steps, docs, a date, and unverified ones say so", () => {
    for (const p of PROVIDERS) {
      expect(p.steps.length).toBeGreaterThan(0);
      expect(p.officialDocs.length).toBeGreaterThan(0);
      expect(p.officialDocs.every((d) => d.url.startsWith("https://"))).toBe(true);
      expect(p.lastVerified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      if (p.verification !== "verified") expect(p.note).toBeTruthy();
    }
  });
});


