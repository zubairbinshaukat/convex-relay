# Troubleshooting

Start with **Settings → Environment check** in the dashboard: it names exactly what is missing. The table in the [README](../README.md#troubleshooting) covers the common cases; this page goes deeper.

## The address does not work

1. **Status in the dashboard.** Open the app. Each line in *Health* is one thing that must be true: address registered, certificate ready, ECH off, relay answers. Press *Re-check now*.
2. **Certificate pending.** Cloudflare issues a certificate per address; it normally takes 1 to 5 minutes. The dashboard re-checks by itself (every 15 seconds for 10 minutes, then every 5 minutes). Nothing to do but wait.
3. **ECH still on.** On the Domains page, turn it off. Then verify from a terminal:
   ```bash
   curl "https://dns.google/resolve?name=<your-address>&type=HTTPS"
   ```
   The answer must not contain `ech=`. It can take about 5 minutes, and a browser may cache the old answer: clear it at `chrome://net-internals/#dns`.
4. **Relay answers?** `curl -i https://<your-address>/_relay/health` should return `{"ok":true,"host":"<your-address>","routed":true}` and an `x-relay: 1` header. `routed:false` means the address is not in the route table (paused, deleted, or less than about 60 seconds old).
5. **Convex running?** `curl https://<deployment>.convex.cloud/version` should answer. If the deployment was deleted or paused, nothing the relay does can help.

## Sign-in problems

| Message or symptom | What it means |
|---|---|
| "Invalid username, password or code." | One of the three is wrong. The message is deliberately the same for all of them. |
| "Too many attempts" with a countdown | Five failures for a username in 15 minutes, or 20 for an IP in an hour. Wait for the countdown. |
| The code is always rejected | Check your phone's clock (authenticator codes depend on it). A code can be used only once. |
| Lost the phone | Use a recovery code instead of the 6-digit code. |
| Lost phone and recovery codes | `pnpm admin:reset --remote`, set a new `SETUP_TOKEN`, repeat `/setup`. |
| Signed out while working | Sessions last 7 days and end when you use "Log out all devices". What you were typing in the *Add an app* form is kept. |

## Dashboard shows an error

| Message | Fix |
|---|---|
| "Could not reach the server." | Your connection, or the admin Worker is down. Try again; check the Worker in the Cloudflare dashboard. |
| "The server sent an answer this dashboard does not understand." | The dashboard and the admin Worker are different versions. Redeploy both from the same commit (`pnpm deploy:admin` builds both). |
| "This changed somewhere else" | Someone (or another tab) saved first. Press reload, your edits stay in the form, apply them again. |
| "Not available in this version yet" | The admin Worker you are connected to does not have that feature yet. Update it. |
| Cloudflare permission error | Add the permission named in the message to the API token. |
| Cloudflare "rate limited" | Wait a minute and retry. The admin already retries a few times with a delay. |

## Domains managed elsewhere (planned feature)

The setup guide in the dashboard has provider-specific steps. If records stay in *Not seen yet*:

- Make sure you added them at the company that **manages DNS** for the domain (check the name servers with the guide's lookup link), not just where it was bought.
- Look at the saved record. If it shows your domain twice (`quiz.proxy.example.com.example.com`), you typed the full name where the short one was expected.
- Copy values with the copy buttons; stray spaces break TXT records.
- Certificate validation codes expire after some days (Cloudflare documents 7 to 14 depending on the certificate authority). If records were missing for a long time, delete the app and add it again to get fresh codes.
- CAA records on your domain must allow Google Trust Services, Let's Encrypt or SSL.com.
- Keep the records in place afterwards; the CNAME is what keeps the address pointed at the relay.

## Local development

- **`wrangler dev` complains about the assets directory:** run `pnpm build:web` first.
- **API calls from `pnpm dev:web` answer "bad_origin":** set `ADMIN_HOST=localhost:8787` in `apps/admin/.dev.vars` (the example file does), then restart `pnpm dev:admin`.
- **Sign-in works but the next call says "unauthenticated":** the session cookie is `Secure`; use Chrome or Edge on `http://localhost` (treated as secure), not a LAN IP address.
- **Playwright cannot find a browser:** `pnpm --filter @convex-relay/admin-web exec playwright install chromium`.
