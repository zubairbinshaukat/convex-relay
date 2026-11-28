import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  CLIENT_IP_ENV_VAR,
  buildAgentPrompt,
  buildClientIpEntry,
  checkSecret,
  checkSiteHost,
  convexEnvCommand,
  debugPathFor,
  generateSecret,
  parsePaths,
  siteHostFromTarget,
} from "../src/lib/clientIp";
import { loginAsDemo, mountApp } from "./helpers";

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

describe("parsePaths", () => {
  it("splits on lines, commas and spaces, dedupes and keeps order", () => {
    expect(parsePaths("/quota-token\n/contact, /quota-token  /ip-debug\n")).toEqual({ paths: ["/quota-token", "/contact", "/ip-debug"], invalid: [] });
    expect(parsePaths("")).toEqual({ paths: [], invalid: [] });
  });
  it("rejects anything that is not an exact path", () => {
    expect(parsePaths("quota /a?b=1 /c#x https://x/y /ok")).toEqual({ paths: ["/ok"], invalid: ["quota", "/a?b=1", "/c#x", "https://x/y"] });
  });
});

describe("secrets", () => {
  it("generates 32 random bytes as 64 hex characters", () => {
    const a = generateSecret();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(generateSecret()).not.toBe(a);
    expect(generateSecret(4, (buf) => buf.fill(10))).toBe("0a0a0a0a");
    expect(checkSecret(a)).toBeNull();
  });
  it("checks typed secrets", () => {
    expect(checkSecret("")).toBe("empty");
    expect(checkSecret("short_one")).toBe("short");
    expect(checkSecret(`${"a".repeat(40)} b`)).toBe("chars");
    expect(checkSecret(`${"a".repeat(40)}"`)).toBe("chars");
  });
});

describe("buildClientIpEntry", () => {
  it("is one line of JSON in the shape the relay parses", () => {
    const entry = buildClientIpEntry("happy-cat-123.convex.site", "s3cr3t", ["/quota-token", "/ip-debug"]);
    expect(entry).not.toContain("\n");
    expect(JSON.parse(entry)).toEqual({ "happy-cat-123.convex.site": { secret: "s3cr3t", paths: ["/quota-token", "/ip-debug"] } });
  });
  it("builds the dev env command", () => {
    expect(convexEnvCommand("abc")).toBe(`npx convex env set ${CLIENT_IP_ENV_VAR} abc`);
  });
});

describe("buildAgentPrompt", () => {
  const secret = generateSecret();
  const prompt = buildAgentPrompt({ host: "happy-cat-123.convex.site", paths: ["/quota-token", "/ip-debug"], relayHosts: ["app-site.proxy.example.com"] });

  it("names the host, paths, env var, headers and relay address, and never a secret", () => {
    expect(prompt).toContain("happy-cat-123.convex.site");
    expect(prompt).toContain("/quota-token, /ip-debug");
    expect(prompt).toContain("RELAY_CLIENT_IP_SECRET");
    expect(prompt).toContain("x-qs-client-ip");
    expect(prompt).toContain("x-qs-relay-secret");
    expect(prompt).toContain("curl -s https://app-site.proxy.example.com/ip-debug");
    expect(prompt).toContain("curl -s https://happy-cat-123.convex.site/ip-debug");
    expect(prompt).not.toContain(secret);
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

describe("Real visitor IP panel", () => {
  it("prefills the .site host, builds the entry after Generate and keeps the secret out of the instructions", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#route/rt-1";
    const dialog = await screen.findByRole("dialog");
    const section = (await within(dialog).findByRole("heading", { name: "Real visitor IP" })).closest("section")!;
    const panel = within(section);
    expect(panel.getByText(/Convex sees the relay's address/, { selector: "dd" })).toBeInTheDocument();

    await user.click(panel.getByText("Set it up"));
    expect(panel.getByLabelText("Convex site host")).toHaveValue("calm-otter-456.convex.site");
    expect(panel.getByText(/Add at least one path and a secret/)).toBeInTheDocument();

    await user.type(panel.getByLabelText(/Paths that need the real IP/), "/quota-token{enter}/ip-debug");
    await user.click(panel.getByRole("button", { name: "Generate" }));
    const secret = (panel.getByLabelText("Secret") as HTMLInputElement).value;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);

    const entry = panel.getByLabelText("Entry for CLIENT_IP_SECRETS");
    expect(JSON.parse(entry.textContent ?? "")).toEqual({ "calm-otter-456.convex.site": { secret, paths: ["/quota-token", "/ip-debug"] } });
    expect(panel.getByLabelText("Convex command (dev)")).toHaveTextContent(`npx convex env set RELAY_CLIENT_IP_SECRET ${secret}`);

    const instructions = panel.getByLabelText("Show the instructions");
    expect(instructions.textContent).toContain("https://shop-site.proxy.example.com/ip-debug");
    expect(instructions.textContent).not.toContain(secret);
    expect(panel.getByRole("button", { name: /Copy instructions for your AI agent/ })).toBeEnabled();
  });

  it("refuses a .convex.cloud host with a suggestion", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#route/rt-1";
    const dialog = await screen.findByRole("dialog");
    const section = within((await within(dialog).findByRole("heading", { name: "Real visitor IP" })).closest("section")!);
    await user.click(section.getByText("Set it up"));
    const host = section.getByLabelText("Convex site host");
    await user.clear(host);
    await user.type(host, "calm-otter-456.convex.cloud");
    expect(section.getByText("HTTP actions live on .convex.site. Use calm-otter-456.convex.site.")).toBeInTheDocument();
    expect(section.queryByRole("button", { name: /Copy instructions/ })).not.toBeInTheDocument();
  });
});
