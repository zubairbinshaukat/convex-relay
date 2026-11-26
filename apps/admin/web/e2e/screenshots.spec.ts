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
  await shot(page, "routes-full", true);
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
  await page.getByRole("button", { name: "See how the guide works" }).click();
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
  await page.getByRole("button", { name: "Add and open the guide" }).click();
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
  await page.getByRole("button", { name: "See how the guide works" }).click();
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
  await page.getByRole("button", { name: "See how the guide works" }).click();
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
