# admin (Cloudflare Worker, API only)

Admin API of Convex Relay: built-in login (password + authenticator code), sessions in D1, and
the `/api` resource endpoints (so far: zones, health, probe, audit; routes and deployments come next). No UI yet; the `/setup` screen arrives in M3.
Cloudflare Access is not used: the built-in login is the only protection.

Needs Node 22+ for Wrangler (the tests also run on Node 20) and pnpm.

## Configuration

`wrangler.toml` (placeholders are marked `REPLACE_ME`):

| Name | Kind | Purpose |
|---|---|---|
| `DB` | D1 binding to `relay_db` | admin, sessions, audit log, routes, domains |
| `RELAY_ROUTES` | KV binding | same namespace as the relay Worker |
| `CF_ACCOUNT_ID` | var | your Cloudflare account id |
| `RELAY_WORKER_NAME` | var | Worker that custom domains attach to (default `relay`) |
| `ADMIN_HOST` | var | hostname the admin is served on, e.g. `proxy.rulebox.org` |
| `CF_API_TOKEN` | secret | Cloudflare API token (PRD section 9, step 3) |
| `SETUP_TOKEN` | secret | random, 32+ chars; required once for `/setup` |
| `SESSION_SECRET` | secret | random, 32+ chars; derives the key that encrypts TOTP secrets |

Secrets live only in Cloudflare (`wrangler secret put`) or in the git-ignored `.dev.vars`.
Copy `.dev.vars.example` to `.dev.vars` for local work.

Changing `SESSION_SECRET` makes stored TOTP secrets undecryptable. Recovery codes keep working
(they do not depend on it), or run `pnpm admin:reset` and redo setup.

## Local development

```powershell
pnpm install
pnpm db:migrate         # applies /migrations to the LOCAL D1 only
pnpm dev:admin          # wrangler dev on http://localhost:8787
pnpm test               # whole workspace; Cloudflare and Convex are always mocked
pnpm typecheck
```

## API (this step)

All errors: `{ "error": { "code", "message", "hint" } }`.

| Method | Path | Auth |
|---|---|---|
| GET | `/api/auth/status` | public: `{ setupRequired, authMode }` |
| POST | `/api/auth/setup/start` | public, only while no admin exists. Body `{ setupToken, username, password }` -> `{ ticket, totpSecret, otpauthUri }` |
| POST | `/api/auth/setup/finish` | public, only while no admin exists. Body `{ setupToken, ticket, code }` -> `{ recoveryCodes }` (shown once) |
| POST | `/api/auth/login` | public. Body `{ username, password, code }` or `{ username, password, recoveryCode }` |
| POST | `/api/auth/logout`, `/api/auth/logout-all` | session |
| GET | `/api/me` | session |

### Cloudflare zones (Mode A), health, probe, audit

All of these need a session. `PATCH`/`POST` also need the `Origin` + JSON rules below. Cloudflare
failures map to the standard error body: `missing_permission` -> 403 (the hint names the exact token
permission, E12), `rate_limited` -> 429, other Cloudflare problems -> 502 (never 401, which means
"log in again"). The API token never appears in any response or log.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/api/zones` | | `{ zones: [{ id, name, status, configured, enabled, proxyBase, defaultProxyBase, routeCount, ech, echError, missing, updatedAt }] }` |
| PATCH | `/api/zones/:zoneId` | `{ enabled?, proxyBase?, expectedUpdatedAt? }` (at least one of the first two) | `{ zone: { id, name, enabled, proxyBase, updatedAt } }` |
| POST | `/api/zones/:zoneId/ech-off` | `{}` | `{ zoneId, ech, verified }` |
| GET | `/api/health` | | `{ ok, checks: { db, kv, accountId, token, permissions } }` |
| POST | `/api/probe` | `{ target }` | `{ deployment, cloud: { url, ok, status, error }, site: { ... } }` |
| GET | `/api/audit` | `limit` (1-200, default 50), `cursor`, `action`, `from`, `to` | `{ entries: [{ id, at, actor, action, subject, result, detail }], nextCursor }` |

- **Zones.** The list merges Cloudflare's zones with D1 `domains` rows. A zone with no row shows
  `configured: false`, `enabled: false` and the default base `proxy.<zone>`. A row whose zone Cloudflare
  no longer returns is listed with `missing: true` (E16) and is never deleted. ECH is read live per
  zone; a failed read gives `ech: null` plus `echError` for that zone only. At most 40 zones get an ECH
  read per request (enabled zones first; the rest report `echError.code = "ech_not_read"`) to stay inside
  the free plan's 50 subrequests.
- **PATCH.** Upserts the row (`mode = cloudflare`; a row created by PATCH starts disabled unless
  `enabled: true` is sent). `proxyBase` is a full hostname that is the zone or inside it
  (`proxy.rulebox.org`); `""` means the bare zone and is stored as the zone name. Pass the `updatedAt`
  you last saw as `expectedUpdatedAt` (or `null` if the zone was not configured yet): a mismatch
  answers 409 `conflict` and nothing is written (E14). The change is audited as `zone.update`.
- **ech-off.** The only place the admin changes a Cloudflare zone setting. PATCHes `ech` to `off`,
  re-reads it and returns what Cloudflare reports (`verified: false` if the re-read failed and the value
  is the PATCH echo). Audited as `zone.ech_off` (ok or error).
- **Health.** Always answers 200 with the findings. `permissions.items` lists the token permissions from
  PRD section 9 step 3 by their dashboard names. Cloudflare has no way to list a token's permissions
  without extra access, so each one is tested with a read-only call: a 403 gives `missing` (and the name
  appears in `permissions.missing`); a working read gives `ok` for Read permissions and `unverified` for
  Edit permissions, because Edit cannot be proven without changing something. Only `missing` fails
  the overall `ok`. `Zone > SSL and Certificates > Edit` is optional (Mode B) and never probed.
- **Probe.** `target` is a deployment name (`gallant-civet-568`), `https://<name>.convex.cloud` or
  `https://<name>.convex.site`; anything else is 400 `invalid_target` (E5). Only the validated name is
  used, to build `https://<name>.convex.cloud/version` and `.convex.site/version`. The server never
  fetches a user-supplied URL, never follows redirects (a 3xx is reported as `error: "redirect"`), and
  times out after 5 s (`error: "timeout"`). A deployment that is down is a 200 with `ok: false`.
