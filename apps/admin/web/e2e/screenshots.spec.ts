import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

// Regenerates the README screenshots from the mock-driven UI: `pnpm --filter @convex-relay/admin-web screenshots`.
const OUT = path.resolve(import.meta.dirname, "../../../../docs/screenshots");
const shot = (page: Page, name: string, fullPage = false) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage, animations: "disabled" });

async function login(page: Page) {
  await page.getByRole("textbox", { name: "Username" }).fill("demo");
  await page.getByLabel("Password").fill("demo-password-123");
  await page.getByLabel(/6-digit code/).fill("123456");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test.describe.configure({ mode: "serial" });

test("desktop (1280): sign in, apps, detail, add, domains, guide, activity, settings", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await shot(page, "login");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes");
  await page.getByRole("link", { name: "Open details for shop.proxy.example.com" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, "route-detail");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add an app" }).click();
  await page.getByRole("radio", { name: /example\.com/ }).check();
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("studio");
  await page.waitForTimeout(300);
  await shot(page, "add-app-name");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Convex deployment" }).fill("happy-animal-123");
  await expect(page.getByText("This Convex deployment is running")).toBeVisible();
  await shot(page, "add-app-target");
  await page.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(300);
  await shot(page, "add-app-review");
  await page.keyboard.press("Escape");
  await page.evaluate(() => (location.hash = "#domains"));
  await page.waitForTimeout(500);
  await shot(page, "domains");
  await page.getByRole("button", { name: "Open the DNS guide" }).click();
  await page.getByRole("tab", { name: "Namecheap" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-providers");
  await page.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-open-dns");
  await page.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-records");
  await page.keyboard.press("Escape");
  await page.evaluate(() => (location.hash = "#activity"));
  await page.waitForTimeout(500);
  await shot(page, "activity");
  await page.evaluate(() => (location.hash = "#settings"));
  await page.waitForTimeout(500);
  await shot(page, "settings");
  await ctx.close();
});

test("guide with a real route: waiting, then live", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600#domains");
  await login(page);
  await page.getByRole("button", { name: "Connect your own domain" }).click();
  await page.getByRole("dialog").getByLabel("Your domain").fill("myapp.dev");
  await page.getByRole("button", { name: "Add domain" }).click();
  await expect(page.getByRole("dialog").getByText("The host zone is ready")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Add an app on this domain" }).click();
  const drawer = page.getByRole("dialog", { name: "Add an app" });
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("textbox", { name: "Name", exact: true }).fill("booking");
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByLabel(/Also create the webhook/).uncheck();
  await drawer.getByRole("textbox", { name: "Convex deployment" }).fill("happy-animal-123");
  await expect(drawer.getByText("This Convex deployment is running")).toBeVisible();
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("button", { name: "Create" }).click();
  await page.getByRole("button", { name: "Open the app" }).click();
  await page.getByRole("dialog", { name: "booking.proxy.myapp.dev" }).getByRole("button", { name: "Open the setup guide" }).click();
  const guide = page.getByRole("dialog", { name: "Connect your own domain" });
  await guide.getByRole("tab", { name: "Porkbun" }).click();
  for (let i = 0; i < 3; i += 1) await guide.getByRole("button", { name: "Next" }).click();
  await guide.getByRole("button", { name: "Check now" }).click();
  await guide.getByRole("button", { name: "Check now" }).click();
  await guide.getByRole("button", { name: "Check now" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-check");
  for (let i = 0; i < 5; i += 1) await guide.getByRole("button", { name: "Check now" }).click();
  await expect(guide.getByText("Everything is active.")).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-done");
  await ctx.close();
});

test("first run, setup wizard and dark mode", async ({ browser }) => {
  const light = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "reduce" });
  let page = await light.newPage();
  await page.goto("/?scenario=fresh&latency=0");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "first-run", true);
  await page.goto("/?scenario=setup&latency=0");
  await expect(page.getByRole("heading", { name: "Set up your admin account" })).toBeVisible();
  await shot(page, "setup");
  await light.close();

  const dark = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "dark", reducedMotion: "reduce" });
  page = await dark.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await shot(page, "login-dark");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes-dark");
  await page.getByRole("link", { name: "Open details for shop.proxy.example.com" }).click();
  await page.waitForTimeout(500);
  await shot(page, "route-detail-dark");
  await page.keyboard.press("Escape");
  await page.evaluate(() => (location.hash = "#domains"));
  await page.getByRole("button", { name: "Open the DNS guide" }).click();
  for (let i = 0; i < 2; i += 1) await page.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-records-dark");
  await dark.close();
});

