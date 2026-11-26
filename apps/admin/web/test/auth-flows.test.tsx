import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DEMO } from "../src/mock/server";
import { loginAsDemo, mountApp } from "./helpers";

describe("login", () => {
  it("shows one generic message for a wrong code, then signs in", async () => {
    const { user } = mountApp("demo");
    await user.type(await screen.findByLabelText("Username"), "demo");
    await user.type(screen.getByLabelText("Password"), DEMO.password);
    await user.type(screen.getByLabelText(/6-digit code/), "000000");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Invalid username, password or code.")).toBeInTheDocument();
    await user.type(screen.getByLabelText(/6-digit code/), DEMO.code);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Your apps" })).toBeInTheDocument();
  });

  it("locks the form with a countdown after repeated failures (429 + Retry-After)", async () => {
    const { user } = mountApp("demo");
    await user.type(await screen.findByLabelText("Username"), "demo");
    await user.type(screen.getByLabelText("Password"), "wrong-password-1");
    for (let i = 0; i < 5; i += 1) {
      await user.type(screen.getByLabelText(/6-digit code/), "111111");
      await user.click(screen.getByRole("button", { name: /Sign in/ }));
      await waitFor(() => expect(screen.getByLabelText(/6-digit code/)).toHaveValue(""));
    }
    expect(await screen.findByText("Too many attempts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Try again in/ })).toBeDisabled();
  });

  it("accepts a recovery code instead of the authenticator code", async () => {
    const { user } = mountApp("demo");
    await user.type(await screen.findByLabelText("Username"), "demo");
    await user.type(screen.getByLabelText("Password"), DEMO.password);
    await user.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    await user.type(screen.getByLabelText("Recovery code"), DEMO.recoveryCode);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Your apps" })).toBeInTheDocument();
  });
});

describe("first-time setup wizard", () => {
  it("walks token -> account -> QR -> code -> backup codes -> login", async () => {
    const { user } = mountApp("setup");
    expect(await screen.findByRole("heading", { level: 1, name: "Set up your admin account" })).toBeInTheDocument();

    await user.type(screen.getByLabelText("Setup token"), DEMO.setupToken);
    await user.click(screen.getByRole("button", { name: "Continue" }));

    await user.type(await screen.findByLabelText("Username"), "owner");
    await user.type(screen.getByLabelText("Password"), "short");
    expect(screen.getByText(/Use at least 12 characters/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "a-long-enough-pass-1");
    await user.type(screen.getByLabelText("Type the password again"), "different-pass-123");
    expect(screen.getByText("The two passwords do not match.")).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Type the password again"));
    await user.type(screen.getByLabelText("Type the password again"), "a-long-enough-pass-1");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    // The QR code is drawn locally as an SVG; the secret is also shown as text for manual entry.
    expect(await screen.findByRole("img", { name: "QR code for your authenticator app" })).toBeInTheDocument();
    await user.click(screen.getByText("Can't scan? Type this key instead"));
    expect(screen.getByText(DEMO.totpSecret)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Enter the 6-digit code it shows"), "000000");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("That code is not valid.")).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Enter the 6-digit code it shows"));
    await user.type(screen.getByLabelText("Enter the 6-digit code it shows"), DEMO.code);
    await user.click(screen.getByRole("button", { name: "Continue" }));

    const list = await screen.findByRole("list", { name: "Save your backup codes" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    const finish = screen.getByRole("button", { name: "Finish setup" });
    expect(finish).toBeDisabled();
    await user.click(screen.getByLabelText("I saved these backup codes somewhere safe"));
    expect(finish).toBeEnabled();
    await user.click(finish);

    expect(await screen.findByText(/Setup complete/)).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toHaveValue("owner");
  });

  it("goes back to the token step when the setup token is wrong", async () => {
    const { user } = mountApp("setup");
    await user.type(await screen.findByLabelText("Setup token"), "not-the-token");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.type(await screen.findByLabelText("Username"), "owner");
    await user.type(screen.getByLabelText("Password"), "a-long-enough-pass-1");
    await user.type(screen.getByLabelText("Type the password again"), "a-long-enough-pass-1");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Invalid setup token.")).toBeInTheDocument();
    expect(screen.getByLabelText("Setup token")).toBeInTheDocument();
  });
});

describe("session expiry (E19)", () => {
  it("returns to login and shows no data when a call answers 401", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    await screen.findByText("shop.proxy.example.com");
    server.controls.expireSession();
    await user.click(screen.getAllByRole("button", { name: "Test now" })[0]!);
    expect(await screen.findByText(/Your session ended/)).toBeInTheDocument();
    expect(screen.queryByText("shop.proxy.example.com")).not.toBeInTheDocument();
  });

  it("keeps the add-an-app draft across an expired session", async () => {
    const { user, server } = mountApp("demo");
    await loginAsDemo(user);
    window.location.hash = "#add";
    await user.click(await screen.findByLabelText(/example\.com/, { selector: "input" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByLabelText(/^Name/), "studio");
    server.controls.expireSession();
    await user.click(screen.getByRole("button", { name: "Next" })); // step 3 => probe not run yet; next moves on
    await user.type(await screen.findByLabelText("Convex deployment"), "happy-animal-123");
    // a protected call now answers 401 (the probe) -> back to login
    expect(await screen.findByText(/Your session ended/)).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem("relay.draft.add") ?? "{}")).toMatchObject({ name: "studio" });
  });
});