- **Audit.** Newest first, keyset-paginated: pass `nextCursor` back as `cursor`. `action` is an exact
  match. `from` is inclusive; `to` includes its whole day when it is a date (`YYYY-MM-DD`). Times need a
  zone (`2026-11-27T10:00:00Z`; encode `+` as `%2B`). Bad values are 400 `invalid_request`.

Every other `/api` path needs a valid session cookie (`__Host-session`) and answers 401 otherwise.

Every POST/PUT/PATCH/DELETE must send `Content-Type: application/json` and an `Origin` header equal
to `https://<ADMIN_HOST>` (`http://` also for `localhost`). Browsers do this by themselves; with curl
add `-H "Origin: https://<ADMIN_HOST>"`.

## Deploy by hand (nothing here is run for you)

1. `npx wrangler login`
2. `npx wrangler d1 create relay_db` and `npx wrangler kv namespace create RELAY_ROUTES`;
   paste the ids into `apps/admin/wrangler.toml` (and the KV id into `apps/relay/wrangler.toml`).
3. Set `CF_ACCOUNT_ID` and `ADMIN_HOST` in `wrangler.toml`.
4. Remote migration (this changes the real database):
   `cd apps/admin && npx wrangler d1 migrations apply relay_db --remote`
5. Secrets, from `apps/admin`: `npx wrangler secret put CF_API_TOKEN`, `... SETUP_TOKEN`, `... SESSION_SECRET`
   (use e.g. `openssl rand -base64 48` for the last two).
6. `pnpm deploy:admin`, then attach `ADMIN_HOST` as a Custom Domain (Workers & Pages -> admin ->
   Settings -> Domains & Routes).
7. First account, before any UI exists:

```bash
H=https://<ADMIN_HOST>
curl -s $H/api/auth/status
curl -s -X POST $H/api/auth/setup/start -H "Origin: $H" -H "Content-Type: application/json" \
  -d '{"setupToken":"<SETUP_TOKEN>","username":"owner","password":"<12+ chars>"}'
# scan otpauthUri as a QR code (or type totpSecret into your authenticator), then:
curl -s -X POST $H/api/auth/setup/finish -H "Origin: $H" -H "Content-Type: application/json" \
  -d '{"setupToken":"<SETUP_TOKEN>","ticket":"<ticket from start>","code":"<6 digits>"}'
```

Save the 10 recovery codes. The ticket expires after 10 minutes.

## Lost access

Use a recovery code in place of the 6-digit code at login. If those are gone as well:

```powershell
pnpm admin:reset --print            # show the command only
pnpm admin:reset                    # clears admin, recovery_codes, sessions in the LOCAL D1
pnpm admin:reset --remote           # same on the REAL D1; asks you to type "reset"
```

Then set a new `SETUP_TOKEN` (`wrangler secret put SETUP_TOKEN`) and repeat step 7. The reset writes
one `audit_log` row with actor `cli`; the audit history is kept.

## Auth design notes

- Password: PBKDF2-SHA256, 210 000 iterations (`PBKDF2_ITERATIONS` in `src/crypto/password.ts`),
  per-user salt. The iteration count is stored in each hash and old hashes are upgraded at login,
  so the constant can be raised later.
- TOTP: RFC 6238, SHA-1, 6 digits, 30 s step, accepts the previous and next step. Implemented in
  `src/crypto/totp.ts` on Web Crypto HMAC (no dependency) and tested with the RFC 6238 / 4226 vectors.
- Replay: the last accepted time step is stored in `admin.totp_last_step` (migration 0003, not in
  the PRD). A code, or any older code inside the window, is refused after it was used once.
- TOTP secret: AES-256-GCM, key from `SESSION_SECRET` via HKDF-SHA256, random 96-bit IV per record.
- Recovery codes: 80 random bits, SHA-256 stored, single use.
- Sessions: 256-bit random id in a `__Host-session` cookie (`HttpOnly; Secure; SameSite=Strict`, 7 days);
  only its SHA-256 is stored.
- Rate limits: 5 failures per username / 15 min and 20 per IP / hour, enforced from `auth_attempts`.
  Unknown usernames are tracked under an HMAC so they lock out exactly like real ones and nothing a
  visitor typed is stored. Locked requests answer 429 with the same body as a normal failure.