test("mobile (360)", async ({ browser }) => {
  const mobile = await browser.newContext({ viewport: { width: 360, height: 760 }, deviceScaleFactor: 2, hasTouch: true, reducedMotion: "reduce" });
  const page = await mobile.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await shot(page, "login-mobile");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes-mobile");
  await noOverflow(page);
  await page.getByRole("link", { name: "Open details for shop.proxy.example.com" }).click();
  await page.waitForTimeout(500);
  await shot(page, "route-detail-mobile");
  await page.keyboard.press("Escape");
  await page.evaluate(() => (location.hash = "#domains"));
  await page.waitForTimeout(500);
  await shot(page, "domains-mobile");
  await noOverflow(page);
  await page.getByRole("button", { name: "Open the DNS guide" }).click();
  for (let i = 0; i < 2; i += 1) await page.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(300);
  await shot(page, "guide-records-mobile");
  await mobile.close();
});

test("tablet (768)", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 768, height: 900 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes-tablet");
  await noOverflow(page);
  await ctx.close();
});

test("external domains (Mode B): checklist, add dialog, records card, reminder", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600#domains");
  await login(page);
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: "Check the setup" }).first().click();
  await expect(page.getByText("The host zone is ready")).toBeVisible();
  await page.getByRole("heading", { name: "Domains managed elsewhere" }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot(page, "external-domains");

  // Adding a domain on a host zone that is not set up shows every open item with its fix.
  await page.getByRole("button", { name: "Connect your own domain" }).click();
  const add = page.getByRole("dialog", { name: "Connect your own domain" });
  await add.getByLabel("Your domain").fill("shop-example.dev");
  await add.getByLabel("Host zone").selectOption({ label: "example.net" });
  await page.waitForTimeout(200);
  await shot(page, "external-add-domain");
  await add.getByRole("button", { name: "Add domain" }).click();
  await expect(page.getByRole("dialog").getByText("The host zone needs setup")).toBeVisible();
  await page.waitForTimeout(300);
  await shot(page, "external-host-zone-setup");
  await ctx.close();

  // An app on the external domain: the DNS record to add (a fresh page, so no toast is left over).
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "reduce" });
  const page2 = await ctx2.newPage();
  await page2.goto("/?scenario=demo&latency=0&cert=600#routes");
  await login(page2);
  const id = await page2.evaluate(async () => {
    const res = await fetch("/api/deployments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domainId: "ext-demo", name: "quiz", target: "happy-animal-123", includeSite: false }) });
    return ((await res.json()) as { routes: Array<{ id: string }> }).routes[0]!.id;
  });
  await page2.evaluate((rid) => (location.hash = `#route/${rid}`), id);
  await expect(page2.getByRole("heading", { name: "DNS records for this address" })).toBeVisible();
  await page2.waitForTimeout(500);
  await shot(page2, "external-route-detail");
  await ctx2.close();

  const mobile = await browser.newContext({ viewport: { width: 360, height: 760 }, deviceScaleFactor: 2, hasTouch: true, reducedMotion: "reduce" });
  const m = await mobile.newPage();
  await m.goto("/?scenario=demo&latency=0&cert=600#domains");
  await login(m);
  await m.getByRole("button", { name: "Check the setup" }).first().click();
  await expect(m.getByText("The host zone is ready")).toBeVisible();
  await m.waitForTimeout(300);
  await noOverflow(m);
  await shot(m, "external-domains-mobile");
  await mobile.close();
});