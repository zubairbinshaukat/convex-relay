import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { loginAsDemo, mountApp } from "./helpers";

async function openAdd(user: ReturnType<typeof mountApp>["user"]) {
  await loginAsDemo(user);
  window.location.hash = "#add";
  await user.click(await screen.findByRole("radio", { name: /example\.com/ }));
}

describe("add an app (F2)", () => {
  it("blocks Next with a visible reason for an invalid name (E1) and for a taken address (E2)", async () => {
    const { user } = mountApp("demo");
    await openAdd(user);
    await user.click(screen.getByRole("button", { name: "Next" }));
    const name = await screen.findByLabelText(/^Name/);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByText("Type a name for the address.", { selector: "p#add-blocker" })).toBeInTheDocument();

    await user.type(name, "-Bad_name");
    expect(await screen.findAllByText(/Use 1-63 lowercase letters/)).not.toHaveLength(0);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    await user.clear(name);
    await user.type(name, "shop"); // shop.proxy.example.com already exists in the demo data
    expect((await screen.findAllByText("That address is already in use.")).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Open the existing one" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    await user.clear(name);
    await user.type(name, "studio");
    // live preview of both hostnames
    expect(screen.getByText("studio.proxy.example.com")).toBeInTheDocument();
    expect(screen.getByText("studio-site.proxy.example.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("validates the target inline (E5) and probes it live", async () => {
    const { user } = mountApp("demo");
    await openAdd(user);
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText(/^Name/), "studio");
    await user.click(screen.getByRole("button", { name: "Next" }));

    const target = await screen.findByLabelText("Convex deployment");
    await user.type(target, "https://evil.example.com");
    expect(await screen.findAllByText(/does not look like a Convex address/)).not.toHaveLength(0);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    await user.clear(target);
    await user.type(target, "https://happy-animal-123.convex.cloud");
    expect(await screen.findByText("This Convex deployment is running", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("warns when the deployment is unreachable and needs an explicit 'save anyway' (E6)", async () => {
    const { user, server } = mountApp("demo");
    await openAdd(user);
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText(/^Name/), "ghost");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText("Convex deployment"), "deleted-thing-000");

    expect(await screen.findByText("We could not reach this Convex deployment", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    await user.click(screen.getByLabelText(/I understand, save it anyway/));
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Create" }));

    // The server accepted it because saveAnyway was sent.
    await waitFor(() => expect(server.state.routes.some((r) => r.hostname === "ghost.proxy.example.com")).toBe(true));
    expect(await screen.findByText("Creating your app", { selector: "h2" })).toBeInTheDocument();
  });

  it("creates the pair, then shows a live checklist, the 60-second note and env lines", async () => {
    const { user, server } = mountApp("demo", { certSeconds: 0 });
    await openAdd(user);
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText(/^Name/), "studio");
    await user.type(screen.getByLabelText(/Project name/), "Studio");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText("Convex deployment"), "happy-animal-123");
    await screen.findByText("This Convex deployment is running", {}, { timeout: 3000 });
    await user.click(screen.getByRole("button", { name: "Next" }));

    const review = await screen.findByRole("region", { name: "Check and create" }).catch(() => null);
    void review;
    expect(await screen.findByText("studio-site.proxy.example.com")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create" }));

    const list = await screen.findByRole("list", { name: "Health" });
    expect(within(list).getByText("Address registered")).toBeInTheDocument();
    expect(screen.getByText(/Live everywhere within about 60 seconds/)).toBeInTheDocument();
    expect(screen.getByText(/VITE_CONVEX_URL=https:\/\/studio\.proxy\.example\.com/)).toBeInTheDocument();
    expect(server.state.routes.filter((r) => r.deploymentGroup === server.state.routes.at(-1)!.deploymentGroup)).toHaveLength(2);
    expect(window.localStorage.getItem("relay.draft.add")).toBeNull();
  });

  it("shows server errors in plain language (E3 existing DNS record) and returns to the name step", async () => {
    const { user } = mountApp("demo");
    await openAdd(user);
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText(/^Name/), "dnsrecord");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText("Convex deployment"), "happy-animal-123");
    await screen.findByText("This Convex deployment is running", {}, { timeout: 3000 });
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Create" }));
    expect(await screen.findByText("Could not create it")).toBeInTheDocument();
    expect(screen.getByText(/already has a DNS record/)).toBeInTheDocument();
    expect(screen.getByText(/Delete that record in Cloudflare DNS/)).toBeInTheDocument();
    expect(await screen.findByLabelText(/^Name/)).toBeInTheDocument();
  });
});

