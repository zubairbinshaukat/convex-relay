<div align="center">

<img src="apps/admin/web/public/favicon.svg" alt="Convex Relay logo" width="88" height="88" />

# Convex Relay

**Keep your Convex app reachable on networks that block it, with a relay you own and run on Cloudflare's free tier.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://img.shields.io/badge/CI-not%20configured%20yet-lightgrey.svg)](#contributing)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020.svg)](https://developers.cloudflare.com/workers/)

[What and why](#what-and-why) · [Features](#features) · [Screenshots](#screenshots) · [Quick start](#quick-start) · [Configuration](#configuration-reference) · [Security](#security-model) · [Troubleshooting](#troubleshooting) · [FAQ](#faq) · [Roadmap](#roadmap)

</div>

---

## What and why

Some internet providers block TLS connections that use **Encrypted Client Hello (ECH)**, a privacy feature that hides which website a browser is visiting. Convex deployments (`*.convex.cloud`, `*.convex.site`) sit behind Cloudflare with ECH switched on, so on those networks Chrome, Edge, Brave and Firefox cannot reach your Convex backend, while Safari and VPN users can. Convex cannot turn ECH off on its side.

**Convex Relay fixes this from your side.** Your app connects to an address on a domain you control (for example `shop.proxy.example.com`), where ECH is turned off. A small Cloudflare Worker forwards the traffic, including WebSockets, to the real Convex deployment. Server-to-server traffic is not affected by the block, so the hop from the relay to Convex always works.

You manage everything from a dashboard: add an app in under a minute, see its health, copy the one line your app needs, and remove it again. No code, no hand-edited DNS for domains on Cloudflare.

```mermaid
flowchart LR
  subgraph before["Before: blocked on some networks"]
    B1["Browser"] -- "TLS with ECH<br/>(blocked by the ISP)" --x C1["Convex<br/>*.convex.cloud"]
  end
  subgraph after["After: through your relay"]
    B2["Browser"] -- "TLS, ECH off<br/>shop.proxy.example.com" --> R["Relay Worker<br/>(your Cloudflare account)"]
    R -- "HTTP + WebSocket<br/>server to server" --> C2["Convex<br/>*.convex.cloud"]
  end
```

Your frontend can be hosted anywhere (Vercel, Netlify, your own server). Only the Convex URL in its environment changes.

### How it is built

Two Workers, on purpose: the internet-facing one holds no secrets, and the admin can break or be redeployed without taking your apps down.

```mermaid
flowchart TB
  U["App users"] --> RW["relay Worker<br/>hot path, no secrets"]
  RW --> KV[("KV: RELAY_ROUTES<br/>hostname → target")]
  RW --> CX["Convex deployment"]
  O["You (owner)"] --> AW["admin Worker<br/>dashboard + /api<br/>holds the Cloudflare API token"]
  AW --> D1[("D1: relay_db<br/>domains, routes, audit, sessions")]
  AW --> KV
  AW --> CF["Cloudflare API<br/>custom domains, ECH setting"]
```

## Features

- **Relay for HTTP and WebSockets.** Forwards without buffering bodies, keeps Convex's CORS headers, adds an `x-relay: 1` header, and answers `/_relay/health` for checks.
- **Locked to Convex.** Only `https://<name>.convex.cloud` and `https://<name>.convex.site` are accepted as targets, so it cannot be used as an open proxy.
- **Single-page dashboard** for non-technical owners: one card per app with an at-a-glance health summary and a drawing of the request path (visitors, your address, Convex), plain-language help on every status, a first-run checklist with one-click fixes (enable a domain, turn off ECH), and a four-step **Add an app** drawer with a live address preview, a live check that the Convex deployment is running and a health timeline that fills in while the certificate is issued.
- **Aliases.** Give one deployment several addresses, choose a primary, and see when each was last used before you remove it.
- **ECH control.** Shows each domain's ECH state and turns it off in one click; warns on every address while it is on.
- **Built-in login.** Password plus authenticator code (TOTP), recovery codes, sessions you can end everywhere. No third-party auth service.
- **Activity log** written as readable sentences ("demo turned off ECH for example.com"), with filters.
- **Visual guide for domains managed elsewhere**, one idea per screen: pick the provider (Cloudflare, Spaceship, Namecheap, GoDaddy, Porkbun, Hostinger, Squarespace/Google Domains, Route 53 or a provider-neutral path), follow its click path, add each record on a card drawn like the provider's own form, then watch the records being found. Each provider shows how well its steps could be checked and when. It is driven by the real records of your app (see [External domains](#external-domains-domains-managed-elsewhere)).
- **Domains managed elsewhere (Cloudflare for SaaS).** Connect a domain whose DNS is at another provider: the admin creates the custom hostname, shows the one CNAME to add with copy buttons and a live Found / Not seen yet verdict, checks the host zone's one-time setup (read-only) and reminds you which records to remove when you delete an address.
- **Light and dark themes**, mobile-first layout (usable at 360 px), keyboard-friendly, WCAG AA checked.
- **Try it without a Cloudflare account.** The dashboard runs against a built-in demo API with realistic data and failure cases.

## Screenshots

Generated from the demo mode of the dashboard by `pnpm --filter @convex-relay/admin-web screenshots`. They show made-up data.

| Your apps | App details |
|---|---|
| ![Your apps](docs/screenshots/routes.png) | ![App details](docs/screenshots/route-detail.png) |

| Guide: add the records | Guide: done |
|---|---|
| ![Guide: records drawn like the provider's form](docs/screenshots/guide-records.png) | ![Guide: the address is live](docs/screenshots/guide-done.png) |

| Add an app | Domains and ECH |
|---|---|
| ![Add an app](docs/screenshots/add-app-name.png) | ![Domains](docs/screenshots/domains.png) |

| External domain with its host zone checklist | An address on an external domain: the DNS record to add |
|---|---|
| ![External domains and the host zone checklist](docs/screenshots/external-domains.png) | ![DNS record card of an external address](docs/screenshots/external-route-detail.png) |

<details>
<summary>More: guide, first run, add flow, activity, settings, dark mode, phone</summary>

| Guide: pick the provider | Guide: open DNS settings | Guide: check |
|---|---|---|
| ![Guide: pick provider](docs/screenshots/guide-providers.png) | ![Guide: click path](docs/screenshots/guide-open-dns.png) | ![Guide: checking the records](docs/screenshots/guide-check.png) |

| First run | Add an app: Convex check | Add an app: review |
|---|---|---|
| ![First run](docs/screenshots/first-run.png) | ![Add an app: target](docs/screenshots/add-app-target.png) | ![Add an app: review](docs/screenshots/add-app-review.png) |

| Activity | Settings |
|---|---|
| ![Activity](docs/screenshots/activity.png) | ![Settings](docs/screenshots/settings.png) |

| Sign in | First-time setup |
|---|---|
| ![Sign in](docs/screenshots/login.png) | ![Setup](docs/screenshots/setup.png) |

| Dark mode | App details (dark) | Guide records (dark) |
|---|---|---|
| ![Dark mode](docs/screenshots/routes-dark.png) | ![App details, dark](docs/screenshots/route-detail-dark.png) | ![Guide records, dark](docs/screenshots/guide-records-dark.png) |

| Host zone setup (open items) | External domains on a phone |
|---|---|
| ![Host zone setup with open items](docs/screenshots/external-host-zone-setup.png) | <img src="docs/screenshots/external-domains-mobile.png" alt="External domains on a phone" width="200" /> |

| Phone (360 px) | App details on a phone | Guide on a phone | Tablet (768 px) |
|---|---|---|---|
| <img src="docs/screenshots/routes-mobile.png" alt="Phone" width="200" /> | <img src="docs/screenshots/route-detail-mobile.png" alt="App details on a phone" width="200" /> | <img src="docs/screenshots/guide-records-mobile.png" alt="Guide on a phone" width="200" /> | <img src="docs/screenshots/routes-tablet.png" alt="Tablet" width="260" /> |

</details>

## Contents

1. [Quick start](#quick-start)
2. [External domains](#external-domains-domains-managed-elsewhere)
3. [Configuration reference](#configuration-reference)
4. [How it works](#how-it-works)
5. [Using it with your app](#using-it-with-your-app)
6. [Security model](#security-model)
7. [Free-tier limits](#free-tier-limits)
8. [Local development](#local-development)
9. [Troubleshooting](#troubleshooting)
10. [FAQ](#faq)
11. [Roadmap](#roadmap) · [Contributing](#contributing) · [License](#license)

## Quick start

You need: a free Cloudflare account with at least one domain added to it, Node.js **22 or newer**, [pnpm](https://pnpm.io/), Git, and a Convex project. Plan on about 20 minutes the first time.

> **Where things run.** Commands below are run from the repository root unless a `cd` says otherwise. Replace `example.com` with your own domain everywhere.

### 1. Clone and install

```bash
git clone https://github.com/<you>/convex-relay.git
cd convex-relay
pnpm install
npx wrangler login
```

### 2. Create storage

```bash
npx wrangler d1 create relay_db
npx wrangler kv namespace create RELAY_ROUTES
```

Copy the printed ids into:

- `apps/admin/wrangler.toml`: `database_id` (D1) and the KV `id`
- `apps/relay/wrangler.toml`: the same KV `id` (both Workers must share one namespace)

Then create the tables **in the real database** (the root script `pnpm db:migrate` only touches the local simulator):

```bash
cd apps/admin
npx wrangler d1 migrations apply relay_db --remote
cd ../..
```

### 3. Create a Cloudflare API token

Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom token. Add these permissions:

| Scope | Permission | Used for |
|---|---|---|
| Account | Workers Scripts: Edit | attaching hostnames to the relay |
| Account | Account Settings: Read | account checks |
| Zone | Zone: Read | listing your domains |
| Zone | Zone Settings: Edit | turning off ECH |
| Zone | DNS: Edit | creating the DNS record for each hostname |
| Zone | Workers Routes: Edit | hostname routing |
| Zone | SSL and Certificates: Edit | domains managed elsewhere ([External domains](#external-domains-domains-managed-elsewhere)); include the host zone in the zone resources |

Zone resources: include the domains you will use. The dashboard's **Settings → Environment check** shows which of these are missing, by their exact names.

### 4. Set secrets and variables

```bash
cd apps/admin
npx wrangler secret put CF_API_TOKEN     # the token from step 3
npx wrangler secret put SETUP_TOKEN      # random, 32+ characters; used once for /setup
npx wrangler secret put SESSION_SECRET   # random, 32+ characters
cd ../..
```

Generate the two random values with, for example, `openssl rand -base64 48`. In `apps/admin/wrangler.toml` set `CF_ACCOUNT_ID` (Workers & Pages → right sidebar), `ADMIN_HOST` (the hostname you will serve the dashboard on, no `https://`, e.g. `relay-admin.example.com`) and, if you renamed the relay Worker, `RELAY_WORKER_NAME`.

### 5. Deploy

```bash
pnpm deploy:relay
pnpm deploy:admin      # builds the dashboard first, then deploys the admin Worker with it
```

### 6. Attach the admin hostname

Cloudflare dashboard → Workers & Pages → **admin** → Settings → Domains & Routes → Add → Custom domain → the value you used for `ADMIN_HOST`.

### 7. Create the admin account

Open `https://<ADMIN_HOST>/setup` right away. The wizard asks for your `SETUP_TOKEN`, a username and a password (12 characters or more), shows a QR code for your authenticator app, asks for one code, and gives you 10 recovery codes. Save them somewhere safe. `/setup` then switches itself off.

Lost access later? Use a recovery code, or run `pnpm admin:reset` (see [Troubleshooting](#troubleshooting)).

### 8. Turn off ECH and add your first app

In the dashboard, the **first-run checklist** on the Apps page walks you through it: enable a domain, turn off ECH, then **Add an app** (domain → name → paste your Convex deployment name or URL → create). Wait until the status is **Active**. ECH changes can take about 5 minutes to reach every network; you can check yourself:

```bash
curl "https://dns.google/resolve?name=shop.proxy.example.com&type=HTTPS"
```

The answer must not contain `ech=`.

### 9. Point your app at the relay

```bash
# Vite
VITE_CONVEX_URL=https://shop.proxy.example.com
# Next.js
NEXT_PUBLIC_CONVEX_URL=https://shop.proxy.example.com
# Anything that uses your .convex.site address (webhooks, sign-in callbacks)
CONVEX_SITE_URL=https://shop-site.proxy.example.com
```

The dashboard's app details page has these lines ready to copy, per hostname.

### 10. Verify

Open your app in Chrome on an affected network without a VPN. In DevTools → Network → WS you should see a connection to your relay hostname with status **101**.

## External domains (domains managed elsewhere)

For a domain whose DNS lives at another company (Spaceship, Namecheap, GoDaddy, Porkbun and others) the relay uses **Cloudflare for SaaS** ("custom hostnames"). You pick one of your Cloudflare domains as the **host zone**. For every app address the admin creates a custom hostname there, and you add **one CNAME record** at your own DNS provider pointing the address at the host zone. Cloudflare then validates the hostname and issues and renews the certificate by itself (HTTP validation); the admin shows each record with Cloudflare's live verdict (Found, Not seen yet, Problem).

What it costs and what limits apply (read on 2026-11-27; **verify the current numbers** on [Cloudflare's plans page](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)): the first 100 custom hostnames are included on the Free, Pro and Business plans, extra ones cost $0.10 each per month, and Cloudflare asks for **payment details** when you turn the feature on. An app with a `.site` address uses two hostnames; one deployment is limited to 5 addresses (10 hostnames). Every request to these addresses is a Workers request, so it counts against the free 100,000 per day.

### One-time setup of the host zone

The admin only **reads** this setup (Domains → your external domain → *Check the setup*) and tells you what is missing; you do it once in the Cloudflare dashboard. The checklist also shows the exact values with copy buttons. Replace `example.com` with your host zone and `proxy.customer.dev` with your external domain's address base.

<a id="external-domains-step-1"></a>
**Step 1: turn on Custom Hostnames.** Dashboard → the host zone → SSL/TLS → Custom Hostnames → **Enable**. Enter payment details when asked ([Enable](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/)).

<a id="external-domains-step-2"></a>
**Step 2: add the placeholder DNS record.** Host zone → DNS → Records → Add record: type `AAAA`, name `saas`, IPv6 address `100::`, Proxy status **Proxied** (orange cloud). The address points nowhere on purpose: the relay answers before any origin is asked ([Workers as your fallback origin](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/)).

<a id="external-domains-step-3"></a>
**Step 3: set the fallback origin.** SSL/TLS → Custom Hostnames → Fallback Origin: enter `saas.example.com` and press **Add Fallback Origin**. Wait until its status says **Active** ([Configuring Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/getting-started/)). This is the name your DNS provider's CNAME will point at.

<a id="external-domains-step-4"></a>
**Step 4: send custom hostname traffic to the relay (automatic).** Requests for custom hostnames enter the host zone, so its Workers routes decide who answers. **The admin creates this route for you**: when you add an external domain it creates `*.<address base>/*` → `relay` on the host zone (`POST /zones/{zone}/workers/routes`, needs the Workers Routes permission the token already has), stores its id, deletes it when you remove the domain, and the Domains screen shows **Route in place / Route missing** with a **Recreate route** button. If Cloudflare refuses the pattern the domain is still added, the message says why, and you use the fallback below once. By hand (Workers & Pages → `relay` → Settings → Domains & Routes → Add → Route, or host zone → Workers Routes):

- **Managed by the admin:** route `*.proxy.customer.dev/*` → Worker `relay`, one route per external domain. It touches nothing else on the host zone. Cloudflare's docs show per-hostname patterns for custom hostnames but do not show a wildcard for a foreign domain, so this is the one thing the first real domain confirms. If Cloudflare refuses it, use one route per address (`quiz.proxy.customer.dev/*`, `quiz-site.proxy.customer.dev/*`) or the fallback below.
- **Fallback:** the catch-all `*/*` that Cloudflare itself recommends. It also catches the host zone's own hostnames (and, per Cloudflare's routes page, routes take precedence over Custom Domains such as the admin address), so add `"true"` to `PASSTHROUGH_UNKNOWN` and your host zone to `PASSTHROUGH_ZONE` in `apps/relay/wrangler.toml`, redeploy with `pnpm deploy:relay`, and add a no-Worker route for any host name of the host zone that must not go through the relay. With `PASSTHROUGH_ZONE` set, only the host zone's own hosts pass through; an unknown or paused custom hostname answers `404 unknown_host`.

The relay passes `/.well-known/pki-validation/*`, `/.well-known/acme-challenge/*` and `/.well-known/cf-custom-hostname-challenge/*` straight through, which Cloudflare requires of a Worker in front of a SaaS zone (certificates cannot be issued or renewed otherwise).

<a id="external-domains-step-5"></a>
**Step 5: keep ECH off on the host zone.** Your CNAME leads to `saas.example.com`, so browsers read the DNS answer of **that** name, and with ECH on they use ECH and the blocking networks cut them off. Use *Turn off ECH* for the host zone on the Domains screen.

<a id="external-domains-step-6"></a>
**Step 6: give the API token the SSL permission.** Edit the token: add **Zone → SSL and Certificates → Edit** and include the host zone in its zone resources (Settings → Environment check shows whether Cloudflare accepts it).

### Add a domain and an app

1. Domains → **Connect your own domain**: type the domain you own (`customer.dev`), optionally an address base (default `proxy.customer.dev`) and pick the host zone. Addresses are always **subdomains** (`quiz.proxy.customer.dev`): a DNS provider cannot put the needed CNAME on a bare domain, so `customer.dev` itself cannot be an address.
2. The admin creates the relay route of the domain (the result is shown). Press *Check the setup* and finish anything still open (the list says what to do and which step above explains it).
3. **Add an app** on that domain as usual. It starts as *Waiting for DNS records*.
4. On the app's page, add the shown **CNAME** at your DNS provider (name `quiz.proxy`, target `saas.example.com`; the "Host box" helper shows the short form that providers like Namecheap want) and, if you like, follow **Open the setup guide** for your provider's click path. New records usually appear within minutes.
5. Cloudflare sees the CNAME, issues the certificate, and the relay answers: the status turns **Active**. Re-check asks Cloudflare to look again right away.

A waiting address is never given up on by the admin, and after 24 hours the page shows a reminder with the usual causes. Cloudflare itself stops waiting after **7 days** (the hostname becomes *moved*, and is deleted after 7 more days); adding the record and pressing Re-check restarts it.

### Removing an address

Deleting an address removes its custom hostname (and certificate) at Cloudflare and its relay entry. **Remove the CNAME at your DNS provider too**; the admin lists the records to delete (the `_acme-challenge` and `_cf-custom-hostname` TXT records only exist if you added them). Pausing an address only takes it out of the relay; the custom hostname stays.

### What was not verified without a real account

The exact error Cloudflare gives for "Custom Hostnames not enabled" (assumed 403 / code 1404), whether a wildcard route for a foreign base is accepted, whether the host zone's `ech=` really reaches visitors through your CNAME, and the per-record status words of the API are documented in [docs/cloudflare-for-saas-notes.md](docs/cloudflare-for-saas-notes.md). The first real address will confirm them; please open an issue if one differs.
## Configuration reference

**`apps/admin/wrangler.toml`**

| Name | Kind | Purpose |
|---|---|---|
| `CF_ACCOUNT_ID` | var | your Cloudflare account id |
| `RELAY_WORKER_NAME` | var | Worker that hostnames are attached to (default `relay`) |
| `ADMIN_HOST` | var | hostname of the dashboard; the `Origin` of every state-changing request must equal `https://<ADMIN_HOST>` |
| `CF_API_TOKEN` | secret | Cloudflare API token (permissions above) |
| `SETUP_TOKEN` | secret | random, 32+ characters; proves ownership during first-time setup |
| `SESSION_SECRET` | secret | random, 32+ characters; derives the key that encrypts TOTP secrets. Changing it makes stored TOTP secrets unreadable (recovery codes still work) |
| `DB` | D1 binding | database `relay_db`; migrations live in `/migrations` |
| `RELAY_ROUTES` | KV binding | same namespace as the relay |
| `[assets]` | static assets | the built dashboard in `web/dist`, served for every path except `/api/*` |

**`apps/relay/wrangler.toml`**

| Name | Kind | Purpose |
|---|---|---|
| `RELAY_ROUTES` | KV binding | key = hostname, value = `{"target":"https://x.convex.cloud","v":1}` |
| `PASSTHROUGH_UNKNOWN` | var | `"true"` passes unknown hosts to the origin instead of returning 404 (only for a catch-all `*/*` route on the host zone of [External domains](#external-domains-domains-managed-elsewhere)) |
| `PASSTHROUGH_ZONE` | var | the host zone's name; with `PASSTHROUGH_UNKNOWN` only hosts inside it pass through, so a paused or unknown custom hostname still answers `404 unknown_host`. Empty = every unknown host passes |
| `CLIENT_IP_SECRETS` | secret (optional) | opt-in real client IP for chosen Convex hosts, see `apps/relay/README.md` "Real client IP". Unset = feature off, every request is forwarded exactly as before |

Secrets live only in Cloudflare (`wrangler secret put`) or in the git-ignored `apps/admin/.dev.vars` for local work. Nothing secret belongs in the repository.

<details>
<summary>Scripts</summary>

| Command | What it does |
|---|---|
| `pnpm dev:web:mock` | dashboard with the built-in demo API (no account needed) |
| `pnpm dev:web` | dashboard proxied to the real admin API on `http://localhost:8787` |
| `pnpm dev:admin` | `wrangler dev` for the admin Worker (build the dashboard first: `pnpm build:web`) |
| `pnpm dev:relay` | `wrangler dev` for the relay |
| `pnpm build:web` | type-check and build the dashboard into `apps/admin/web/dist` |
| `pnpm deploy:relay` / `pnpm deploy:admin` | deploy (the admin script builds the dashboard first) |
| `pnpm db:migrate` | apply migrations to the **local** simulated D1 only |
| `pnpm admin:reset` | clear the admin account and sessions (local by default; `--remote` for the real database, asks you to confirm) |
| `pnpm test` | all unit and component tests (Cloudflare and Convex are always mocked) |
| `pnpm test:web` | dashboard component tests only |
| `pnpm test:e2e` | Playwright flows against the demo API (first run: `pnpm --filter @convex-relay/admin-web exec playwright install chromium`) |
| `pnpm typecheck` | type-check every package |

</details>

## How it works

1. A browser connects to `https://shop.proxy.example.com` (HTTP or `wss://`).
2. Cloudflare routes it to the **relay** Worker, because the admin attached that hostname to it as a Workers Custom Domain (Cloudflare creates the DNS record and the certificate).
3. The relay looks the hostname up in an in-memory cache (about 30 seconds), then in KV, and forwards the request to the matching Convex target, keeping method, path, query, headers and body. WebSocket upgrades pass straight through.
4. Unknown or paused hostnames get a `404 {"error":"unknown_host"}`.

For every app you add, two addresses are created together: `<name>.<base>` → `https://<deployment>.convex.cloud` (client and WebSocket) and `<name>-site.<base>` → `https://<deployment>.convex.site` (HTTP actions, webhooks, sign-in). The `.site` one is optional.

The admin Worker validates your session on every `/api` call, writes to D1 (source of truth), and keeps KV in sync for the relay. A change is live everywhere within about 60 seconds.

## Using it with your app

| Setup | Variable | Value |
|---|---|---|
| Vite | `VITE_CONVEX_URL` | `https://<name>.<base>` |
| Next.js | `NEXT_PUBLIC_CONVEX_URL` | `https://<name>.<base>` |
| Any other client | your Convex client URL setting | `https://<name>.<base>` |
| `.site` address | wherever you use it (`CONVEX_SITE_URL`, webhook URLs, auth provider callbacks) | `https://<name>-site.<base>` |

- **Using a coding agent?** Copy the "Message for your AI agent" from the app's details. It lists the addresses and links to `https://<ADMIN_HOST>/llms.txt`, a public guide (no login, no app data) that tells the agent how to use them and when to ask you about [real visitor IP](apps/relay/README.md#real-client-ip-opt-in-client_ip_secrets).
- **Webhooks and sign-in callbacks:** update every third party that calls your `.convex.site` address (payment webhooks, OAuth providers) to the `-site` address, or leave them as they are if they are server-to-server and not affected by the block.
- **Moving an app to another domain:** add a second address to the same app (app details → Addresses → Add another address), switch your app over, watch "last used" on the old one, then remove it.
- **Frontend hosting does not matter.** Set the variable in Vercel, Netlify or anywhere else and redeploy.

## Security model

- **Login.** Built-in username, password (PBKDF2-SHA256, 100,000 iterations (the most the Workers runtime allows), per-user salt) and a 6-digit authenticator code (RFC 6238). TOTP secrets are encrypted at rest (AES-256-GCM). Ten single-use recovery codes are stored only as hashes. Nothing is sent to a third party.
- **Sessions.** A random 256-bit id in an `HttpOnly; Secure; SameSite=Strict` cookie, valid for 7 days, stored hashed in D1. "Log out all devices" ends all of them.
- **Brute force.** Failed logins are rate-limited per username and per IP, with the same generic message for a wrong username, password or code.
- **CSRF.** State-changing API calls must be JSON and carry an `Origin` equal to your admin host.
- **Browser hardening.** The dashboard is served with a strict Content-Security-Policy (own origin only, no inline scripts, no third-party requests), `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. It sends no analytics or telemetry and loads no external scripts or fonts.
- **Least privilege.** The Cloudflare API token exists only as a secret in the admin Worker and is never sent to the browser. The relay has no secrets and no write access.
- **Not an open proxy.** The relay forwards only to `https://<name>.convex.cloud` and `https://<name>.convex.site`. The same allow-list is checked when a route is saved and again on every request.
- **What the relay can and cannot see.** Traffic is encrypted between the browser and Cloudflare's edge, then the relay Worker handles it in the clear for as long as it takes to forward it, exactly as Convex's own Cloudflare front door does. The relay code does not log or store request bodies or authorization headers. It can only reach Convex hostnames. As with any proxy, you are trusting your own Cloudflare account and this code; read it, it is short (`packages/relay-core`).

Found a problem? See [SECURITY.md](SECURITY.md).

## Free-tier limits

Planned for Cloudflare's free plan. These figures were taken from the project plan and **must be re-checked against Cloudflare's current pricing pages before you rely on them**:

| Resource | Free allowance (verify) | Notes |
|---|---|---|
| Workers requests | 100,000 per day | every request to the relay counts, and so does every dashboard request; check Cloudflare's current rules for how WebSocket connections are counted |
| KV reads | 100,000 per day | the relay caches lookups for about a minute, so reads are far fewer than requests |
| D1 storage | 5 GB | the admin stores a few small tables |
| Custom hostnames for domains managed elsewhere | first 100 included, then $0.10 each per month; payment details required to enable | Cloudflare for SaaS, see [External domains](#external-domains-domains-managed-elsewhere); verify on the plans page |

Small and medium apps fit comfortably. A busy app can exceed 100,000 requests a day; in that case move to the paid Workers plan.

## Local development

```bash
pnpm install
pnpm dev:web:mock            # http://localhost:5173, demo data, no backend
```

Demo sign-in: user `demo`, password `demo-password-123`, code `123456`. A **Demo tools** button lets you trigger a session expiry, a conflicting edit, ECH switching back on, and so on. Add `?scenario=setup` to the URL to see first-time setup (setup token `demo-setup-token-0123456789abcdef`) or `?scenario=fresh` for an empty account with a missing permission.

To run against the real admin API locally:

```bash
cp apps/admin/.dev.vars.example apps/admin/.dev.vars
pnpm db:migrate
pnpm build:web
pnpm dev:admin               # API (and the built dashboard) on http://localhost:8787
pnpm dev:web                 # dashboard with hot reload on http://localhost:5173, /api proxied to 8787
```

This uses a local simulated D1 and KV only. Setup, sign-in, the health page and the activity log work as they do in production; the screens that talk to Cloudflare (domains, adding apps, checks) say **Cloudflare is not connected yet** until you put a real `CF_API_TOKEN` and `CF_ACCOUNT_ID` in `apps/admin/.dev.vars`. To start over locally: `pnpm admin:reset`.

More detail in [apps/admin/web/README.md](apps/admin/web/README.md).

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Browser shows `ERR_SSL_VERSION_OR_CIPHER_MISMATCH` | The certificate is not issued yet. Wait a few minutes and check SSL/TLS → Edge Certificates. The hostname must be attached as a **Custom Domain** on the relay, not as a plain route. |
| Still blocked on the affected network | Check `ech=` is gone for that exact hostname (`curl "https://dns.google/resolve?name=<host>&type=HTTPS"`), allow about 5 minutes, and clear Chrome's DNS cache at `chrome://net-internals/#dns`. |
| `404 unknown_host` | The address is paused, deleted, or not live yet. Wait 60 seconds after creating or editing it. |
| Dashboard says a permission is missing | Settings → Environment check lists the exact name. Add it to the API token; no redeploy needed. |
| The dashboard loads but shows "Not found" for `/api` calls | The admin Worker and the dashboard come from different versions. Redeploy with `pnpm deploy:admin`. |
| Cannot sign in, lost the authenticator | Use a recovery code at login. |
| Lost the authenticator **and** the recovery codes | `pnpm admin:reset --remote`, then set a new `SETUP_TOKEN` (`npx wrangler secret put SETUP_TOKEN` in `apps/admin`) and repeat first-time setup. Audit history is kept. |
| `/setup` says setup is already complete | An admin exists. Sign in, or reset as above. |
| `wrangler dev` complains about a missing assets directory | Build the dashboard first: `pnpm build:web`. |
| Domain managed elsewhere is stuck on "Waiting for DNS records" | Compare the CNAME with the guide's "Check with public DNS" link. Typical causes: the record was added at the wrong company, the name was typed twice (`quiz.proxy.customer.dev.customer.dev`), or the target has stray spaces. Press Re-check: it asks Cloudflare to look again. |
| External address shows "moved" | Cloudflare stopped waiting (7 days without the CNAME) or the CNAME was removed or points elsewhere. Add the record, then press Re-check; that restarts validation. |
| External address: certificate stays pending | Look for **CAA** records at your DNS provider that do not allow Google Trust Services, Let's Encrypt or SSL.com, and make sure the relay passes `/.well-known/pki-validation/*` through (it does by default). The page shows Cloudflare's own error text. |
| Checklist: "Custom Hostnames is turned on" fails | Enable it on the host zone ([step 1](#external-domains-domains-managed-elsewhere)); payment details are required even for the free 100. |
| Checklist: relay route fails, or an external address answers 522 or Cloudflare error 1016 | Add the Workers route of step 4, check the fallback origin is **Active** and that its DNS record is **proxied**. |
| Creating an external address says the hostname is already a custom hostname | Another tool or the dashboard owns it. Delete it in SSL/TLS → Custom Hostnames or pick another name; the admin never takes it over. |
| Cloudflare refuses a hostname (`hostname_rejected`) | Cloudflare does not allow `example.com`, `example.net`, `example.org`, reserved names or IP addresses as custom hostnames. Use your real domain. |

More in [docs/troubleshooting.md](docs/troubleshooting.md).

## FAQ

<details>
<summary><strong>Does this log my traffic?</strong></summary>

No. The relay code has no logging of requests, bodies or headers, and it stores only the hostname-to-target table. Cloudflare itself keeps whatever standard logs your account settings enable, and the admin keeps an audit log of changes you make in the dashboard (not of app traffic).
</details>

<details>
<summary><strong>Does it work with Vercel or Netlify frontends?</strong></summary>

Yes. The relay does not care where your frontend is hosted. You only set your Convex URL variable to the relay address and redeploy the frontend.
</details>

<details>
<summary><strong>Why not run the relay on Vercel?</strong></summary>

Convex clients depend on long-lived WebSocket connections, which Vercel Functions do not provide, so a Vercel relay would break realtime sync. Check Vercel's current documentation if this matters to you. A Node/Docker relay for VPS hosts is on the roadmap.
</details>

<details>
<summary><strong>Does it add latency?</strong></summary>

One extra hop inside Cloudflare's network. The target is under 20 ms added at p95 from the same region; measure it for your own traffic before relying on that figure.
</details>

<details>
<summary><strong>Is it legal and within terms of service?</strong></summary>

It is a plain forwarder to your own Convex deployments, running in your own Cloudflare account. That is ordinary use of both services, but terms and local rules differ, so check the current terms of Cloudflare and Convex and your local regulations. This project is not legal advice.
</details>

<details>
<summary><strong>Can I point it at any website?</strong></summary>

No, by design. Only Convex addresses are accepted, so it cannot be turned into a general-purpose proxy.
</details>

<details>
<summary><strong>Do I need Cloudflare for my domain?</strong></summary>

For the one-click flow, yes: the domain's DNS must be in your Cloudflare account. A domain managed elsewhere (Spaceship, Namecheap, GoDaddy and others) works through [External domains](#external-domains-domains-managed-elsewhere): you add one CNAME at your provider and one of your Cloudflare domains acts as the host zone.
</details>

## Roadmap

| Milestone | Scope | Status |
|---|---|---|
| M1 Relay core | relay Worker, HTTP and WebSocket forwarding, target allow-list | done |
| M2 Admin API and D1 | built-in login, sessions, zones, ECH, health, probe, audit, routes, deployments, aliases, primary hostname, export and import | done (tested against the dashboard's own client, see [apps/admin/README.md](apps/admin/README.md)) |
| M3 Dashboard | single-page dashboard, add-an-app flow, route details, aliases, domains, activity, settings, guide UI | done; runs against the real admin API, or against a built-in demo API with the same response shapes |
| M4 Polish (v1.0) | final README, mobile polish, deployment checklist | in progress |
| M5 External domains (v1.1) | domains managed at other providers via Cloudflare for SaaS: custom hostnames, host zone checklist, DNS records card, relay routing | built and tested against fakes; not yet run against a real account (see [docs/cloudflare-for-saas-notes.md](docs/cloudflare-for-saas-notes.md)) |
| M6 Health checks (v1.1) | scheduled checks and email alerts | planned |
| M7 v2 | roles and multi-user, Node/Docker relay adapter | planned |
| Later | passkey sign-in as an optional second option | planned, milestone not fixed |

Parts of the dashboard that need an endpoint an older admin does not have show a clear "not available in this version yet" message instead of failing.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Convex Relay contributors

