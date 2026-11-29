import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// WCAG 2.x A/AA automated checks (colour contrast, names, roles, landmarks) in both themes on the main screens.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function login(page: Page) {
  await page.getByRole("textbox", { name: "Username" }).fill("demo");
  await page.getByLabel("Password").fill("demo-password-123");
  await page.getByLabel(/6-digit code/).fill("123456");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

async function audit(page: Page, label: string) {
  await page.waitForTimeout(400);
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const summary = results.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
  expect(summary, `${label} should have no WCAG A/AA violations`).toEqual([]);
}

for (const scheme of ["light", "dark"] as const) {
  test(`no automated WCAG AA violations (${scheme})`, async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: scheme, reducedMotion: "reduce", viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto("/?scenario=demo&latency=0&cert=600");
    await audit(page, "login");
    await login(page);
    await audit(page, "routes");
    await page.getByRole("link", { name: "Open details for shop.proxy.example.com" }).click();
    await audit(page, "route detail");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Add an app" }).click();
    await audit(page, "add drawer");
    await page.getByRole("radio", { name: /example\.com/ }).check();
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("studio");
    await audit(page, "add drawer name");
    await page.keyboard.press("Escape");
    for (const section of ["domains", "activity", "settings"]) {
      await page.evaluate((h) => (location.hash = h), `#${section}`);
      await audit(page, section);
    }
    await page.evaluate(() => (location.hash = "#domains"));
    await page.getByRole("button", { name: "Check the setup" }).first().click();
    await expect(page.getByText("The host zone is ready")).toBeVisible();
    await page.getByText("Show the exact steps and values").click();
    await audit(page, "domains with the host zone checklist");
    await page.getByRole("button", { name: "Connect your own domain" }).click();
    await audit(page, "add external domain dialog");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Open the DNS guide" }).click();
    await audit(page, "guide step 1");
    await page.getByRole("tab", { name: "Spaceship" }).click();
    await audit(page, "guide provider tab");
    await page.getByRole("button", { name: "Next" }).click();
    await audit(page, "guide open DNS settings");
    await page.getByRole("button", { name: "Next" }).click();
    await audit(page, "guide records");
    await page.getByRole("button", { name: "Next" }).click();
    await audit(page, "guide check");
    await page.keyboard.press("Escape");
    await page.evaluate(() => (location.hash = "#route/rt-5"));
    await audit(page, "route detail while waiting");
    // An external app: the DNS records card, with its status words and copy buttons.
    const rid = await page.evaluate(async () => {
      const res = await fetch("/api/deployments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domainId: "ext-demo", name: "quiz", target: "happy-animal-123", includeSite: false }) });
      return ((await res.json()) as { routes: Array<{ id: string }> }).routes[0]!.id;
    });
    await page.evaluate((id) => (location.hash = `#route/${id}`), rid);
    await expect(page.getByRole("heading", { name: "DNS records for this address" })).toBeVisible();
    await audit(page, "external route detail with the records card");
    await ctx.close();
  });

  test(`Real visitor IP screens have no automated WCAG AA violations (${scheme})`, async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: scheme, reducedMotion: "reduce", viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto("/?scenario=demo&latency=0&cert=600");
    await login(page);
    // Saved state (storefront), with the secret shown and the agent steps open.
    await page.evaluate(() => (location.hash = "#route/rt-1"));
    const panel = page.locator("section", { has: page.getByRole("heading", { name: "Real visitor IP" }) });
    await expect(panel.getByLabel("Secret", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Show the secret" }).first().click();
    await panel.getByText("Settings and steps").click();
    await audit(page, "Real visitor IP saved");
    await panel.getByRole("button", { name: "Rotate", exact: true }).click();
    await audit(page, "rotate confirm");
    await page.getByRole("button", { name: "Cancel" }).click();
    // Not saved yet (team chat): the setup flow.
    await page.evaluate(() => (location.hash = "#route/rt-5"));
    const fresh = page.locator("section", { has: page.getByRole("heading", { name: "Real visitor IP" }) });
    await fresh.getByText("Set it up").click();
    await audit(page, "Real visitor IP setup");
    await page.keyboard.press("Escape");
    // Account level: the Settings card and the import dialog.
    await page.evaluate(() => (location.hash = "#settings"));
    await page.getByRole("button", { name: "Import current JSON" }).click();
    await page.getByLabel("Current CLIENT_IP_SECRETS").fill("{nope");
    await audit(page, "import dialog with an error");
    await ctx.close();
  });

  test(`first run and setup screens have no automated WCAG AA violations (${scheme})`, async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: scheme, reducedMotion: "reduce", viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto("/?scenario=setup&latency=0");
    await expect(page.getByRole("heading", { name: "Set up your admin account" })).toBeVisible();
    await audit(page, "setup wizard");
    await page.goto("/?scenario=fresh&latency=0");
    await login(page);
    await audit(page, "first run");
    await ctx.close();
  });
}

test("mobile 360: bottom tabs, no horizontal scroll, 44px targets", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 760 }, hasTouch: true, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await login(page);
  await expect(page.getByRole("navigation", { name: "Main sections" }).last()).toBeVisible();
  const small = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("button, a[href], [role=tab], [role=radio], [role=switch], select, input:not([type=hidden])")]
      .filter((el) => el.offsetParent !== null && !el.closest("[inert]") && !el.classList.contains("sr-only"))
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && (r.height < 43.5 || r.width < 43.5))
      .map(({ el, r }) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`),
  );
  // Inline text links inside sentences are exempt (WCAG 2.5.8 inline exception); everything else must be >= 44 px.
  console.log("small targets:", small);
  expect(small.filter((s) => !s.startsWith("a "))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await ctx.close();
});

