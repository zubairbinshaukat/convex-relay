\# Convex Relay — Product Requirements Document



Version 0.1 · 26 Nov 2026 · Owner: Zubair



\---



\## 1. Overview



\### 1.1 Problem

Some networks (confirmed: several Pakistani ISPs) block TLS connections that use

Encrypted Client Hello (ECH). Convex deployments (`\*.convex.cloud`, `\*.convex.site`)

sit behind Cloudflare with ECH enabled, so Chrome, Edge, Brave and Firefox fail to

connect on those networks. Safari and VPN users are unaffected. Convex cannot

disable ECH on its side.



\### 1.2 Solution

A self-hosted relay: browsers connect to the owner's own hostname

(e.g. `quiz.proxy.rulebox.org`), on a zone where ECH is turned off. A Cloudflare

Worker forwards HTTP and WebSocket traffic to the real Convex deployment.

Server-to-server traffic is not subject to the ECH block.



An admin panel lets the owner add, test and remove relay routes across any number

of domains without touching code or DNS by hand.



\### 1.3 Goals

\- G1. Any Convex app works on ECH-blocking networks by changing one env var.

\- G2. Adding a new deployment takes under 1 minute from the panel.

\- G3. Works for domains on Cloudflare (one-click) and domains elsewhere such as

&#x20; Spaceship (guided: panel shows records to paste).

\- G4. Runs entirely on Cloudflare's free tier for small and medium apps.

\- G5. Open-source friendly: anyone can clone, follow the README, and deploy.



\### 1.4 Non-goals

\- Not a general-purpose proxy. Targets are restricted to Convex URLs.

\- Not proxying the Convex dashboard (dashboard.convex.dev).

\- No multi-tenant SaaS billing in v1 (single owner / small team).



\### 1.5 Users

\- Owner/admin: developer running one or more Convex apps.

\- Team members: not supported in v1 (single admin account); multi-user and roles come in v2 (see D5).

\- End users of the apps: never see the panel; only benefit from working connections.



\---



\## 2. Architecture



\### 2.1 Components



| Component | Runtime | Responsibility |

|---|---|---|

| `relay` | Cloudflare Worker | Hot path. Resolve hostname to target, forward HTTP + WebSocket. No secrets. |

| `admin` | Cloudflare Worker + Static Assets | Serves React dashboard and `/api/\*`. Holds Cloudflare API token. |

| D1 `relay\_db` | Cloudflare D1 | Source of truth: domains, routes, audit log. |

| KV `RELAY\_ROUTES` | Cloudflare KV | Read-optimised copy of active routes for the relay. |



\### 2.2 Request flow (end user)

1\. App client connects to `https://quiz.proxy.rulebox.org` (HTTP or `wss://`).

2\. Request reaches the `relay` Worker (custom domain or custom hostname).

3\. Relay looks up hostname: in-memory cache (30 s TTL) → KV.

4\. Found: rewrite URL to target origin, keep path, query, method, headers, body;

&#x20;  `fetch(new Request(upstream, request))` (preserves WebSocket upgrade).

5\. Not found: `404` JSON `{ "error": "unknown\_host" }`, except in passthrough mode

&#x20;  (see 3.3) where unknown hosts are passed to origin with `fetch(request)`.



\### 2.3 Admin flow

1\. Owner opens `https://proxy.rulebox.org` → built-in login (password + authenticator code, see 6.1).

2\. `admin` Worker validates the session cookie against D1 `sessions` on every `/api` call.

3\. React app calls `/api/\*`; API reads/writes D1, syncs KV, calls Cloudflare API.



\### 2.4 Why two Workers

\- Least privilege: the internet-facing relay has no API token.

\- Relay stays tiny and fast; admin can grow without affecting traffic.

\- Admin can be redeployed or broken without taking apps down.



\---



\## 3. Domain modes



Each domain registered in the panel has a `mode`.



\### 3.1 Mode A: Cloudflare zone (default, one-click)

\- Domain's DNS is on Cloudflare in the same account.

\- Panel lists zones automatically via `GET /zones` (any zone the token can read).

\- Owner enables a zone in the panel and sets its \*\*proxy base\*\*

&#x20; (default `proxy.<zone>`, may be empty for `<name>.<zone>`).

\- Route creation: attach hostname to `relay` as a \*\*Workers Custom Domain\*\*

&#x20; (`PUT /accounts/{account\_id}/workers/domains`). Cloudflare creates DNS and

&#x20; issues a certificate per hostname (covers multi-level names like

&#x20; `a.proxy.zone`, which the free Universal SSL wildcard does not).

