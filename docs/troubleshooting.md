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
| "Not available in this version yet" | The admin Worker you are connected to does not have that feature yet (for example external domains on an older deploy). Redeploy it. |
| Cloudflare permission error | Add the permission named in the message to the API token. |
| Cloudflare "rate limited" | Wait a minute and retry. The admin already retries a few times with a delay. |

## Domains managed elsewhere (Cloudflare for SaaS)

Setup of the host zone: see [README → External domains](../README.md#external-domains-domains-managed-elsewhere). Background and sources: [cloudflare-for-saas-notes.md](cloudflare-for-saas-notes.md).

**The host zone checklist (Domains → your external domain → Check the setup)**

| Item fails | What it means and what to do |
|---|---|
| API token may manage custom hostnames | Cloudflare refused the request. Add **Zone → SSL and Certificates → Edit** to the token, with the host zone among its zone resources. |
| Custom Hostnames is turned on | The zone answers "no custom hostname quota" (403, code 1404). Turn it on in SSL/TLS → Custom Hostnames → Enable (payment details are needed even for the free 100). |
| Fallback origin is set and active | Set `saas.<host zone>` as the fallback origin and wait for **Active**. If it stays *pending deployment*, its DNS record is missing or not proxied. |
| Placeholder DNS record is proxied | Add `AAAA saas 100::` and switch the Proxy status on (orange cloud). |
| Relay Worker receives custom hostname traffic | Press **Recreate route** on the Domains screen (the admin creates `*.<base>/*` -> relay). If Cloudflare refuses the pattern ("must include your zone name" or similar), use the catch-all `*/*` fallback of step 4 (with `PASSTHROUGH_UNKNOWN` and `PASSTHROUGH_ZONE`) or one route per address. With only a bypass (no-Worker) route or a route to another Worker the relay never sees the requests. |
| ECH is off for the host zone (warning) | Your CNAME leads to the host zone's fallback origin, so its ECH setting applies to your addresses. Turn it off on the Domains screen. |

**An address is not working**

1. Open the app. The *DNS records for this address* card shows each record with Cloudflare's verdict; *Cloudflare reports* lists its own error text.
2. **Not seen yet** for the CNAME: it is at the wrong company, has a typo, or the name was typed twice (`quiz.proxy.customer.dev.customer.dev`: the provider wants the short name). Compare with the guide's *Check with public DNS* link. New records can take minutes; some providers take hours. Press *Re-check now*: it asks Cloudflare to look again instead of waiting for its own schedule.
3. **moved**: Cloudflare gave up after 7 days without the CNAME, or the CNAME was removed or points elsewhere. Add the record, press *Re-check now* (restarts validation). After 7 more days a moved hostname is deleted at Cloudflare; the admin then shows an error and the address has to be deleted and created again.
4. **Certificate pending for long**: check for CAA records at your DNS provider; they must allow Google Trust Services, Let's Encrypt or SSL.com. The certificate is validated over HTTP once the CNAME is in place, so the relay must let `/.well-known/pki-validation/*` through (it does).
5. **Cloudflare error 1016 or 522 on the address**: ownership is not validated yet, or the fallback origin is not set, active and proxied, or no Workers route sends the hostname to the relay.
6. **`404 unknown_host` from an external address**: the address is paused or less than 60 seconds old. If you use the catch-all `*/*` route, check `PASSTHROUGH_ZONE` on the relay.
7. **Blocked**: Cloudflare blocked the hostname (usually flagged earlier). Only Cloudflare can lift it: email `abusereply@cloudflare.com` with the domain and why you own it.
8. **Creating fails with "already a custom hostname"**: someone owns that hostname in the host zone; the admin never takes it over.
9. **Cloudflare refuses the hostname**: it does not allow `example.com`, `example.net`, `example.org`, reserved names or IP addresses, and names over 64 characters need Cloudflare's branding (the admin sets that for you).

**Deleting**: the admin removes the custom hostname and tells you which records to delete at your DNS provider. Leave the CNAME in place for as long as you want the address; removing it makes Cloudflare mark the hostname *moved*.
## Local development

- **`wrangler dev` complains about the assets directory:** run `pnpm build:web` first.
- **API calls from `pnpm dev:web` answer "bad_origin":** set `ADMIN_HOST=localhost:8787` in `apps/admin/.dev.vars` (the example file does), then restart `pnpm dev:admin`.
- **Sign-in works but the next call says "unauthenticated":** the session cookie is `Secure`; use Chrome or Edge on `http://localhost` (treated as secure), not a LAN IP address.
- **Playwright cannot find a browser:** `pnpm --filter @convex-relay/admin-web exec playwright install chromium`.
