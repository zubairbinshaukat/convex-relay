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
  await add.getByRole("button", { name: "Add and open the guide" }).click();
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
  await expect(guide.getByRole("img", { name: "1 of 3 added" })).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await expect(guide.getByText("Not seen yet")).toHaveCount(3);
  for (let i = 0; i < 7; i += 1) await guide.getByRole("button", { name: "Check now" }).click();
  await expect(guide.getByText("Everything is active.")).toBeVisible();
  await guide.getByRole("button", { name: "Next" }).click();
  await expect(guide.getByText("Your address is live")).toBeVisible();
  await expect(guide.getByText(/VITE_CONVEX_URL=https:\/\/booking\.proxy\.myapp\.dev/)).toBeVisible();
});




