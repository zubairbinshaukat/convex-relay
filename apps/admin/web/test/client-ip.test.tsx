import type { ClientIpConfigDto } from "@convex-relay/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  CLIENT_IP_ENV_VAR,
  buildAgentPrompt,
  checkSiteHost,
  configForApp,
  convexEnvCommand,
  debugPathFor,
  isWeakSecret,
  parsePaths,
  siteHostFromTarget,
} from "../src/lib/clientIp";
import { loginAsDemo, mountApp, type Harness } from "./helpers";

const SHOP_SECRET = "5d2b8f0c41e9a7363b1f9c0d8e2a4b6c7d1e3f5a9b0c2d4e6f8a1b3c5d7e9f02";

describe("siteHostFromTarget / checkSiteHost", () => {
  it("turns a route target into its .convex.site host", () => {
    expect(siteHostFromTarget("https://calm-otter-456.convex.cloud")).toBe("calm-otter-456.convex.site");
    expect(siteHostFromTarget("https://calm-otter-456.convex.site/")).toBe("calm-otter-456.convex.site");
    expect(siteHostFromTarget("Calm-Otter-456")).toBe("calm-otter-456.convex.site");
    expect(siteHostFromTarget("https://example.com")).toBeNull();
    expect(siteHostFromTarget("")).toBeNull();
  });

  it("accepts only <name>.convex.site and suggests the .site host for .cloud", () => {
    expect(checkSiteHost(" https://Happy-Cat-123.convex.site/path ")).toEqual({ ok: true, host: "happy-cat-123.convex.site" });
    expect(checkSiteHost("happy-cat-123.convex.cloud")).toEqual({ ok: false, problem: "cloud", suggestion: "happy-cat-123.convex.site" });
    expect(checkSiteHost("evil.example.com")).toMatchObject({ ok: false, problem: "invalid" });
    expect(checkSiteHost("x.convex.site.evil.com")).toMatchObject({ ok: false, problem: "invalid" });
    expect(checkSiteHost("  ")).toMatchObject({ ok: false, problem: "empty" });
  });
});

describe("parsePaths and helpers", () => {
  it("splits on lines, commas and spaces, dedupes and keeps order", () => {
    expect(parsePaths("/quota-token\n/contact, /quota-token  /ip-debug\n")).toEqual({ paths: ["/quota-token", "/contact", "/ip-debug"], invalid: [] });
    expect(parsePaths("")).toEqual({ paths: [], invalid: [] });
  });
  it("rejects anything that is not an exact path", () => {
    expect(parsePaths("quota /a?b=1 /c#x https://x/y /ok")).toEqual({ paths: ["/ok"], invalid: ["quota", "/a?b=1", "/c#x", "https://x/y"] });
  });
  it("builds the dev env command, quoting an imported secret with shell characters", () => {
    expect(convexEnvCommand("abc_DEF-123")).toBe(`npx convex env set ${CLIENT_IP_ENV_VAR} abc_DEF-123`);
    expect(convexEnvCommand("it's$x")).toBe(`npx convex env set ${CLIENT_IP_ENV_VAR} 'it'\\''s$x'`);
  });
  it("flags short secrets", () => {
    expect(isWeakSecret("a".repeat(31))).toBe(true);
    expect(isWeakSecret(SHOP_SECRET)).toBe(false);
  });
  it("finds an app's entry by its group, else an unlinked entry for its host", () => {
    const base = { paths: ["/a"], secret: "s", appName: null, secretSetAt: "t", createdAt: "t", updatedAt: "t" };
    const configs: ClientIpConfigDto[] = [
      { ...base, id: "1", siteHost: "a.convex.site", deploymentGroup: "g1" },
      { ...base, id: "2", siteHost: "b.convex.site", deploymentGroup: null },
      { ...base, id: "3", siteHost: "c.convex.site", deploymentGroup: "g3" },
    ];
    expect(configForApp(configs, "g1", "zzz.convex.site")?.id).toBe("1");
    expect(configForApp(configs, "g2", "b.convex.site")?.id).toBe("2");
    expect(configForApp(configs, "g2", "c.convex.site")).toBeNull(); // linked to another app
    expect(configForApp(configs, "g2", null)).toBeNull();
  });
});

