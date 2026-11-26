import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { describeAudit } from "../src/lib/audit";
import { PROVIDERS } from "../src/guide/providers";
import { loginAsDemo, mountApp } from "./helpers";

describe("domains (F4)", () => {
  it("shows ECH state with a plain explanation and turns it off in one click (E10)", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    const card = (await screen.findByRole("heading", { name: "example-quiz.dev" })).closest("div[aria-label]") as HTMLElement;
    expect(within(card).getByText("ECH is on")).toBeInTheDocument();
    expect(within(card).getByText(/Some internet providers block connections that use it/)).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Turn off ECH for example-quiz.dev" }));
    await within(card).findByText("ECH is off");
    expect(server.state.zones.find((z) => z.name === "example-quiz.dev")!.ech).toBe("off");
  });

  it("previews the proxy base live and validates it against the zone", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    const input = (await screen.findAllByLabelText("Address base"))[0]!;
    await user.clear(input);
    expect(screen.getByText(/would be reached at quiz\.rulebox\.org/)).toBeInTheDocument();
    await user.type(input, "relay.other.com");
    expect(await screen.findByText("The address base must be rulebox.org or end with .rulebox.org.")).toBeInTheDocument();
  });

  it("marks a zone removed from Cloudflare instead of hiding it (E16)", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    expect(await screen.findByText("No longer in your Cloudflare account")).toBeInTheDocument();
  });

  it("shows a clear 'coming in v1.1' state, not a crash, when external domains are unavailable", async () => {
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
    expect(screen.getByText("Coming in v1.1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "See how the guide works" })).toBeInTheDocument();
  });
});

describe("first-run checklist", () => {
  it("lists what is missing from /api/health and fixes it in one click", async () => {
    const { user, server } = mountApp("fresh");
    await loginAsDemo(user);
    expect(await screen.findByText("Let's get you ready")).toBeInTheDocument();
    expect(screen.getByText(/Missing permission: Zone > Zone Settings > Edit/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /Enable a domain: rulebox\.org/ }));
    expect(await screen.findByText("At least one of your domains can be used for apps.")).toBeInTheDocument();
    expect(server.state.zones.find((z) => z.name === "rulebox.org")!.enabled).toBe(true);
  });

  it("shows the empty state with a single call to action when there are no apps", async () => {
    const { user } = mountApp("fresh");
    await loginAsDemo(user);
    expect(await screen.findByText("No apps connected yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Add your first app" })).toHaveLength(1);
  });

  it("shows the ECH banner on the home page when a used zone has ECH on (E10)", async () => {
    const { user, server } = mountApp("demo");
    server.controls.turnEchOn("rulebox.org");
    await loginAsDemo(user);
    expect(await screen.findByText("ECH is switched on for some domains")).toBeInTheDocument();
    const banner = screen.getByText("ECH is switched on for some domains").closest("[role=alert]") as HTMLElement;
    expect(banner).toHaveTextContent(/rulebox\.org/);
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
    const file = new File([JSON.stringify({ version: 1, routes: [{ hostname: "new.proxy.rulebox.org", target: "https://happy-animal-123.convex.cloud" }, { hostname: "bad name", target: "https://x.convex.cloud" }] })], "x.json", { type: "application/json" });
    await user.upload(await screen.findByLabelText("Import a file"), file);
    expect(await screen.findByText("1 to create · 0 to update · 1 skipped")).toBeInTheDocument();
    expect(screen.getByText("These will be skipped")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Apply import" }));
    expect(await screen.findAllByText(/Import applied/)).not.toHaveLength(0);
    expect(server.state.audit[0]!.action).toBe("import.apply");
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
    expect((await screen.findAllByText(/turned off ECH for rulebox\.org/)).length).toBeGreaterThan(0);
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
    expect(describeAudit({ actor: "zubair", action: "zone.ech_off", subject: "rulebox.org", result: "ok" })).toBe("zubair turned off ECH for rulebox.org");
    expect(describeAudit({ actor: "zubair", action: "zone.ech_off", subject: "rulebox.org", result: "error" })).toBe("zubair tried to turn off ECH for rulebox.org, but it failed");
    expect(describeAudit({ actor: "anonymous", action: "auth.login", subject: null, result: "error" })).toBe("A sign-in attempt failed");
    expect(describeAudit({ actor: "zubair", action: "weird.thing", subject: "x", result: "ok" })).toBe("zubair: weird.thing · x");
  });
});

