import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { FAST_POLL_MS, FAST_POLL_WINDOW_MS, SLOW_POLL_MS, isPending, pollDelay } from "../src/api/queries";
import { ROUTE_STATUSES } from "../src/api/types";
import { S } from "../src/strings";
import { EchBadge, StatusBadge, statusView } from "../src/ui/StatusBadge";

describe("status badge mapping", () => {
  it("maps every API status to a label, explanation and tone", () => {
    const expected = { active: "ok", pending_cert: "info", pending_dns: "warn", provisioning: "info", error: "bad", disabled: "neutral" } as const;
    for (const status of ROUTE_STATUSES) {
      const v = statusView(status);
      expect(v.tone).toBe(expected[status]);
      expect(v.label.length).toBeGreaterThan(2);
      expect(v.explain.length).toBeGreaterThan(20);
    }
  });
  it("uses the plain-language wording for pending certificates", () => {
    expect(statusView("pending_cert").label).toBe("Pending certificate");
    expect(statusView("pending_cert").explain).toContain("1-5 minutes");
  });
  it("shows the label as text (not colour alone) and the explanation on click", async () => {
    render(<StatusBadge status="pending_cert" />);
    const trigger = screen.getByRole("button", { name: /Pending certificate/ });
    expect(trigger).toHaveTextContent("Pending certificate");
    await userEvent.click(trigger);
    expect(await screen.findByText(/secure padlock/)).toBeInTheDocument();
  });
  it("renders the ECH warning badge with its explanation (E10)", async () => {
    render(<EchBadge />);
    await userEvent.click(screen.getByRole("button", { name: /ECH on/ }));
    expect(await screen.findByText(S.routes.echOn.explain)).toBeInTheDocument();
  });
});

describe("polling rules (E8, E9)", () => {
  it("polls every 15 s for 10 minutes, then every 5 minutes", () => {
    const t0 = 1_000_000;
    expect(pollDelay(t0, t0)).toBe(FAST_POLL_MS);
    expect(pollDelay(t0, t0 + FAST_POLL_WINDOW_MS - 1)).toBe(FAST_POLL_MS);
    expect(pollDelay(t0, t0 + FAST_POLL_WINDOW_MS)).toBe(SLOW_POLL_MS);
    expect(FAST_POLL_MS).toBe(15_000);
    expect(SLOW_POLL_MS).toBe(300_000);
  });
  it("treats provisioning, pending_cert and pending_dns as waiting, and never gives up on pending_dns", () => {
    expect(isPending("provisioning") && isPending("pending_cert") && isPending("pending_dns")).toBe(true);
    expect(isPending("active") || isPending("error") || isPending("disabled")).toBe(false);
  });
});