describe("buildAgentPrompt", () => {
  const prompt = buildAgentPrompt({ host: "happy-cat-123.convex.site", paths: ["/quota-token", "/ip-debug"], relayHosts: ["app-site.proxy.example.com"] });

  it("names the host, paths, env var, headers and relay address, and never a secret", () => {
    expect(prompt).toContain("happy-cat-123.convex.site");
    expect(prompt).toContain("/quota-token, /ip-debug");
    expect(prompt).toContain("RELAY_CLIENT_IP_SECRET");
    expect(prompt).toContain("x-qs-client-ip");
    expect(prompt).toContain("x-qs-relay-secret");
    expect(prompt).toContain("curl -s https://app-site.proxy.example.com/ip-debug");
    expect(prompt).toContain("curl -s https://happy-cat-123.convex.site/ip-debug");
    expect(prompt).not.toMatch(/[0-9a-f]{32,}/);
  });

  it("falls back to placeholders and asks the agent to find paths when none are given", () => {
    const p = buildAgentPrompt({ host: "happy-cat-123.convex.site", paths: [], relayHosts: [] });
    expect(p).toContain("https://<your-relay-site-address>/ip-debug");
    expect(p).toContain("none chosen yet");
    expect(p).toContain("/ip-debug is not in the path list above");
  });

  it("uses a listed debug path", () => {
    expect(debugPathFor(["/quota-token", "/my-debug"])).toBe("/my-debug");
    expect(debugPathFor(["/quota-token"])).toBe("/ip-debug");
  });
});

/** Opens an app's details and returns its Real visitor IP section. */
async function openPanel(routeId: string) {
  window.location.hash = `#route/${routeId}`;
  const dialog = await screen.findByRole("dialog");
  const heading = await within(dialog).findByRole("heading", { name: "Real visitor IP" });
  const section = heading.closest("section")!;
  // Wait for the saved state to load (the skeleton goes away).
  await waitFor(() => expect(within(section).queryByLabelText("Loading…")).not.toBeInTheDocument());
  return { dialog, panel: within(section), section };
}

const combinedText = (section: HTMLElement) => within(section).getByTestId("client-ip-combined").textContent ?? "";