\- ECH: panel reads zone setting `ech` and offers one-click \*\*Turn off ECH\*\*

&#x20; (`PATCH /zones/{zone\_id}/settings/ech {"value":"off"}`).



\### 3.2 Mode B: External domain (Spaceship, GoDaddy, Namecheap, etc.)

\- Domain's DNS stays at the external provider.

\- Uses \*\*Cloudflare for SaaS (custom hostnames)\*\* on a designated \*\*host zone\*\*

&#x20; (a Mode A zone, e.g. `rulebox.org`). Free for first 100 custom hostnames.

\- One-time host-zone setup (manual, see README): fallback origin record

&#x20; `saas.<host-zone>` (AAAA `100::`, proxied), fallback origin set, relay Worker

&#x20; route on the host zone (see 3.3).

\- Route creation: `POST /zones/{host\_zone\_id}/custom\_hostnames`

&#x20; with `{ hostname, ssl: { method: "txt", type: "dv" } }`.

\- Panel shows a \*\*DNS records card\*\* with copy buttons:

&#x20; - CNAME `<name>.proxy` → `saas.<host-zone>`

&#x20; - TXT certificate validation record(s) from `ssl.validation\_records`

&#x20; - TXT ownership record from `ownership\_verification` (if returned)

\- Panel polls status (`pending` → `active`) and shows per-record ✓ / ✗.

\- No ECH record is published for external DNS, so ECH is never used.

&#x20; \*\*Amended 27 Nov 2026 (wrong as written):\*\* the owner's CNAME to `saas.<host-zone>` makes resolvers return the HTTPS

&#x20; record (with `ech=`) of the host zone's fallback origin while ECH is on for the host zone. E10/E24 therefore apply to the

&#x20; \*\*host zone\*\*: setup checks and route checks read its ECH state and offer \*\*Turn off ECH\*\* for it.

\- \*\*Amended 27 Nov 2026 (certificate validation):\*\* routes are created with `ssl: { method: "http", type: "dv" }`, not `txt`.

&#x20; The owner then adds one CNAME; Cloudflare serves the validation token itself and renews automatically. TXT validation

&#x20; records are only shown when Cloudflare returns them (`txt` method); the ownership TXT is optional pre-validation.

&#x20; Cloudflare for SaaS needs payment details on file even for the 100 free hostnames; extra hostnames cost $0.10 each

&#x20; (verify on the plans page). Details: `docs/cloudflare-for-saas-notes.md`.

\- Delete: remove custom hostname; panel reminds owner to delete records at provider.



\### 3.3 Relay routing for Mode B

\- Preferred: Worker route pattern matching the external hostnames on the host zone.

&#x20; \*\*Amended 27 Nov 2026:\*\* Cloudflare's own docs recommend `\*/\*` and also document per-hostname routes. Because `\*/\*`

&#x20; also catches the host zone's own hostnames (and may take precedence over Custom Domains such as the admin), the one-time

&#x20; setup recommends a narrow route per external domain base (`\*.<proxy-base>/\*` → relay), with the per-hostname pattern or

&#x20; `\*/\*` as fallbacks. The relay passes `/.well-known/pki-validation/\*`, `/.well-known/acme-challenge/\*` and

&#x20; `/.well-known/cf-custom-hostname-challenge/\*` through untouched (required for certificate issuance and renewal) and takes

&#x20; `PASSTHROUGH\_ZONE` so that with `\*/\*` only the host zone's own hosts pass through.

\- Fallback: route `\*/\*` on the host zone with \*\*passthrough\*\* for unknown hosts

&#x20; so the host zone's own sites keep working. Panel warns this counts every request

&#x20; on that zone against the Workers free quota.



\### 3.3.1 Automatic route management for external domains

(Added 27 Nov 2026.)

\- On "Add external domain", admin creates Worker route

&#x20; `\*.<proxy\_base>/\*` → relay on the host zone via

&#x20; `POST /zones/{host\_zone\_id}/workers/routes`.

\- Store `route\_id` on the domain row; delete the route when the domain is removed.

\- If the API rejects the pattern, show a clear message and offer the

&#x20; `\*/\*` + passthrough fallback (one-time, documented in README).

\- Domains page shows route status per external domain (present / missing)

&#x20; with a "Recreate route" button.

