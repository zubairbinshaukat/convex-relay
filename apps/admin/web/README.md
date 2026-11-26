# admin-web (dashboard)

The Convex Relay dashboard: a single-page app (Vite, React 18, TypeScript, Tailwind v4, TanStack Query v5). In production it is built to `dist/` and served by the admin Worker as Workers Static Assets (`apps/admin/wrangler.toml` `[assets]`); only `/api/*` runs Worker code.

## Run it

```bash
pnpm install
pnpm dev:web:mock      # from the repo root: http://localhost:5173 against the in-browser demo API
pnpm dev:web           # same UI against the real admin API (proxy /api -> http://localhost:8787)
pnpm test:web          # Vitest + Testing Library
pnpm test:e2e          # Playwright (first run: pnpm --filter @convex-relay/admin-web exec playwright install chromium)
pnpm build:web         # type-check + production build into apps/admin/web/dist
```

### Demo mode (`VITE_MOCK=1`)

`src/mock/server.ts` implements every endpoint with realistic data and the failure cases from the PRD (E1-E25), behind the same `fetch` interface as the real API. Nothing in it is bundled into a production build.

- Sign in: user `demo`, password `demo-password-123`, code `123456` (or recovery code `ABCD-EFGH-JKLM-NPQR`).
- Demo apps: a storefront (`shop`, with an alias on a second domain whose ECH is on), a team chat (`chat`, still waiting for its certificate), notes, a habit tracker in an error state and a paused booking page. Names that are free for new apps: `studio`, anything else not listed.
- URL knobs: `?scenario=demo|setup|fresh`, `?cert=<seconds>` (how long a new route waits for its certificate), `?latency=<ms>`, `?reset=1`.
- Magic inputs: app name `taken` (address in use), `dnsrecord` (existing DNS record), `ratelimit` (429); a deployment ending in `-000` fails the live check (needs "save anyway"). Five wrong logins lock sign-in for 20 seconds.
- **Demo tools** (bottom right) simulates: someone else editing a route (409 conflict), session expiry (401), ECH switched back on, DNS records appearing.
- `window.__mock` exposes the same controls to tests and the console.

### Real API

`pnpm dev:web` proxies `/api` to `wrangler dev` (default `http://localhost:8787`, override with `VITE_API_TARGET`). The admin only accepts state-changing calls whose `Origin` equals its own host, so the dev proxy rewrites `Origin` to the target. Use the example `.dev.vars` (`ADMIN_HOST=localhost:8787`) and build the dashboard once (`pnpm build:web`) before `pnpm dev:admin`, because the Worker config points at `web/dist`.

Switching between mock and real needs no UI change: the UI only talks to `src/api/endpoints.ts`.

## Structure

```
src/
  api/        typed client (client.ts), endpoints, Zod schemas (types.ts), query keys, polling and stale times (queries.ts)
  mock/       in-browser demo API (server.ts) and its installer
  strings/    every user-facing string, by area (English only; one typed dictionary)
  features/   auth, routes (list, add drawer, detail, aliases), domains, activity, settings, guide, shell
  guide/      providers.ts: researched DNS provider help (steps, gotchas, docs, lastVerified)
  lib/        hostnames, clipboard, storage (try/catch wrapped), theme, location (hash routes), time
  ui/         buttons, dialog/drawer (focus trap, no injected styles), popovers, tabs, toasts, status badges,
              visuals.tsx: request-path drawing, stepper, progress ring, status dot, monogram, celebration, page/section headers
test/         Vitest component and flow tests (run against the mock)
e2e/          Playwright: critical flows, WCAG check (axe), screenshots
```

## Design notes

- **Visual language.** Warm paper and deep teal, with an amber "signal" accent reserved for the relay drawings. The recurring picture is the request path: visitors, your address (the relay), Convex. It appears on the Apps hero, on every app card (as a flowing line to its deployment), in the add flow (live connection check and review), in app details (with a health ring) and in the ECH explainer on Domains (blocked versus open). Tokens live in `src/styles.css`; dark mode is a designed palette, not an inversion.
- **Motion.** CSS only: flowing wires, pulsing dots for things in progress, a radar while DNS records are looked for, drawn check marks and a short confetti burst when an address goes live. Under `prefers-reduced-motion` every animation jumps to its end state and the looping decorations are hidden. Nothing conveys meaning through motion or colour alone; every state also has text.
- **Guide.** One idea per screen: provider tiles, the provider's click path as a timeline, records drawn as the provider's "add record" form (its own box names from `providers.ts`, numbered callouts, copy buttons, a local "I added this" tick that is not saved anywhere), checking with stage progress, then a celebration. The drawing is labelled as a simplified drawing, not a screenshot, and the verification level and date of each provider stay visible.