describe("Real visitor IP panel: saved", () => {
  it("opening the app shows its saved host, paths, read-only secret and the combined line", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    const { panel, section } = await openPanel("rt-1");
    expect(panel.getByText("Saved")).toBeInTheDocument();
    expect(panel.getByText(/Convex sees the relay's address/, { selector: "dd" })).toBeInTheDocument();
    expect(panel.getByLabelText("Convex site host")).toHaveValue("calm-otter-456.convex.site");
    expect(panel.getByLabelText(/Paths that need the real IP/)).toHaveValue("/quota-token\n/ip-debug");

    const secret = panel.getByLabelText("Secret") as HTMLInputElement;
    expect(secret).toHaveValue(SHOP_SECRET);
    expect(secret).toHaveAttribute("readonly");
    expect(secret).toHaveAttribute("type", "password");
    expect(panel.getByRole("button", { name: "Copy secret" })).toBeEnabled();
    expect(panel.queryByRole("button", { name: "Generate" })).not.toBeInTheDocument();

    // Show / hide.
    await user.click(panel.getAllByRole("button", { name: "Show the secret" })[0]!);
    expect(secret).toHaveAttribute("type", "text");
    await user.click(panel.getByRole("button", { name: "Hide the secret" }));
    expect(secret).toHaveAttribute("type", "password");

    // Combined line: every saved app, secrets masked on screen until shown, up to date with the relay.
    expect(panel.getByText("CLIENT_IP_SECRETS for the relay")).toBeInTheDocument();
    expect(panel.getByText("2 apps")).toBeInTheDocument();
    expect(combinedText(section)).toContain("calm-otter-456.convex.site");
    expect(combinedText(section)).toContain("lonely-heron-111.convex.site");
    expect(combinedText(section)).not.toContain(SHOP_SECRET);
    expect(panel.getByText(/Paste this whole line into the relay's CLIENT_IP_SECRETS secret/).closest("p")).toHaveTextContent("Paste this whole line into the relay's CLIENT_IP_SECRETS secret (Cloudflare dashboard → relay Worker → Settings → Variables and Secrets, or wrangler secret put CLIENT_IP_SECRETS). It replaces the old value.");
    expect(panel.getByText(/The relay has this version/)).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Copy the whole CLIENT_IP_SECRETS line" })).toBeInTheDocument();

    // The agent instructions never carry the secret.
    await user.click(panel.getByText("Settings and steps"));
    const instructions = panel.getByLabelText("Show the instructions");
    expect(instructions.textContent).toContain("https://shop-site.proxy.example.com/ip-debug");
    expect(instructions.textContent).not.toContain(SHOP_SECRET);
    expect(panel.getByLabelText("Convex command (dev)").textContent).not.toContain(SHOP_SECRET);
  });

  it("editing paths saves them, keeps the secret and asks for a relay update until marked", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { panel, section } = await openPanel("rt-1");
    const paths = panel.getByLabelText(/Paths that need the real IP/);
    await user.type(paths, "{enter}/contact");
    await user.click(panel.getByRole("button", { name: "Save host and paths" }));
    await waitFor(() => expect(panel.getAllByText("Relay update needed").length).toBeGreaterThan(0));
    expect(server.state.clientIp.configs.find((c) => c.id === "cip-shop")?.paths).toEqual(["/quota-token", "/ip-debug", "/contact"]);
    expect(panel.getByLabelText("Secret")).toHaveValue(SHOP_SECRET);
    expect(panel.getByText("Changed since you last updated the relay secret.")).toBeInTheDocument();

    await user.click(panel.getAllByRole("button", { name: "Show the secret" })[1]!); // the combined line
    expect(combinedText(section)).toContain(SHOP_SECRET);

    await user.click(panel.getByRole("button", { name: "I've updated the relay secret" }));
    await waitFor(() => expect(panel.getByText(/The relay has this version/)).toBeInTheDocument());
    expect(panel.queryByText("Relay update needed")).not.toBeInTheDocument();
  });

  it("Rotate asks first, explains both places, then replaces the secret", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { panel } = await openPanel("rt-1");
    await user.click(panel.getByRole("button", { name: "Rotate" }));
    let confirm = await screen.findByRole("dialog", { name: "Rotate the secret?" });
    expect(within(confirm).getByText(/Convex: set RELAY_CLIENT_IP_SECRET/)).toBeInTheDocument();
    expect(within(confirm).getByText(/Relay: paste the new combined line into the relay's CLIENT_IP_SECRETS/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(server.state.clientIp.configs.find((c) => c.id === "cip-shop")?.secret).toBe(SHOP_SECRET);

    await user.click(panel.getByRole("button", { name: "Rotate" }));
    confirm = await screen.findByRole("dialog", { name: "Rotate the secret?" });
    await user.click(within(confirm).getByRole("button", { name: "Rotate secret" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rotate the secret?" })).not.toBeInTheDocument());
    const fresh = server.state.clientIp.configs.find((c) => c.id === "cip-shop")!.secret;
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh).not.toBe(SHOP_SECRET);
    await waitFor(() => expect(panel.getByLabelText("Secret")).toHaveValue(fresh));
    expect(panel.getByText("Changed since you last updated the relay secret.")).toBeInTheDocument();
  });
});

describe("Real visitor IP panel: not saved", () => {
  it("shows the setup flow; Generate saves host, paths and a new secret", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    const { panel, section } = await openPanel("rt-5");
    expect(panel.getByText("Optional")).toBeInTheDocument();
    expect(panel.queryByLabelText("Secret")).not.toBeInTheDocument();

    await user.click(panel.getByText("Set it up"));
    expect(panel.getByLabelText("Convex site host")).toHaveValue("happy-animal-123.convex.site");
    await user.click(panel.getByRole("button", { name: "Generate" }));
    expect(panel.getByText("Add at least one path.")).toBeInTheDocument();
    expect(server.state.clientIp.configs).toHaveLength(2);

    await user.type(panel.getByLabelText(/Paths that need the real IP/), "/quota-token{enter}/ip-debug");
    await user.click(panel.getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(panel.getByText("Saved")).toBeInTheDocument());
    const saved = server.state.clientIp.configs.find((c) => c.deploymentGroup === "grp-chat")!;
    expect(saved).toMatchObject({ siteHost: "happy-animal-123.convex.site", paths: ["/quota-token", "/ip-debug"] });
    expect(panel.getByLabelText("Secret")).toHaveValue(saved.secret);
    expect(panel.getByText("3 apps")).toBeInTheDocument();
    expect(panel.getAllByText("Relay update needed").length).toBeGreaterThan(0);
    expect(combinedText(section)).toContain("happy-animal-123.convex.site");
  });

  it("refuses a .convex.cloud host with a suggestion", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    const { panel } = await openPanel("rt-5");
    await user.click(panel.getByText("Set it up"));
    const host = panel.getByLabelText("Convex site host");
    await user.clear(host);
    await user.type(host, "happy-animal-123.convex.cloud");
    expect(panel.getByText("HTTP actions live on .convex.site. Use happy-animal-123.convex.site.")).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: /Copy instructions/ })).not.toBeInTheDocument();
  });
});

