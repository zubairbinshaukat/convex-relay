import { existsSync } from "node:fs";
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AGENT_GUIDE_PATH, buildAgentMessage } from "../src/lib/agentMessage";
import { loginAsDemo, mountApp } from "./helpers";

describe("message for a coding agent", () => {
  const base = { origin: "https://proxy.example.com", deployment: "calm-otter-456", cloudHost: "shop.proxy.example.com" };

  it("links the guide and maps each address to the URL it replaces", () => {
    const text = buildAgentMessage({ ...base, siteHost: "shop-site.proxy.example.com" });
    expect(text).toContain("https://proxy.example.com/llms.txt");
    expect(text).toContain("https://shop.proxy.example.com replaces https://calm-otter-456.convex.cloud");
    expect(text).toContain("https://shop-site.proxy.example.com replaces https://calm-otter-456.convex.site");
  });

  it("says so when there is no .site address", () => {
    expect(buildAgentMessage({ ...base, siteHost: null })).toContain("There is no .site proxy address");
  });

  it("links to a guide file that exists", () => {
    expect(existsSync(`public${AGENT_GUIDE_PATH}`)).toBe(true);
  });

  it("follows the address picker in the app details", async () => {
    const { user } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#route/rt-1";
    const dialog = await screen.findByRole("dialog");
    const block = await within(dialog).findByLabelText("Message for your AI agent");
    expect(block).toHaveTextContent("https://shop.proxy.example.com replaces");
    await user.selectOptions(within(dialog).getByLabelText("Show lines for"), "shop.relay.example.net");
    expect(block).toHaveTextContent("https://shop.relay.example.net replaces");
  });
});