# Contributing

Thanks for helping. This is a small TypeScript monorepo (pnpm workspaces); everything runs on Node 22+.

## Layout

| Path | What it is |
|---|---|
| `packages/relay-core` | pure request-forwarding logic (Web standard APIs only) and the Convex target allow-list |
| `packages/shared` | Zod schemas, types and hostname helpers shared by the admin and the dashboard |
| `packages/cf-client` | typed Cloudflare API client with retries and error mapping |
| `apps/relay` | the relay Worker (hot path, no secrets) |
| `apps/admin` | the admin Worker: auth, sessions, `/api`, and it serves the dashboard |
| `apps/admin/web` | the dashboard (Vite, React, Tailwind, TanStack Query) |
| `migrations` | D1 SQL migrations |

## Getting started

```bash
pnpm install
pnpm typecheck
pnpm test            # unit and component tests; no network, no Cloudflare account
pnpm dev:web:mock    # dashboard with the demo API
pnpm test:e2e        # Playwright flows (first run: pnpm --filter @convex-relay/admin-web exec playwright install chromium)
```

## Ground rules

- **Never touch a real Cloudflare account in tests.** Cloudflare and Convex are always mocked.
- **No secrets in the repo**, including example files, screenshots and test data.
- **The relay must stay tiny and secret-free.** Anything that needs the API token belongs in the admin.
- **Keep the allow-list in one place** (`packages/relay-core`). Do not add a second copy.
- **Dashboard wording lives in `apps/admin/web/src/strings`.** Write for a non-technical owner: say what happened, why, and what to do. Show the technical value for those who want it, never instead of the explanation.
- **Accessibility is a requirement**, not polish: labelled inputs, visible focus, 44 px touch targets, colour is never the only signal. `pnpm test:e2e` runs an automated WCAG check in both themes.
- **No third-party requests from the dashboard** (CSP is "own origin only"). No analytics, no CDNs, no web fonts from elsewhere.
- Provider help in `apps/admin/web/src/guide/providers.ts` must be written from the provider's **current official documentation**, paraphrased, with `lastVerified` and a note for anything that could not be confirmed.

## Pull requests

- Keep them focused; add or update tests next to the change.
- Run `pnpm typecheck` and `pnpm test` before opening one.
- Describe what changed and why, and include screenshots for UI changes (`pnpm --filter @convex-relay/admin-web screenshots` regenerates the README images).