describe("Real visitor IP in Settings: combined line and import", () => {
  async function openCard(h: Harness) {
    await loginAsDemo(h.user);
    window.location.hash = "#settings";
    const heading = await screen.findByRole("heading", { name: "Real visitor IP", level: 2 });
    const card = heading.closest("section, div.space-y-4") as HTMLElement;
    await waitFor(() => expect(within(card).getByText("Saved entries")).toBeInTheDocument());
    return within(card);
  }

  it("lists every saved entry (linked or not) next to the combined line", async () => {
    const h = mountApp("demo");
    const card = await openCard(h);
    expect(card.getByText("calm-otter-456.convex.site")).toBeInTheDocument();
    expect(card.getByText(/Storefront · 2 paths/)).toBeInTheDocument();
    expect(card.getByText(/Not linked to an app · 1 path/)).toBeInTheDocument();
    expect(card.getByText("2 apps")).toBeInTheDocument();
  });

  it("imports the live line: validates first, links entries to apps by their target, keeps the rest unlinked", async () => {
    const h = mountApp("demo");
    const card = await openCard(h);
    await h.user.click(card.getByRole("button", { name: "Import current JSON" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Import current JSON" }));
    const box = dialog.getByLabelText("Current CLIENT_IP_SECRETS");

    await h.user.click(box);
    await h.user.paste('{"happy-animal-123.convex.cloud":{"secret":"x","paths":["/a"]}}');
    expect(dialog.getByText("happy-animal-123.convex.cloud: HTTP actions live on .convex.site. Use happy-animal-123.convex.site.")).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Import" })).toBeDisabled();

    await h.user.clear(box);
    const live = JSON.stringify({
      "happy-animal-123.convex.site": { secret: "chat-secret-0123456789abcdef0123456789", paths: ["/quota-token"] },
      "zany-octopus-197.convex.site": { secret: "dev-secret-0123456789abcdef0123456789", paths: ["/quota-token", "/ip-debug"] },
    });
    await h.user.paste(live);
    expect(dialog.getByText("2 entries look good.")).toBeInTheDocument();
    await h.user.click(dialog.getByRole("button", { name: "Import" }));

    expect(await dialog.findByText("Imported entries")).toBeInTheDocument();
    expect(dialog.getByText("linked to Team chat")).toBeInTheDocument();
    expect(dialog.getByText("not linked to an app")).toBeInTheDocument();
    expect(dialog.getAllByText("Added")).toHaveLength(2);
    expect(h.server.state.clientIp.configs.find((c) => c.siteHost === "happy-animal-123.convex.site")?.deploymentGroup).toBe("grp-chat");
    await h.user.click(dialog.getByRole("button", { name: "Done" }));
    expect(card.getByText("4 apps")).toBeInTheDocument();

    // The chat app now opens with the imported entry.
    const { panel } = await openPanel("rt-5");
    expect(panel.getByLabelText("Secret")).toHaveValue("chat-secret-0123456789abcdef0123456789");
  });
});

describe("Deleting an app with a Real visitor IP entry", () => {
  async function setup(keep: boolean) {
    const h = mountApp("demo");
    const t = "2026-11-01T00:00:00.000Z";
    h.server.state.clientIp.configs.push({ id: "cip-notes", siteHost: "gentle-lark-318.convex.site", deploymentGroup: "grp-notes", paths: ["/a"], secret: "f".repeat(64), secretSetAt: t, createdAt: t, updatedAt: t });
    await loginAsDemo(h.user);
    const { dialog } = await openPanel("rt-9");
    await h.user.click(within(dialog).getByRole("button", { name: "Delete app…" }));
    const confirm = within(await screen.findByRole("dialog", { name: "Delete notes.proxy.example.com?" }));
    const box = confirm.getByRole("checkbox", { name: /Also remove its Real visitor IP setup/ });
    expect(box).toBeChecked();
    expect(confirm.getByText(/gentle-lark-318\.convex\.site leaves the combined CLIENT_IP_SECRETS line/)).toBeInTheDocument();
    if (keep) await h.user.click(box);
    await h.user.click(confirm.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(h.server.state.routes.some((r) => r.deploymentGroup === "grp-notes")).toBe(false));
    return h;
  }

  it("removes the entry too when asked (the default)", async () => {
    const h = await setup(false);
    await waitFor(() => expect(h.server.state.clientIp.configs.some((c) => c.id === "cip-notes")).toBe(false));
  });

  it("keeps it as unlinked when unticked", async () => {
    const h = await setup(true);
    expect(h.server.state.clientIp.configs.some((c) => c.id === "cip-notes")).toBe(true);
  });
});

describe("Apply to relay", () => {
  const LINE_BODY = "Replace the relay's CLIENT_IP_SECRETS with this line? It lists 2 apps: calm-otter-456.convex.site, lonely-heron-111.convex.site. Apps not in this list lose real visitor IP.";

  /** Mounts a demo whose saved line was never applied, opens an app's panel and returns its Real visitor IP section. */
  async function pendingPanel() {
    const h = mountApp("demo");
    h.server.state.clientIp.appliedVersion = null;
    h.server.state.clientIp.appliedAt = null;
    await loginAsDemo(h.user);
    return { h, ...(await openPanel("rt-1")) };
  }

  it("shows a primary button next to the combined line and keeps the manual fallback", async () => {
    const { panel } = await pendingPanel();
    const apply = panel.getByRole("button", { name: "Apply to relay" });
    expect(apply).toBeEnabled();
    expect(apply.className).toMatch(/bg-primary/);
    expect(panel.getByRole("button", { name: "Copy the whole CLIENT_IP_SECRETS line" })).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "I've updated the relay secret" })).toBeInTheDocument();
  });

  it("asks first with simple words; Cancel changes nothing", async () => {
    const { h, panel } = await pendingPanel();
    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    expect(dialog.getByText(LINE_BODY)).toBeInTheDocument();
    expect(dialog.getByText(/The relay restarts with the new secret in a few seconds\./)).toBeInTheDocument();
    expect(dialog.getByText(/Cloudflare makes and deploys a new version of the relay Worker/)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();
    await h.user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Apply to relay?" })).not.toBeInTheDocument());
    expect(h.server.state.clientIp.appliedVersion).toBeNull();
    expect(panel.getAllByText("Relay update needed").length).toBeGreaterThan(0);
  });

  it("is busy while Cloudflare answers, then closes, says 'Relay updated' and the line is up to date", async () => {
    const { h, panel } = await pendingPanel();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/client-ip/apply-relay") ? gate.then(() => h.server.fetch(input, init)) : h.server.fetch(input, init);
    vi.stubGlobal("fetch", slow);

    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    await h.user.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "Apply" })).toHaveAttribute("aria-busy", "true"));
    expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(h.server.state.clientIp.appliedVersion).toBeNull();

    release();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Apply to relay?" })).not.toBeInTheDocument());
    expect(await screen.findByText("Relay updated")).toBeInTheDocument();
    expect(h.server.state.clientIp.appliedVersion).not.toBeNull();
    await waitFor(() => expect(panel.getByText(/The relay has this version/)).toBeInTheDocument());
    expect(panel.queryByText("Relay update needed")).not.toBeInTheDocument();
    expect(panel.queryByText(/The line changed after you loaded it/)).not.toBeInTheDocument();
  });

  it("the 'changed since you copied it' hint goes away after a successful apply", async () => {
    const { h, panel } = await pendingPanel();
    // Mark with a stale version first: the server refuses and the hint shows.
    await h.user.click(panel.getByRole("button", { name: "I've updated the relay secret" }));
    await waitFor(() => expect(h.server.state.clientIp.appliedVersion).not.toBeNull());
    h.server.state.clientIp.appliedVersion = null; // pending again, as if the line had changed
    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    await h.user.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Apply to relay?" })).not.toBeInTheDocument());
    expect(panel.queryByText(/The line changed after you loaded it/)).not.toBeInTheDocument();
  });

  it("a line that changed while the window was open is refused; Apply is disabled until it is reopened", async () => {
    const { h, panel } = await pendingPanel();
    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    // Someone adds an app elsewhere after the window opened.
    const t = "2026-11-01T00:00:00.000Z";
    h.server.state.clientIp.configs.push({ id: "cip-new", siteHost: "gentle-lark-318.convex.site", deploymentGroup: null, paths: ["/a"], secret: "f".repeat(64), secretSetAt: t, createdAt: t, updatedAt: t });
    await h.user.click(dialog.getByRole("button", { name: "Apply" }));
    expect(await dialog.findByText("The line changed after you opened this. Close this window, check the new line, then apply it again.")).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(h.server.state.clientIp.appliedVersion).toBeNull();

    await h.user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(panel.getByText("3 apps")).toBeInTheDocument());
    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const again = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    expect(again.getByText(/It lists 3 apps: calm-otter-456\.convex\.site, gentle-lark-318\.convex\.site, lonely-heron-111\.convex\.site\./)).toBeInTheDocument();
    expect(again.getByRole("button", { name: "Apply" })).toBeEnabled();
  });

  it.each([
    [409, "client_ip_unreadable", /A saved secret can't be read/],
    [409, "client_ip_empty", /There is nothing to apply/],
    [409, "client_ip_too_big", /over Cloudflare's 5 KB limit/],
    [403, "missing_permission", /Account > Workers Scripts > Edit/],
    [404, "cloudflare_not_found", /Cloudflare can't find the relay Worker/],
  ])("shows a clear message for %i %s and stays open to retry", async (status, code, message) => {
    const { h, panel } = await pendingPanel();
    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    h.server.controls.failNext(status, code);
    await h.user.click(dialog.getByRole("button", { name: "Apply" }));
    expect(await dialog.findByText(message)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();
    expect(h.server.state.clientIp.appliedVersion).toBeNull();
    expect(screen.queryByText("Relay updated")).not.toBeInTheDocument();
  });

  it("an error without its own text shows the server's message and hint", async () => {
    const { h, panel } = await pendingPanel();
    await h.user.click(panel.getByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    h.server.controls.failNext(502, "cloudflare_unavailable");
    await h.user.click(dialog.getByRole("button", { name: "Apply" }));
    expect(await dialog.findByText("Forced failure for testing.")).toBeInTheDocument();
  });

  it("is also in Settings next to the combined line", async () => {
    const h = mountApp("demo");
    h.server.state.clientIp.appliedVersion = null;
    await loginAsDemo(h.user);
    window.location.hash = "#settings";
    const heading = await screen.findByRole("heading", { name: "Real visitor IP", level: 2 });
    const card = within(heading.closest("section, div.space-y-4") as HTMLElement);
    await h.user.click(await card.findByRole("button", { name: "Apply to relay" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to relay?" }));
    await h.user.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(h.server.state.clientIp.appliedVersion).not.toBeNull());
    expect(await card.findByText(/The relay has this version/)).toBeInTheDocument();
  });
});