- **One page.** Sections (`#routes`, `#domains`, `#activity`, `#settings`) are anchors. Drawers and modals are also hash routes: `#add`, `#add/<domainId>`, `#route/<id>`, `#guide/<routeId>`. A top nav on desktop, a bottom tab bar on phones.
- **401 = back to login.** Any protected call answering 401 clears the query cache and shows the login screen, never stale data. Add-an-app drafts (no secrets) are kept in `localStorage` and restored after signing in again.
- **404 `not_found` = "not available in this version yet"** for endpoints that ship later (aliases, external domains, export/import).
- **Polling (E8).** Routes that are provisioning or waiting for a certificate or DNS are re-fetched every 15 s for 10 minutes, then every 5 minutes, paused while the tab is hidden. No timeout for waiting on DNS (E9).
- **Conflicts (E14).** Saves send the `updatedAt` last seen; a 409 `conflict` keeps the form as typed and offers a reload.
- **Security.** No `dangerouslySetInnerHTML`; the QR code is drawn as SVG from the module matrix; no tokens or secrets in storage; the CSP in `public/_headers` is "own origin only" and the build needs no inline script or style; fonts are bundled (Fraunces variable) plus system stacks; no third-party requests (the DNS "check" links only open when clicked).

## API contract the dashboard expects

Endpoints that exist today use the shapes in `@convex-relay/shared` and `apps/admin/README.md`. For the ones still being built, the dashboard parses (Zod, `src/api/types.ts`) exactly these shapes; the mock implements them:

| Endpoint | Request | Response |
|---|---|---|
| `GET /api/routes` | | `{ routes: Route[] }` |
| `GET /api/routes/:id` | | `{ route, domain, siblings: Route[], checks: Check[], dnsRecords? }` |
| `PATCH /api/routes/:id` | `{ target?, projectLabel?, enabled?, expectedUpdatedAt }` | `{ route, note? }`; 409 `conflict` on a stale `expectedUpdatedAt` |
| `DELETE /api/routes/:id` | | `{ deleted: string[], reminder?: DnsRecord[] }` |
| `POST /api/routes/:id/check` | | same as `GET /api/routes/:id` |
| `POST /api/deployments` | `{ domainId, name, target, includeSite, projectLabel?, saveAnyway? }` | `{ group, routes: Route[], note }` |
| `POST /api/deployments/:group/hostnames` | `{ domainId, name }` | same as create |
| `DELETE /api/deployments/:group/hostnames/:hostname` | `{ newPrimary? }` | `{ deleted, reminder? }`; 409 `last_hostname`, 409 `primary_required` |
| `PATCH /api/deployments/:group/primary` | `{ hostname }` | `{ ok: true }` |
| `GET/POST /api/external-domains`, `DELETE /api/external-domains/:id` | `{ name, hostZoneId }` | `{ domains[], hostZoneSetup? }`, `{ domain }` |
| `GET /api/export`, `POST /api/import[?dryRun=1]` | export file | `{ version: 1, exportedAt, domains, routes }`, `{ dryRun, creates, updates, conflicts }` |

`Route` = `{ id, domainId, domainName, mode: "cloudflare"|"external", deploymentGroup, projectLabel, hostname, kind: "cloud"|"site", targetUrl, enabled, status, statusDetail, lastCheckedAt, isPrimary?, lastSeenAt?, createdAt, updatedAt }`. `Check` = `{ key: "hostname"|"dns"|"certificate"|"ech"|"relay", state: "ok"|"pending"|"failed"|"unknown", at, detail }`. `DnsRecord` = `{ id, purpose: "traffic"|"cert"|"ownership", type: "CNAME"|"TXT", name, value, status: "pending"|"verified"|"error" }`. Zone entries may carry an optional `domainId`; the dashboard falls back to the zone id when sending `domainId`.

Error bodies are always `{ error: { code, message, hint } }`; the dashboard shows `message` and `hint` and branches on `code` (`hostname_taken`, `dns_record_exists`, `target_unreachable`, `conflict`, `last_hostname`, `primary_required`, `rate_limited`, `missing_permission`, `unauthenticated`, `not_found`).

## Provider guide content

`src/guide/providers.ts` holds the per-provider steps for the "Connect your own domain" guide. Each entry has `lastVerified`, a `verification` level (`verified`, `partial`, `generic`) and a `note` for anything that could not be confirmed. Rules for editing it are in [CONTRIBUTING.md](../../../CONTRIBUTING.md).
