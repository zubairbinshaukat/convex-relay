import { expect, test, type Page } from "@playwright/test";

// These flows run against the in-browser mock API (see src/mock/server.ts); no backend or Cloudflare account needed.
const DEMO = { user: "demo", password: "demo-password-123", code: "123456", setupToken: "demo-setup-token-0123456789abcdef" };

async function login(page: Page, username = DEMO.user, password = DEMO.password) {
  await page.getByRole("textbox", { name: "Username" }).fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByLabel(/6-digit code/).fill(DEMO.code);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

test("setup wizard, then login", async ({ page }) => {
  await page.goto("/?scenario=setup&latency=0");
  await expect(page.getByRole("heading", { name: "Set up your admin account" })).toBeVisible();
  await expect(page).toHaveURL(/\/setup$/);

  await page.getByRole("textbox", { name: "Setup token" }).fill(DEMO.setupToken);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("textbox", { name: "Username" }).fill("owner");
  await page.getByLabel("Password", { exact: true }).fill("a-long-enough-pass-1");
  await page.getByLabel("Type the password again").fill("a-long-enough-pass-1");
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  await page.getByLabel("Enter the 6-digit code it shows").fill(DEMO.code);
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("list", { name: "Save your backup codes" }).getByRole("listitem")).toHaveCount(10);
  await expect(page.getByRole("button", { name: "Finish setup" })).toBeDisabled();
  await page.getByLabel("I saved these backup codes somewhere safe").check();
  await page.getByRole("button", { name: "Finish setup" }).click();

  await expect(page.getByText(/Setup complete/)).toBeVisible();
  await login(page, "owner", "a-long-enough-pass-1");
  await expect(page.getByRole("heading", { level: 1, name: "Your apps" })).toBeVisible();
});