describe("external-domain guide", () => {
  it("has a tab per provider with steps, gotchas, official links and a verification date", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "See how the guide works" }));
    const dialog = await screen.findByRole("dialog");
    const tabs = within(dialog).getByRole("tablist", { name: "DNS providers" });
    const names = within(tabs).getAllByRole("tab").map((t) => t.textContent);
    for (const p of ["Cloudflare", "Spaceship", "Namecheap", "GoDaddy", "Porkbun", "Hostinger", "Squarespace / Google Domains", "Amazon Route 53", "Other / I don't know"]) expect(names).toContain(p);

    await user.click(within(tabs).getByRole("tab", { name: "Namecheap" }));
    expect(within(dialog).getAllByText(/Advanced DNS/).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText(/2026-11-27/).length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("link", { name: /Namecheap: create a CNAME record/ })).toHaveAttribute("href", expect.stringContaining("namecheap.com"));

    await user.click(within(tabs).getByRole("tab", { name: "Spaceship" }));
    expect(within(dialog).getByText("Partly checked")).toBeInTheDocument();
    expect(within(dialog).getByText(/refused automated access/)).toBeInTheDocument();
  });

  it("supports arrow-key navigation between tabs", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "See how the guide works" }));
    const dialog = await screen.findByRole("dialog");
    const first = within(dialog).getAllByRole("tab")[0]!;
    first.focus();
    await user.keyboard("{ArrowRight}");
    expect(within(dialog).getAllByRole("tab")[1]).toHaveFocus();
  });

  it("shows records with copy buttons and the short Host name helper, then explains checking", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#domains";
    await user.click(await screen.findByRole("button", { name: "See how the guide works" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText("Add these records")).toBeInTheDocument();
    // short names are on by default: only what to type in the Host box
    expect(within(dialog).getByText("quiz.proxy")).toBeInTheDocument();
    expect(within(dialog).getByText("_acme-challenge.quiz.proxy")).toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: /Copy name/ }).length).toBe(3);
    await user.click(within(dialog).getByLabelText("Show only what to type in the Host box"));
    expect(within(dialog).getByText("quiz.proxy.example.com")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText(/Checking starts once you have added an app/)).toBeInTheDocument();
  });

  it("drives a real route end to end: pending records become found, then active", async () => {
    const { user, server } = mountApp("demo");
    // an external domain with an app on it
    await loginAsDemo(user);
    const r = await fetch("/api/external-domains", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "myapp.dev", hostZoneId: server.state.zones[0]!.id }) });
    const ext = (await r.json()).domain;
    await fetch("/api/deployments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domainId: ext.id, name: "quiz", target: "happy-animal-123", includeSite: false }) });
    const route = server.state.routes.find((x) => x.hostname === "quiz.proxy.myapp.dev")!;
    window.location.hash = `#guide/${route.id}`;
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("tab", { name: "Namecheap" }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText("quiz.proxy")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect((await within(dialog).findAllByText("Not seen yet")).length).toBe(3);
    server.controls.verifyAllRecords();
    await user.click(within(dialog).getByRole("button", { name: "Check now" }));
    expect((await within(dialog).findAllByText("Found")).length).toBe(3);
    expect(await within(dialog).findByText("Everything is active.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(await within(dialog).findByText(/VITE_CONVEX_URL=https:\/\/quiz\.proxy\.myapp\.dev/)).toBeInTheDocument();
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