\- Implemented in M5 as: migration `0005` (`domains.route\_id`); a refused pattern still adds the domain (warning

&#x20; `route\_pattern\_rejected`, state `missing`); `POST /api/external-domains/:id/route` is the Recreate route action;

&#x20; an identical existing route is adopted; the state is also `manual` when another relay route (the fallback) covers the base;

&#x20; one route per address base (409 `proxy\_base\_taken`). The rest of the host zone setup stays read-only.
\### 3.4 Hostname scheme (default, configurable)

For each Convex deployment, two routes are created together:

\- `<name>.<base>` → `https://<deployment>.convex.cloud` (client + WebSocket)

\- `<name>-site.<base>` → `https://<deployment>.convex.site` (HTTP actions, webhooks, auth)



The `.site` route can be skipped per deployment.



\---



\## 4. Functional requirements



\### 4.1 Screens



\*\*F1. Routes (home)\*\*

\- Table grouped by project label; columns: hostname, target, kind (cloud/site),

&#x20; domain, status badge, last checked.

\- Status badges: Active, Pending certificate, Pending DNS (Mode B), ECH on,

&#x20; Unreachable, Error.

\- Search, filter by domain and status.

\- Row actions: copy URL, copy env line, test, edit, delete.

\- Empty state: "Add your first deployment" + CTA.



\*\*F2. Add deployment (drawer, 4 steps)\*\*

1\. Domain: dropdown of enabled domains (Mode A and Mode B), shows mode and ECH state.

2\. Name: subdomain input with live full-hostname preview for both routes;

&#x20;  inline validation.

3\. Target: paste any of: deployment name (`gallant-civet-568`), `.convex.cloud`

&#x20;  URL, or `.convex.site` URL. Panel derives both URLs and probes them

&#x20;  ("This Convex deployment is running"). Toggle: include `.site` route.

4\. Review → \*\*Create\*\*. Live checklist:

&#x20;  - Mode A: Hostname registered → Certificate active → ECH off → Relay reachable

&#x20;  - Mode B: Custom hostname created → DNS records card → waiting for records →

&#x20;    Certificate active → Relay reachable

&#x20;  Drawer can be closed; progress continues in route detail.



\*\*F3. Route detail\*\*

\- Health checklist (same items as F2) with timestamps and Re-check button.

\- Copy blocks: full URL, env lines for Vite / Next.js / generic:

&#x20; `VITE\_CONVEX\_URL=https://quiz.proxy.rulebox.org`

&#x20; `CONVEX\_SITE\_URL=https://quiz-site.proxy.rulebox.org`

\- Mode B: DNS records card.

\- Edit target (keeps hostname), edit project label, enable/disable route

&#x20; (disabled = removed from KV, hostname kept), delete.



\*\*F4. Domains\*\*

\- Section "Cloudflare zones": all zones from API with toggle Enable,

&#x20; proxy base input, ECH status + Turn off ECH button, count of routes.

\- Section "External domains": Add external domain (domain name + host zone),

&#x20; list with route counts.

\- Host zone setup status for Cloudflare for SaaS (fallback origin set? route present?)

&#x20; with links to README steps when incomplete.



\*\*F5. Activity log\*\*

\- Every mutation: timestamp, actor username (from session), action, target, result.

\- Filter by action and date.



\*\*F6. Settings\*\*

\- Read-only environment check: token present, token permissions verified

&#x20; (`GET /user/tokens/verify` + test calls), account ID, D1/KV bindings OK.

\- Default hostname scheme (`-site` suffix), default proxy base pattern.

\- Export all routes as JSON; Import JSON (dry-run preview, then apply).



\### 4.2 API (admin Worker, all under `/api`, JSON)



| Method | Path | Purpose |

|---|---|---|

| GET | `/api/me` | Current user from session |

| GET | `/api/health` | Bindings, token, permission checks |

| GET | `/api/zones` | Cloudflare zones + enabled state + ECH status |

| PATCH | `/api/zones/:zoneId` | Enable/disable, set proxy base |

| POST | `/api/zones/:zoneId/ech-off` | Turn off ECH |

| GET | `/api/external-domains` | List Mode B domains |

| POST | `/api/external-domains` | Add Mode B domain |

| DELETE | `/api/external-domains/:id` | Remove (only if no routes) |

| GET | `/api/external-domains/:id/setup` | \*\*Added 27 Nov 2026.\*\* Host zone setup checklist (read-only), also `GET /api/external-domains/setup?hostZoneId=&proxyBase=` before the domain exists |

| GET | `/api/routes` | List routes with cached status |

| POST | `/api/deployments` | Create route pair (or single) |

| GET | `/api/routes/:id` | Route detail incl. DNS records for Mode B |

| PATCH | `/api/routes/:id` | Edit target/label/enabled |

| DELETE | `/api/routes/:id` | Delete route + Cloudflare resources |

| POST | `/api/routes/:id/check` | Run health checks now |

| POST | `/api/probe` | Validate a Convex URL without saving |

| GET | `/api/audit` | Activity log (paginated) |

| GET | `/api/export` | All config as JSON |

| POST | `/api/import` | Import (`?dryRun=1` supported) |

| GET | `/api/auth/status` | Public. `{ setupRequired, authMode }` |

| POST | `/api/auth/setup/start` | Public, only while no admin exists. Checks `SETUP_TOKEN`, username, password; returns TOTP secret + QR URI |

| POST | `/api/auth/setup/finish` | Public, only while no admin exists. Confirms one TOTP code, creates admin, returns 10 recovery codes once |

| POST | `/api/auth/login` | Public. Username + password + TOTP or recovery code; sets session cookie; rate limited |

| POST | `/api/auth/logout` | End the current session |

| POST | `/api/auth/logout-all` | End all sessions ("Log out all devices") |



Errors: `{ "error": { "code": "hostname\_taken", "message": "...", "hint": "..." } }`.



\### 4.3 Data model (D1)



```sql

CREATE TABLE domains (

&#x20; id TEXT PRIMARY KEY,            -- uuid

&#x20; name TEXT NOT NULL UNIQUE,      -- rulebox.org

&#x20; mode TEXT NOT NULL,             -- 'cloudflare' | 'external'

&#x20; zone\_id TEXT,                   -- mode cloudflare

&#x20; host\_zone\_id TEXT,              -- mode external

&#x20; proxy\_base TEXT NOT NULL,       -- 'proxy.rulebox.org' or 'rulebox.org'

&#x20; enabled INTEGER NOT NULL DEFAULT 1,

&#x20; created\_at TEXT NOT NULL,

&#x20; updated\_at TEXT NOT NULL

);



CREATE TABLE routes (

&#x20; id TEXT PRIMARY KEY,

&#x20; domain\_id TEXT NOT NULL REFERENCES domains(id),

&#x20; deployment\_group TEXT NOT NULL, -- links cloud + site pair

&#x20; project\_label TEXT,

&#x20; hostname TEXT NOT NULL UNIQUE,

&#x20; kind TEXT NOT NULL,             -- 'cloud' | 'site'

&#x20; target\_url TEXT NOT NULL,

&#x20; enabled INTEGER NOT NULL DEFAULT 1,

&#x20; cf\_resource\_type TEXT NOT NULL, -- 'workers\_domain' | 'custom\_hostname'

&#x20; cf\_resource\_id TEXT,

&#x20; status TEXT NOT NULL,           -- 'provisioning'|'pending\_dns'|'pending\_cert'|'active'|'error'|'disabled'

&#x20; status\_detail TEXT,

&#x20; last\_checked\_at TEXT,

&#x20; created\_at TEXT NOT NULL,

&#x20; updated\_at TEXT NOT NULL

);



CREATE TABLE audit\_log (

&#x20; id INTEGER PRIMARY KEY AUTOINCREMENT,

&#x20; at TEXT NOT NULL,

&#x20; actor TEXT NOT NULL,

&#x20; action TEXT NOT NULL,

&#x20; subject TEXT,

&#x20; result TEXT NOT NULL,           -- 'ok' | 'error'

&#x20; detail TEXT

);

```



Auth tables (see 6.1):

```sql
CREATE TABLE admin (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,        -- PBKDF2-SHA256, base64
  password_salt TEXT NOT NULL,        -- per-user
  totp_secret_enc TEXT NOT NULL,      -- AES-GCM, key derived from SESSION_SECRET
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE recovery_codes (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,            -- hashed, never stored in clear
  used_at TEXT                        -- NULL = unused, single-use
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,           -- SHA-256 of the random cookie value
  admin_id TEXT NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,           -- created_at + 7 days
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE auth_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  username TEXT,
  ip TEXT NOT NULL,
  ok INTEGER NOT NULL                 -- 1 success, 0 failure
);
```

`audit_log.actor` stores the admin username. Passkeys get their own table in M4.

KV value per route: key = hostname, value = JSON

`{ "target": "https://x.convex.cloud", "v": 1 }`. Only enabled + provisioned routes.



\### 4.4 Relay Worker requirements

\- R1. Lookup order: module-level Map (30 s TTL) → KV `get(host, { cacheTtl: 60 })`.

\- R2. Forward with `fetch(new Request(upstream, request))`; do not buffer bodies.

\- R3. WebSocket upgrades must work (Convex sync protocol).

\- R4. Reserved path `/\_relay/health` returns `{ ok, host, routed: bool }`

&#x20; without forwarding (used by admin checks).

\- R5. Add response header `x-relay: 1`; never strip Convex CORS headers.

\- R6. Passthrough mode (env `PASSTHROUGH\_UNKNOWN=true`) for Mode B `\*/\*` routes.

\- R7. No logging of request bodies or auth headers.



\---



\## 5. Edge cases and error handling



| # | Case | Expected behaviour |

|---|---|---|

| E1 | Subdomain invalid (chars, >63, leading/trailing `-`) | Inline error, Create disabled with reason shown |

| E2 | Hostname already a route | Error `hostname\_taken`, link to existing route |

| E3 | Hostname already has a DNS record (Mode A) | Error with hint to remove record or pick another name |

| E4 | Full hostname > 253 chars | Inline error |

| E5 | Target not a Convex URL | Inline error; only `https://<name>.convex.(cloud|site)` accepted |

| E6 | Target probe fails / deployment deleted | Warning, allow "save anyway" with explicit confirm |

| E7 | Partial failure during create (CF resource ok, D1/KV fails) | Roll back CF resource; if rollback fails, mark route `error` with "Clean up" button |

| E8 | Certificate pending | Status `pending\_cert`, auto-poll every 15 s for 10 min, then every 5 min |

| E9 | Mode B records not added | Status `pending\_dns`, per-record status, no timeout, reminder after 24 h. \*\*Amended 27 Nov 2026:\*\* the admin never times out, but Cloudflare stops waiting after 7 days (hostname becomes `moved`, `deleted` 7 days later); a check restarts validation. |

| E10 | ECH turned back on for a zone | All routes on that zone show `ECH on` warning; banner on home |

| E11 | KV propagation delay | UI note "Live everywhere within \~60 seconds" after create/edit |

| E12 | Token missing permission | `/api/health` lists exact missing permission names |

| E13 | Cloudflare API rate limit (429) | Retry with backoff (3 tries), then surface error |

| E14 | Concurrent edits | `updated\_at` optimistic check; 409 with "reload" prompt |

| E15 | Delete with external records still present | Delete CF resource; show reminder listing records to remove at provider |

| E16 | Zone removed from Cloudflare account | Domain marked `missing`; routes `error`; no auto-delete |

| E17 | Import with conflicts | Dry-run lists creates/updates/conflicts; apply skips conflicts |

| E18 | Disabled route requested by client | Relay returns 404 `unknown\_host` (or passthrough) |

| E19 | Session cookie missing, invalid or expired on `/api` | 401, never fall back to unauthenticated |

| E20 | Free-tier limits approached | Settings shows daily request estimate vs 100k Workers limit (from analytics API, best effort) |



\---



\## 6. Security and non-functional requirements



\- S1. Admin panel protected by the built-in login: password + TOTP authenticator
code, optional passkeys (see 6.1). No third-party auth service.

\- S2. Admin Worker validates the session on every `/api` call; only `/setup` and the
login endpoints are reachable without a session.

\- S3. Cloudflare API token stored only as Worker secret; never sent to browser.

\- S4. Relay has no secrets and no write access.

\- S5. Target allow-list: Convex domains only (prevents open-proxy abuse).

\- S6. CSRF: API accepts JSON only, checks `Origin` equals admin host.

\- S7. Security headers on admin: CSP (self only), `X-Frame-Options: DENY`,

&#x20; `Referrer-Policy: no-referrer`.

\- N1. Relay adds < 20 ms overhead at p95 (measured from same region).

\- N2. Admin usable on mobile (≥ 360 px).

\- N3. Accessible: keyboard navigable, labelled inputs, WCAG AA contrast.

\- N4. All Cloudflare API calls go through one typed client with retries and

&#x20; error mapping.



## 6.1 Authentication (self-contained, no third parties)

`AUTH_MODE`: `password_totp` (default) | `passkey` | `email_otp`

v1.0 (M2) ships `password_totp` with recovery codes only. `passkey` lands in M4;
`email_otp` needs email sending and lands with the Brevo work in M6.

### First-time setup
- Owner sets secret `SETUP_TOKEN` (random, 32+ chars) before first deploy.
- Visiting `/setup` while no admin exists asks for the setup token, then:

  username, password (min 12 chars), scan TOTP QR code, confirm one code,
  download 10 recovery codes.
- After setup, `/setup` is disabled permanently (until admin table is empty).

### Login (`password_totp`)
- Username + password + 6-digit TOTP (RFC 6238, 30 s step, ±1 step allowed).
- Password hashed with PBKDF2-SHA256 (Web Crypto, 100k iterations, per-user salt). Amended 27 Nov 2026: the
  Workers runtime rejects more than 100k PBKDF2 iterations (`NotSupportedError`), so 100k is the maximum.
- TOTP secret stored encrypted (AES-GCM, key from `SESSION_SECRET`).
- Recovery code can replace TOTP once; each code single-use, stored hashed.

### Passkeys (optional, added from Settings once logged in)
- WebAuthn registration/login; multiple passkeys per user; list + revoke.
- Can be set as required (disables password login).

### Protection
- Rate limits in D1 table `auth_attempts`: 5 failed logins per username per

  15 min, 20 per IP per hour → temporary lockout with generic message.
- Same error message for wrong username, password or code.
- Sessions: random ID in D1 `sessions`; cookie `HttpOnly; Secure;

  SameSite=Strict`; 7-day expiry; "Log out all devices" in Settings.
- All logins, failures, lockouts and setting changes go to `audit_log`.

### Lost access recovery
- Use a recovery code, or set a new `SETUP_TOKEN` and run

  `pnpm admin:reset` (clears admin + sessions in D1), then redo `/setup`.

### Secrets
- `SETUP_TOKEN`, `SESSION_SECRET` (both via `wrangler secret put`)



\### Free tier reference (verify current numbers at build time)

Workers 100k requests/day, KV 100k reads/day, D1 5 GB, Cloudflare for SaaS

100 custom hostnames.



\---



\## 7. Platform portability (Vercel and others)



\### 7.1 Key principle

The relay is independent of where the \*\*app frontend\*\* is hosted. A frontend on

Vercel, Netlify or anywhere else works unchanged: it only needs its Convex URL

env var pointed at the relay hostname. The relay itself needs:

1\. A hostname whose DNS does not publish ECH.

2\. TLS termination with a valid certificate.

3\. HTTP + WebSocket forwarding.



\### 7.2 Why Vercel is not a relay target in v1

Vercel Functions do not support long-lived WebSocket connections, and Convex

clients depend on WebSockets. A Vercel-hosted relay would break realtime sync.

Verify against current Vercel docs before revisiting.



\### 7.3 Design for portability

\- `packages/relay-core`: pure function

&#x20; `handle(request: Request, resolve: (host) => Promise<Target|null>): Promise<Response>`

&#x20; using only Web standard APIs.

\- Adapters:

&#x20; - `apps/relay-cloudflare` (v1, default)

&#x20; - `apps/relay-node` (v2): Hono on Node + Docker, behind Caddy for automatic TLS,

&#x20;   for VPS hosts (Hetzner, Fly.io, Railway). Supports WebSockets.

&#x20; - AWS CloudFront (documented recipe, no code) for users who prefer AWS.

\- `packages/providers`: interfaces `DnsProvider`, `CertProvider`, `RouteStore`.

&#x20; v1 implements Cloudflare + "manual" (show records). Future: Spaceship API,

&#x20; Route 53, Vercel DNS (records only).



\---



\## 8. Tech stack, repo layout, milestones



\### 8.1 Stack

\- TypeScript everywhere, pnpm workspaces.

\- Workers: Hono, Wrangler, D1 migrations, Zod for validation.

\- Dashboard: React 18 + Vite + Tailwind + TanStack Query + React Router.

\- Tests: Vitest + `@cloudflare/vitest-pool-workers`; Playwright for 3 critical UI flows.

\- CI: GitHub Actions (typecheck, test, deploy on main with `CLOUDFLARE\_API\_TOKEN`).



\### 8.2 Repo layout

```

/

├─ apps/

│  ├─ relay/            # Cloudflare Worker (hot path)

│  └─ admin/            # Worker (API) + /web (React dashboard)

├─ packages/

│  ├─ relay-core/

│  ├─ cf-client/        # typed Cloudflare API client

│  └─ shared/           # zod schemas, types, hostname utils

├─ migrations/          # D1 SQL

├─ docs/                # screenshots, troubleshooting

├─ PRD.md

└─ README.md

```



\### 8.3 Design direction

Calm and clean: warm off-white background (#F6F1E7), deep teal primary (#005C62),

serif headings, sans body, soft rounded cards, generous spacing, one primary

button per view, status shown with small coloured badges. Light and dark mode.



\### 8.4 Milestones and acceptance tests



\*\*M1 Relay core\*\*

\- `relay` deploys; KV entry `test.proxy.rulebox.org` → dev deployment.

\- ✓ `curl https://test.proxy.rulebox.org` returns "This Convex deployment is running".

\- ✓ App on blocked network (Chrome, no VPN) shows WS status 101 and live data.



\*\*M2 Admin API + D1\*\*

\- All `/api` endpoints, built-in auth (setup, login, sessions), Cloudflare client with retries.

\- ✓ Create/delete route via API creates/removes Workers custom domain + KV entry.

\- ✓ Rollback test: simulated D1 failure removes the custom domain.



\*\*M3 Dashboard\*\*

\- F1–F4 screens.

\- ✓ Add deployment end to end in < 1 minute (excluding certificate wait).

\- ✓ Every edge case E1–E6, E8, E10–E12 visible in UI.



\*\*M4 External domains (Mode B)\*\*

\- Custom hostnames, DNS records card, polling.

\- ✓ Spaceship domain route goes `pending\_dns` → `active` after pasting records.



\*\*M5 Polish\*\*

\- F5 activity log, F6 settings, import/export, mobile layout, README complete.



\---



\## 9. README setup guide (copy into README.md)



\### Prerequisites

\- Cloudflare account (free plan) with at least one domain added.

\- Node.js 20+, pnpm, Git.

\- A Convex project.



\### Step 1: Clone and install

```bash

git clone https://github.com/<you>/convex-relay.git

cd convex-relay

pnpm install

npx wrangler login

```



\### Step 2: Create storage

```bash

npx wrangler d1 create relay\_db

npx wrangler kv namespace create RELAY\_ROUTES

```

Copy the printed IDs into `apps/relay/wrangler.toml` and `apps/admin/wrangler.toml`.

```bash

pnpm db:migrate        # applies /migrations to D1

```



\### Step 3: Create a Cloudflare API token

Dashboard → My Profile → API Tokens → Create Token → Custom token:

\- Account → Workers Scripts → Edit

\- Account → Account Settings → Read

\- Zone → Zone → Read

\- Zone → Zone Settings → Edit (for turning off ECH)

\- Zone → DNS → Edit

\- Zone → Workers Routes → Edit

\- Zone → SSL and Certificates → Edit (custom hostnames, Mode B only)

\- Zone resources: the domains you will use.



\### Step 4: Set secrets and variables

```bash

cd apps/admin

npx wrangler secret put CF\_API\_TOKEN

npx wrangler secret put SETUP\_TOKEN      # random, 32+ chars

npx wrangler secret put SESSION\_SECRET   # random, 32+ chars

```

In `apps/admin/wrangler.toml` set: `CF\_ACCOUNT\_ID`, `RELAY\_WORKER\_NAME`,

`ADMIN\_HOST` (e.g. `proxy.rulebox.org`).



\### Step 5: Deploy

```bash

pnpm deploy:relay

pnpm deploy:admin

```



\### Step 6: Attach the admin hostname

Workers \& Pages → `admin` → Settings → Domains \& Routes → Add → Custom domain →

`proxy.<your-domain>`.



\### Step 7: Create the admin account

1\. Open `https://proxy.<your-domain>/setup` right after Step 6.

2\. Enter your `SETUP_TOKEN`, then choose a username and password (min 12 chars).

3\. Scan the QR code with an authenticator app, confirm one code, and save the
10 recovery codes somewhere safe.

`/setup` disables itself once the admin exists. See 6.1 for recovery.



\### Step 8: Turn off ECH on your domain

Open the panel → Domains → enable your zone → \*\*Turn off ECH\*\*.

Verify:

```bash

curl "https://dns.google/resolve?name=<your-domain>\&type=HTTPS"

```

The answer must not contain `ech=`. Allow \~5 minutes.



\### Step 9 (optional): External domains (Spaceship etc.)

\*\*Amended 27 Nov 2026:\*\* the exact, current steps (fallback origin, enabling Custom Hostnames, relay route, ECH, token

permission) are in README.md "External domains". The list below is the 2026-11-26 sketch.

On your host zone (a Cloudflare domain):

1\. DNS → Add record: AAAA, name `saas`, content `100::`, Proxied.

2\. SSL/TLS → Custom Hostnames → enable → fallback origin `saas.<host-zone>`.

3\. Workers Routes → add the relay route shown in the panel's Domains page.

4\. Panel → Domains → Add external domain.



\### Step 10: Add your first deployment

Panel → Add deployment → pick domain → name → paste Convex URL → Create.

Wait until status is \*\*Active\*\*.



\### Step 11: Point your app at the relay

```bash

\# Vite

VITE\_CONVEX\_URL=https://<name>.proxy.<your-domain>

\# Next.js

NEXT\_PUBLIC\_CONVEX\_URL=https://<name>.proxy.<your-domain>

```

Also update any place using your `.convex.site` URL (webhooks, auth callback

URLs, `CONVEX\_SITE\_URL`) to `https://<name>-site.proxy.<your-domain>`.



\### Step 12: Verify

\- Open the app in Chrome on an affected network without VPN.

\- DevTools → Network → WS → connection to your relay host with status \*\*101\*\*.



\### Troubleshooting

| Symptom | Fix |

|---|---|

| `ERR\_SSL\_VERSION\_OR\_CIPHER\_MISMATCH` | Certificate not issued yet; wait, check SSL/TLS → Edge Certificates. Hostname must be a Custom Domain, not a Route. |

| Still blocked on affected network | Check `ech=` is gone for the exact hostname; clear Chrome DNS cache at `chrome://net-internals/#dns`. |

| `unknown\_host` 404 | Route disabled or not yet propagated (wait 60 s). |

| Panel shows permission error | Add the listed permission to the API token. |

| Mode B stuck in pending | Check CNAME and TXT at the provider with `nslookup`; Cloudflare for SaaS fallback origin must be Active. |



\---

\## 10. Decisions (resolved 26 Nov 2026)



| # | Decision | Final |

|---|---|---|

| D1 | Hostname scheme for `.site` routes | `<name>-site.<base>` |

| D2 | Default proxy base | `proxy.<zone>` |

| D3 | Repo visibility | Public, open source (MIT) |

| D4 | External domains (Mode B) | After core (v1.1). Keep `domains.mode` column and provider interfaces in v1 so it plugs in without migration. Built in M5 (see `docs/cloudflare-for-saas-notes.md` for the doc-driven amendments). |

| D5 | Users and roles | Single role (admin) in v1. Store `actor` username in audit log and add nullable `role` column on a `users` table later; do not build role UI now. |

| D6 | Node/Docker relay adapter | v2 |

| D7 | Health checks + email alerts | After core (v1.1): Cron Trigger every 15 min; alert email via Brevo SMTP API when a route goes unhealthy or a zone's ECH turns on. |

| D8 | Relay domain | rulebox.org for now; must be swappable (see 4.5). |



\### 4.5.1 Aliases: UI

\- Route detail shows a \*\*Hostnames\*\* list for the deployment, each with its own

&#x20; status badge (Active / Pending certificate / ECH on), copy button and remove button.

\- \*\*Add another hostname\*\* opens a small dialog: domain dropdown + name input

&#x20; with live preview of both `<name>.<base>` and `<name>-site.<base>`.

\- The env-var copy block has a hostname picker, so the owner copies lines

&#x20; for the hostname they're moving to.

\- One hostname can be marked \*\*Primary\*\* (shown first in lists and used in

&#x20; copy blocks by default).



\### 4.5.2 Aliases: API

| Method | Path | Purpose |

|---|---|---|

| POST | `/api/deployments/:groupId/hostnames` | Add alias (creates cloud + site routes) |

| DELETE | `/api/deployments/:groupId/hostnames/:name` | Remove alias (both routes) |

| PATCH | `/api/deployments/:groupId/primary` | Set primary hostname |



\### 4.5.3 Aliases: edge cases

| # | Case | Expected behaviour |

|---|---|---|

| E21 | Removing the last hostname of a deployment | Blocked; offer "Delete deployment" instead |

| E22 | Removing the primary hostname | Ask which remaining hostname becomes primary |

| E23 | Editing the deployment's Convex target | Applies to all aliases at once; confirm dialog lists them |

| E24 | Alias on a domain where ECH is on | Allowed, but warning badge and Turn off ECH shortcut |

| E25 | Alias still receiving traffic before removal | Show last-seen time (from relay analytics, best effort) so the owner knows apps have switched |


\## 8.4 Milestones (revised)



\- \*\*M1\*\* Relay core

\- \*\*M2\*\* Admin API + D1 (Mode A only)

\- \*\*M3\*\* Dashboard (F1–F4, aliases from 4.5)

\- \*\*M4\*\* Polish: activity log, settings, import/export, README  ← v1.0 release

\- \*\*M5\*\* External domains (Mode B)                              ← v1.1

\- \*\*M6\*\* Scheduled health checks + Brevo email alerts           ← v1.1

\- \*\*M7\*\* Roles / multi-user, Node/Docker adapter                 ← v2

