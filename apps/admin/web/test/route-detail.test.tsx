import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { loginAsDemo, mountApp } from "./helpers";

async function openRoute(user: ReturnType<typeof mountApp>["user"], id: string) {
  await loginAsDemo(user);
  window.location.hash = `#route/${id}`;
  return screen.findByRole("dialog");
}

describe("route detail (F3)", () => {
  it("shows health, connect lines with a hostname picker, and the list of addresses", async () => {
    const { user } = mountApp("demo");
    const dialog = await openRoute(user, "rt-1");
    expect(await within(dialog).findByText("Address registered")).toBeInTheDocument();
    expect(within(dialog).getByText("ECH turned off")).toBeInTheDocument();
    expect(within(dialog).getByText(/VITE_CONVEX_URL=https:\/\/quiz\.proxy\.example\.com/)).toBeInTheDocument();
    // picker switches the env lines to another alias
    await user.selectOptions(within(dialog).getByLabelText("Show lines for"), "quiz.relay.example-quiz.dev");
    expect(within(dialog).getByText(/VITE_CONVEX_URL=https:\/\/quiz\.relay\.example-quiz\.dev/)).toBeInTheDocument();
    // hostnames list: primary marked, alias with ECH warning shortcut (E24) and last-seen (E25)
    const aliases = within(dialog).getByRole("heading", { name: "Addresses" }).closest("section")!;
    expect(within(aliases).getByText("Primary")).toBeInTheDocument();
    expect(within(aliases).getByText("Turn off ECH")).toBeInTheDocument();
    expect(within(aliases).getAllByText(/Last used|No traffic seen yet/).length).toBeGreaterThan(0);
  });

  it("re-checks on demand", async () => {
    const { user, server } = mountApp("demo");
    const dialog = await openRoute(user, "rt-5");
    await user.click(await within(dialog).findByRole("button", { name: "Re-check now" }));
    await waitFor(() => expect(server.state.routes.find((r) => r.id === "rt-5")!.checkedMs).not.toBeNull());
  });

  it("keeps the user's edit and offers a reload when the route changed elsewhere (E14)", async () => {
    const { user, server } = mountApp("demo");
    const dialog = await openRoute(user, "rt-1");
    const label = await within(dialog).findByLabelText(/^Project name/);
    await user.clear(label);
    await user.type(label, "Quiz renamed");
    server.controls.touchRoute("rt-1"); // somebody else saved first

    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(await within(dialog).findByText("This changed somewhere else")).toBeInTheDocument();
    expect(label).toHaveValue("Quiz renamed"); // the draft survives

    await user.click(within(dialog).getByRole("button", { name: "Reload the latest version" }));
    await waitFor(() => expect(within(dialog).queryByText("This changed somewhere else")).not.toBeInTheDocument());
    expect(label).toHaveValue("Quiz renamed");
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(server.state.routes.find((r) => r.id === "rt-1")!.projectLabel).toBe("Quiz renamed"));
  });

  it("asks for confirmation that lists every alias before changing the target (E23)", async () => {
    const { user, server } = mountApp("demo");
    const dialog = await openRoute(user, "rt-1");
    const target = await within(dialog).findByLabelText(/^Convex backend/);
    await user.clear(target);
    await user.type(target, "brave-fox-042");
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    const confirm = (await screen.findAllByRole("dialog")).at(-1)!;
    expect(within(confirm).getByText("Change the Convex backend?")).toBeInTheDocument();
    for (const host of ["quiz.proxy.example.com", "quiz-site.proxy.example.com", "quiz.relay.example-quiz.dev", "quiz-site.relay.example-quiz.dev"]) {
      expect(within(confirm).getByText(host)).toBeInTheDocument();
    }
    await user.click(within(confirm).getByRole("button", { name: "Change it for all" }));
    await waitFor(() => {
      const group = server.state.routes.filter((r) => r.deploymentGroup === "grp-quiz");
      expect(group.every((r) => r.targetUrl.includes("brave-fox-042"))).toBe(true);
    });
  });

  it("asks which hostname becomes primary before removing the primary one (E22)", async () => {
    const { user, server } = mountApp("demo");
    const dialog = await openRoute(user, "rt-1");
    const aliases = (await within(dialog).findByRole("heading", { name: "Addresses" })).closest("section")!;
    await user.click(within(aliases).getAllByRole("button", { name: "Remove" })[0]!); // primary comes first
    const confirm = (await screen.findAllByRole("dialog")).at(-1)!;
    expect(within(confirm).getByText("Choose the new primary address")).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Remove and switch" }));
    await waitFor(() => {
      const left = server.state.routes.filter((r) => r.deploymentGroup === "grp-quiz");
      expect(left.map((r) => r.hostname)).toEqual(["quiz.relay.example-quiz.dev", "quiz-site.relay.example-quiz.dev"]);
      expect(left.every((r) => r.isPrimary)).toBe(true);
    });
  });

  it("blocks removing the last hostname and offers to delete the deployment (E21)", async () => {
    const { user } = mountApp("demo");
    const dialog = await openRoute(user, "rt-5"); // notes: a single address
    const aliases = (await within(dialog).findByRole("heading", { name: "Addresses" })).closest("section")!;
    await user.click(within(aliases).getByRole("button", { name: "Remove" }));
    const confirm = (await screen.findAllByRole("dialog")).at(-1)!;
    expect(within(confirm).getByText("This is the only address")).toBeInTheDocument();
    expect(within(confirm).getByRole("button", { name: "Delete the app…" })).toBeInTheDocument();
  });

  it("explains the consequences before deleting, and lists the addresses that go away", async () => {
    const { user, server } = mountApp("demo");
    const dialog = await openRoute(user, "rt-5");
    await user.click(await within(dialog).findByRole("button", { name: "Delete app…" }));
    const confirm = (await screen.findAllByRole("dialog")).at(-1)!;
    expect(within(confirm).getByText(/will stop working right away/)).toBeInTheDocument();
    expect(within(confirm).getByText("notes.proxy.example.com")).toBeInTheDocument();
    expect(within(confirm).getByText("notes-site.proxy.example.com")).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(server.state.routes.some((r) => r.deploymentGroup === "grp-notes")).toBe(false));
  });
});

