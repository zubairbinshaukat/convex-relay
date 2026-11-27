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
  api/        typed client (client.ts), endpoints (endpoints.ts, shared Zod schemas), view types (types.ts),
              multi-call reads (loaders.ts, views.ts), the error codes the UI maps (codes.ts), query keys and polling (queries.ts)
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
- **404 `not_found` = "not available in this version yet"** for endpoints that ship later (today: external domains).
- **Polling (E8).** Routes that are provisioning or waiting for a certificate or DNS are checked and re-fetched every 15 s for 10 minutes, then every 5 minutes, paused while the tab is hidden. No timeout for waiting on DNS (E9).
- **Conflicts (E14).** Saves send the `updatedAt` last seen (the deployment's for target, label and primary, the route's for pausing); a 409 `conflict` keeps the form as typed and offers a reload.
- **Security.** No `dangerouslySetInnerHTML`; the QR code is drawn as SVG from the module matrix; no tokens or secrets in storage; the CSP in `public/_headers` is "own origin only" and the build needs no inline script or style; fonts are bundled (Fraunces variable) plus system stacks; no third-party requests (the DNS "check" links only open when clicked).

## API contract

There is one description of the wire format: the response interfaces and Zod schemas in `@convex-relay/shared` (`packages/shared/src/api.ts`, `auth.ts`, `responses.ts`). `src/api/endpoints.ts` parses every live response with them, the demo server (`src/mock`) builds every answer with them (and throws when a field is missing or unknown), and `apps/admin/test/contract.test.ts` runs this app's own client code (`src/api/*`) against the real Worker. `apps/admin/README.md` documents each endpoint.

What the screens combine (`src/api/loaders.ts`, `views.ts`):

| Screen | Calls |
|---|---|
| Apps list | `GET /api/deployments?ech=0` (hostnames, primary, version token), then one `POST /api/routes/:id/check` for each route that is still `pending_cert` / `pending_dns` (the server never promotes a route by itself; the check does), then the list again |
| App details | `POST /api/routes/:id/check` + `GET /api/routes/:id` + `GET /api/deployments/:group`; pending routes repeat all three every 15 s |
| Add an app | `GET /api/zones` (`domainId` of the chosen domain), `POST /api/probe`, `POST /api/deployments` |
| Edit target / label | `PATCH /api/deployments/:group` with the deployment's `updatedAt`; 409 `conflict`, 422 `target_unreachable` (then "Save anyway") |
| Pause / resume an address | `PATCH /api/routes/:id` for its main route and its `.site` route, each with its own `updatedAt` |
| Addresses | `POST .../hostnames`, `PATCH .../primary` (version token of the deployment), `DELETE .../hostnames/:name` (`newPrimary` when removing the primary) |
| Delete an app | `DELETE /api/deployments/:group`; 502 `deployment_delete_incomplete` lists what is left, send it again |
| Export / import | `GET /api/export`, `POST /api/import?dryRun=1`, then `POST /api/import[?cursor=N]` in a loop until `nextCursor` is `null` |

`src/api/codes.ts` lists every error code the UI gives a meaning of its own (a step, a field, a special message); the contract test checks that each one is a code the Worker can emit. Everything else is shown with the API's own `message` and `hint`. Error bodies are always `{ error: { code, message, hint, details? } }`. `404 not_found` means "this path does not exist on the server" (a feature of a later version); a deleted route, deployment or hostname is `route_not_found`, `deployment_not_found` or `hostname_not_found`, and a Cloudflare 404 is `cloudflare_not_found`.

External domains (`/api/external-domains`, the host zone checklist, DNS record cards on a route, the "records to remove" reminder) are part of the real API and their schemas live in `@convex-relay/shared` like every other answer. An older admin answers 404 `not_found` there and the UI shows "not available in this version yet". The demo server simulates Cloudflare for SaaS (a check advances a custom hostname from pending to active). `lastSeen` (when the relay last served an address, E25) is `null` on the real server; the demo server fills it in.
## Provider guide content

`src/guide/providers.ts` holds the per-provider steps for the "Connect your own domain" guide. Each entry has `lastVerified`, a `verification` level (`verified`, `partial`, `generic`) and a `note` for anything that could not be confirmed. Rules for editing it are in [CONTRIBUTING.md](../../../CONTRIBUTING.md).
