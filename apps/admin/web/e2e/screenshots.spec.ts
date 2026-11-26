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

test.describe.configure({ mode: "serial" });

test("desktop (1280): routes, detail, add, domains, activity, settings, guide", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await shot(page, "login");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes");
  await page.getByRole("link", { name: "Open details for quiz.proxy.example.com" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, "route-detail");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add an app" }).click();
  await page.getByRole("radio", { name: /example\.com/ }).check();
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("shop");
  await page.waitForTimeout(300);
  await shot(page, "add-app-name");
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

test("dark mode and mobile (360)", async ({ browser }) => {
  const dark = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "dark", reducedMotion: "reduce" });
  let page = await dark.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes-dark");
  await dark.close();

  const mobile = await browser.newContext({ viewport: { width: 360, height: 760 }, deviceScaleFactor: 2, hasTouch: true, reducedMotion: "reduce" });
  page = await mobile.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes-mobile");
  await page.getByRole("link", { name: "Open details for quiz.proxy.example.com" }).click();
  await page.waitForTimeout(500);
  await shot(page, "route-detail-mobile");
  await page.keyboard.press("Escape");
  await page.evaluate(() => (location.hash = "#domains"));
  await page.waitForTimeout(500);
  await shot(page, "domains-mobile");
  // No horizontal scrolling at 360 px.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await mobile.close();
});

test("tablet (768)", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 768, height: 900 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/?scenario=demo&latency=0&cert=600");
  await login(page);
  await page.waitForTimeout(500);
  await shot(page, "routes-tablet");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await ctx.close();
});