test("add an app end to end in under a minute, then it turns active", async ({ page }) => {
  await page.goto("/?scenario=demo&latency=0&cert=2");
  await login(page);
  await page.getByRole("button", { name: "Add an app" }).click();

  const drawer = page.getByRole("dialog", { name: "Add an app" });
  await drawer.getByRole("radio", { name: /example\.com/ }).check();
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("textbox", { name: "Name", exact: true }).fill("studio");
  await expect(drawer.getByText("studio.proxy.example.com", { exact: true })).toBeVisible();
  await expect(drawer.getByText("studio-site.proxy.example.com", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("textbox", { name: "Convex deployment" }).fill("https://happy-animal-123.convex.cloud");
  await expect(drawer.getByText("This Convex deployment is running")).toBeVisible();
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("button", { name: "Create" }).click();

  await expect(page.getByRole("dialog", { name: "Creating your app" })).toBeVisible();
  await expect(page.getByText(/Live everywhere within about 60 seconds/)).toBeVisible();
  await page.waitForTimeout(2500); // the mock's certificate takes ~2 s here
  await page.getByRole("button", { name: "Open the app" }).click();
  const detail = page.getByRole("dialog", { name: "studio.proxy.example.com" });
  await detail.getByRole("button", { name: "Re-check now" }).click();
  await expect(detail.getByText("Active").first()).toBeVisible();
  await expect(detail.getByText(/VITE_CONVEX_URL=https:\/\/studio\.proxy\.example\.com/)).toBeVisible();
});

test("connect an external domain with the guide", async ({ page }) => {
  await page.goto("/?scenario=demo&latency=0&cert=2#domains");
  await login(page);
  await page.getByRole("button", { name: "Connect your own domain" }).click();
  const add = page.getByRole("dialog", { name: "Connect your own domain" });
  await add.getByLabel("Your domain").fill("myapp.dev");
  await add.getByRole("button", { name: "Add domain" }).click();
  // The host zone checklist runs right away (the demo host zone example.com is set up) and nothing is done for the owner.
  await expect(page.getByRole("dialog").getByText("The host zone is ready")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Add an app on this domain" }).click();

  const drawer = page.getByRole("dialog", { name: "Add an app" });
  await expect(drawer.getByRole("radio", { name: /myapp\.dev/ })).toBeChecked();
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("textbox", { name: "Name", exact: true }).fill("booking");
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByLabel(/Also create the webhook/).uncheck();
  await drawer.getByRole("textbox", { name: "Convex deployment" }).fill("happy-animal-123");
  await expect(drawer.getByText("This Convex deployment is running")).toBeVisible();
  await drawer.getByRole("button", { name: "Next" }).click();
  await drawer.getByRole("button", { name: "Create" }).click();
  await page.getByRole("button", { name: "Open the app" }).click();

  const detail = page.getByRole("dialog", { name: "booking.proxy.myapp.dev" });
  await detail.getByRole("button", { name: "Open the setup guide" }).click();
  const guide = page.getByRole("dialog", { name: "Connect your own domain" });
  await guide.getByRole("tab", { name: "Namecheap" }).click();
  await expect(guide.getByText(/Advanced DNS/).first()).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await expect(guide.getByText(/Click Manage next to your domain/)).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await expect(guide.getByText("booking.proxy", { exact: true })).toBeVisible();
  await guide.getByLabel("I added this one").first().check();
  await expect(guide.getByRole("img", { name: "1 of 1 added" })).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await expect(guide.getByText("Not seen yet")).toHaveCount(2); // the CNAME and the optional ownership record
  for (let i = 0; i < 7; i += 1) await guide.getByRole("button", { name: "Check now" }).click();
  await expect(guide.getByText("Everything is active.")).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await expect(guide.getByText("Your address is live")).toBeVisible();
  await expect(guide.getByText(/VITE_CONVEX_URL=https:\/\/booking\.proxy\.myapp\.dev/)).toBeVisible();
});

test("host zone checklist: an unprepared host zone shows its open items with the fix, and the exact steps", async ({ page }) => {
  await page.goto("/?scenario=demo&latency=0&cert=2#domains");
  await login(page);
  await page.getByRole("button", { name: "Connect your own domain" }).click();
  const add = page.getByRole("dialog", { name: "Connect your own domain" });
  await add.getByLabel("Your domain").fill("shop-example.dev");
  await add.getByLabel("Host zone").selectOption({ label: "example.net" });
  await add.getByRole("button", { name: "Add domain" }).click();
  const done = page.getByRole("dialog", { name: "shop-example.dev added" });
  await expect(done.getByText("The host zone needs setup")).toBeVisible();
  await expect(done.getByText(/press Enable\. Cloudflare asks for payment details/)).toBeVisible();
  await done.getByText("Show the exact steps and values").click();
  await expect(done.getByText("100::")).toBeVisible();
  await expect(done.getByText("*.proxy.shop-example.dev/*").first()).toBeVisible();
});

test("an external app shows its DNS record with copy buttons, and deleting it lists what to remove at the provider", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await page.goto("/?scenario=demo&latency=0&cert=2#routes");
  await login(page);
  const id = await page.evaluate(async () => {
    const res = await fetch("/api/deployments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domainId: "ext-demo", name: "quiz", target: "happy-animal-123", includeSite: false }) });
    return ((await res.json()) as { routes: Array<{ id: string }> }).routes[0]!.id;
  });
  await page.evaluate((rid) => (location.hash = `#route/${rid}`), id);
  const detail = page.getByRole("dialog", { name: "quiz.proxy.quizapp.example.org" });
  const records = detail.getByRole("heading", { name: "DNS records for this address" }).locator("xpath=ancestor::section[1]");
  await expect(records.getByText("Not seen yet").first()).toBeVisible();
  await expect(records.getByText("quiz.proxy", { exact: true })).toBeVisible();
  await expect(records.getByText("saas.example.com")).toBeVisible();
  await detail.getByRole("button", { name: "Delete app…" }).click();
  await page.getByRole("dialog").last().getByRole("button", { name: "Delete", exact: true }).click();
  const reminder = page.getByRole("dialog", { name: "One more step at your DNS provider" });
  await expect(reminder.getByText("_acme-challenge.quiz.proxy.quizapp.example.org")).toBeVisible();
  await expect(reminder.getByText("quiz.proxy.quizapp.example.org").first()).toBeVisible();
});

test("the relay route of an external domain: shown, refused with a fallback, recreated", async ({ page }) => {
  await page.goto("/?scenario=demo&latency=0&cert=2#domains");
  await login(page);
  const card = page.getByRole("heading", { name: "quizapp.example.org" }).locator("xpath=ancestor::div[@aria-label][1]");
  await expect(card.getByText("Route in place")).toBeVisible();
  await page.getByRole("button", { name: "Connect your own domain" }).click();
  const add = page.getByRole("dialog", { name: "Connect your own domain" });
  await add.getByLabel("Your domain").fill("shop-example.dev");
  await add.getByLabel("Host zone").selectOption({ label: "example.net" });
  await add.getByRole("button", { name: "Add domain" }).click();
  const done = page.getByRole("dialog", { name: "shop-example.dev added" });
  await expect(done.getByText("Cloudflare did not accept the route")).toBeVisible();
  await expect(done.getByText("One-time fallback")).toBeVisible();
  await done.getByRole("button", { name: "Close" }).last().click();
  const refused = page.getByRole("heading", { name: "shop-example.dev" }).locator("xpath=ancestor::div[@aria-label][1]");
  await expect(refused.getByText("Route missing")).toBeVisible();
  await refused.getByRole("button", { name: "Recreate the relay route of shop-example.dev" }).click();
  await expect(page.getByText("Cloudflare still refuses the route.")).toBeVisible();
});
