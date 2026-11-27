# admin (Cloudflare Worker: API and dashboard)

Admin Worker of Convex Relay: built-in login (password + authenticator code), sessions in D1, the `/api`
resource endpoints (zones, health, probe, audit, deployments, routes, aliases, groups, export and import) and the
dashboard (`apps/admin/web`, built to `web/dist` and served as Workers Static Assets: only `/api/*` runs Worker code,
every other path is a static file or falls back to `index.html`, which includes `/setup`). External domains
("Mode B", Cloudflare for SaaS) are served by `/api/external-domains` (see [External domains](#external-domains-mode-b));
an older admin answers 404 `not_found` there and the dashboard shows "not available in this version yet".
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
| `ADMIN_HOST` | var | hostname the admin is served on, e.g. `proxy.example.com` |
| `CF_API_TOKEN` | secret | Cloudflare API token (PRD section 9, step 3) |
| `SETUP_TOKEN` | secret | random, 32+ chars; required once for `/setup` |
| `SESSION_SECRET` | secret | random, 32+ chars; derives the key that encrypts TOTP secrets |

Secrets live only in Cloudflare (`wrangler secret put`) or in the git-ignored `.dev.vars`.
Copy `.dev.vars.example` to `.dev.vars` for local work. Without a real `CF_API_TOKEN` and `CF_ACCOUNT_ID` the
Cloudflare-backed endpoints answer 503 `server_misconfigured` (the dashboard says "Cloudflare is not connected yet");
login, `/api/health`, the audit log, `GET /api/deployments` and export keep working.

Changing `SESSION_SECRET` makes stored TOTP secrets undecryptable. Recovery codes keep working
(they do not depend on it), or run `pnpm admin:reset` and redo setup.

## Local development

```powershell
pnpm install
pnpm db:migrate         # applies /migrations to the LOCAL D1 only
pnpm build:web          # the Worker config points at web/dist, so build the dashboard once first
pnpm dev:admin          # wrangler dev on http://localhost:8787 (local simulated D1 and KV; never --remote)
pnpm test               # whole workspace; Cloudflare and Convex are always mocked
pnpm typecheck
```

`pnpm deploy:admin` builds the dashboard first and then runs `wrangler deploy`.

### Dashboard contract

The dashboard and this API describe the wire format once: the response interfaces in `packages/shared/src/api.ts`
and `auth.ts` and their Zod schemas in `packages/shared/src/responses.ts` (a compile-time check keeps each schema equal
to its interface). The dashboard parses every live response with these schemas, its demo server builds its answers with
them, and `test/contract.test.ts` runs the dashboard's own client code (`web/src/api/*`) against the real app
(`createApp`, the Cloudflare fake, D1/KV, a real session): every endpoint the dashboard uses, every answer parsed and
compared with the raw JSON (a field the schema does not know fails the test), and every error code the UI gives a meaning
(`web/src/api/codes.ts`) provoked or found in this Worker's source. Adding a field means adding it to the interface and the
schema; renaming one fails a test instead of breaking a screen.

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
"log in again"). A Cloudflare 404 that reaches the client is `cloudflare_not_found`: `not_found` means only "this path does
not exist on the admin" (the dashboard shows that as "not available in this version yet"). The API token never appears in any response or log.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/api/zones` | | `{ zones: [{ id, name, status, domainId, configured, enabled, proxyBase, defaultProxyBase, routeCount, ech, echError, missing, updatedAt }] }` |
| PATCH | `/api/zones/:zoneId` | `{ enabled?, proxyBase?, expectedUpdatedAt? }` (at least one of the first two) | `{ zone: { id, name, enabled, proxyBase, updatedAt } }` |
| POST | `/api/zones/:zoneId/ech-off` | `{}` | `{ zoneId, ech, verified }` |
| GET | `/api/health` | | `{ ok, checks: { db, kv, accountId, token, permissions } }` |
| POST | `/api/probe` | `{ target }` | `{ deployment, cloud: { url, ok, status, error }, site: { ... } }` |
| GET | `/api/audit` | `limit` (1-200, default 50), `cursor`, `action`, `from`, `to` | `{ entries: [{ id, at, actor, action, subject, result, detail }], nextCursor }` |

- **Zones.** The list merges Cloudflare's zones with D1 `domains` rows. `domainId` is the id of that row: the value
  to send as `domainId` to `POST /api/deployments` and `.../hostnames` (`null` while the zone has no row). A zone with no
  row shows `configured: false`, `enabled: false` and the default base `proxy.<zone>`. A row whose zone Cloudflare
  no longer returns is listed with `missing: true` (E16) and is never deleted. ECH is read live per
  zone; a failed read gives `ech: null` plus `echError` for that zone only. At most 40 zones get an ECH
  read per request (enabled zones first; the rest report `echError.code = "ech_not_read"`) to stay inside
  the free plan's 50 subrequests.
- **PATCH.** Upserts the row (`mode = cloudflare`; a row created by PATCH starts disabled unless
  `enabled: true` is sent). `proxyBase` is a full hostname that is the zone or inside it
  (`proxy.example.com`); `""` means the bare zone and is stored as the zone name. Pass the `updatedAt`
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
  the overall `ok`. `Zone > SSL and Certificates > Edit` is optional until an external domain exists, then it is
  required and probed with a one-item list of custom hostnames on the first host zone (`unverified`, because Edit
  cannot be proven without changing something; `missing` on a 403; "not turned on" when Cloudflare answers 403 / 1404).
- **Probe.** `target` is a deployment name (`gallant-civet-568`), `https://<name>.convex.cloud` or
  `https://<name>.convex.site`; anything else is 400 `invalid_target` (E5). Only the validated name is
  used, to build `https://<name>.convex.cloud/version` and `.convex.site/version`. The server never
  fetches a user-supplied URL, never follows redirects (a 3xx is reported as `error: "redirect"`), and
  times out after 5 s (`error: "timeout"`). A deployment that is down is a 200 with `ok: false`.
- **Audit.** Newest first, keyset-paginated: pass `nextCursor` back as `cursor`. `action` is an exact
  match. `from` is inclusive; `to` includes its whole day when it is a date (`YYYY-MM-DD`). Times need a
  zone (`2026-11-27T10:00:00Z`; encode `+` as `%2B`). Bad values are 400 `invalid_request`.

### Deployments and routes (Mode A)

All need a session; `POST`/`PATCH`/`DELETE` also need the `Origin` + JSON rules below. Errors use the
standard body, which may carry an optional `details` object (for example `existingRouteId`).

| Method | Path | Body / query | Response |
|---|---|---|---|
| POST | `/api/deployments` | `{ domainId, name, target, includeSite?: true, projectLabel?, saveAnyway?: false }` | 201 `{ group, routes: [Route], warnings: [{ code, message }], note }` |
| GET | `/api/routes` | `domainId`, `status`, `q` (hostname contains, case-insensitive) | `{ routes: [Route] }` (newest first, at most 500) |
| GET | `/api/routes/:id` | | `{ route, domain: { id, name, mode, proxyBase, enabled }, siblings: [Route], url, env: { vite, next, generic }, dnsRecords }` (`dnsRecords` is the records card for external routes, `null` otherwise) |
| PATCH | `/api/routes/:id` | `{ target?, projectLabel?, enabled?, expectedUpdatedAt }` (`expectedUpdatedAt` required, plus at least one other field) | `{ route, note }` |
| DELETE | `/api/routes/:id` | | `{ deleted: true, id, hostname, reminder }` (`reminder` = records to remove at the DNS provider, E15; `[]` for Mode A) |
| POST | `/api/routes/:id/check` | `{}`; `?refresh=1` (external routes: also restart Cloudflare's validation of a pending hostname) | `{ route, status, statusDetail, checkedAt, echOn, checks: [{ id, label, state, detail, checkedAt }], reminderDue, external }` (`reminderDue`: E9, an external route has waited for its DNS records for 24 h; `external`: the custom hostname's statuses, `null` for Mode A) |

`Route` = `{ id, hostname, kind, target, enabled, status, statusDetail, lastCheckedAt, projectLabel,
deploymentGroup, domainId, domainName, cfResourceType, cfResourceId, createdAt, updatedAt }`. `updatedAt`
is the token for `expectedUpdatedAt`. The list never reads ECH (cached status only).

**Create (`POST /api/deployments`).** `target` is a deployment name, a `.convex.cloud` URL or a `.convex.site`
URL (E5); both origins are derived from the name. The domain must exist, be a Cloudflare zone, be enabled and
still be in the Cloudflare account. Hostnames are `<name>.<proxyBase>` (to `.convex.cloud`) and, unless
`includeSite: false`, `<name>-site.<proxyBase>` (to `.convex.site`). Checks run in this order, and nothing is
created until all pass:

| Check | Failure |
|---|---|
| name is a DNS label, `<name>-site` too (E1); full hostname <= 253 (E4); target allow-list (E5) | 400 `invalid_name` / `hostname_too_long` / `invalid_target` |
| domain exists / is a zone / is enabled / has a zone id | 404 `domain_not_found`; 409 `domain_unsupported_mode`, `domain_disabled`, `domain_misconfigured` |
| neither hostname is in `routes` (E2) | 409 `hostname_taken`, `details.existingRouteId` |
| zone still exists in Cloudflare (E16) | 409 `domain_missing` |
| neither hostname has a DNS record (E3), read-only `GET dns_records?name=` | 409 `dns_record_exists` (also the answer when the Custom Domain API reports a conflict itself) |
| the deployment answers `GET /version` (E6; only the origins that will be routed) | 422 `target_unreachable`, `details.probes`; send `saveAnyway: true` to continue (adds a warning) |

Then, per route (cloud first): insert the D1 row as `provisioning` (the UNIQUE index on `hostname` is the race
guard), attach the Workers Custom Domain and store its id, write the KV key, set the row to `pending_cert`.
Mode A certificates are issued after the attach, so a route is promoted to `active` by the check endpoint.
KV holds exactly `{"target":"https://x.convex.cloud","v":1}` under the hostname (a test feeds it through the
relay's own parser). The response `note` is the E11 text.

**Rollback (E7).** If any step after the insert fails, this request undoes itself: for the failing route and for
every route it already created, newest first, it deletes the KV key, detaches the Custom Domain and deletes the
D1 row. The three undo steps are independent; if one fails the row is kept with `status = error` and a
`status_detail` naming what is left, and the error response says so (`details.rolledBack: false`,
`details.leftovers`). Finish with `DELETE /api/routes/:id`. What is left behind, by failure:

| Failure | Left behind |
|---|---|
| name/target/domain/duplicate/DNS/probe checks | nothing (nothing was created) |
| insert fails or loses the UNIQUE race | nothing for that route; routes already created by this request are rolled back |
| attach fails (first or second route) | nothing; an already created first route is removed completely |
| storing the Custom Domain id, KV put, or the final status update fails | nothing: KV key deleted, Custom Domain detached, row deleted (this is the M2 acceptance case) |
| ... and a rollback step also fails | the row stays as `error`: detach failed -> row keeps `cf_resource_id`; KV delete failed -> the key may still exist and the detail names it; row delete failed -> the detail says "database row" |
| the Worker is killed mid-create | a `provisioning` row (maybe with a Custom Domain or KV key); `DELETE /api/routes/:id` cleans it up (a Custom Domain without a stored id is found by hostname, and only if it is attached to the relay Worker) |
| Cloudflare times out after actually attaching | a Custom Domain with no row: a retry then answers `dns_record_exists`; remove it in the dashboard |

**Edit (`PATCH`).** Stale `expectedUpdatedAt` -> 409 `conflict` (E14); the write is conditional on `updated_at`, so a
concurrent edit loses even between the read and the write. `target` is re-validated and keeps its kind: a bare
name gets the route's kind, a URL of the other kind is 400 `target_kind_mismatch`. It changes this route only;
edit the sibling route separately. `enabled: false` deletes the KV key, sets `disabled` and keeps the hostname and
Custom Domain (E18); the status it had is remembered in `status_detail` (`... (was active).`), so enabling goes
back to `active` or, otherwise, to `pending_cert`. D1 is written first, then KV; if KV fails the D1 change is
reverted exactly (including `updatedAt`) and the answer is 502 `kv_write_failed`; if even the revert fails the
route is marked `error`. A route that is still `provisioning` is 409 `route_busy`.

**Delete (`DELETE`).** KV key first (stops serving), then the Custom Domain, then the row; siblings are not
touched. It stops at the first failure, keeps the row as `error` with a `status_detail` naming the step, and
answers with the mapped error. Calling `DELETE` again resumes; "already gone" (Cloudflare 404, missing KV key)
counts as success. Unknown id -> 404 `route_not_found`.

**Check (`POST .../check`).** Read-only against Cloudflare. Items: `registered` (D1 row), `custom_domain`
(`GET` of the stored id; must carry the route's hostname and be attached to `RELAY_WORKER_NAME`), `relay`
(`GET https://<hostname>/_relay/health`, 5 s, no redirects, expects `{ ok: true, routed: true }`; the hostname
comes from a D1 row of this admin and must lie inside its zone), `ech` (`on` is a `warn`, never a failure, E10/E24;
`echOn` is `null` if it could not be read). Status: `active` when the relay answers and the Custom Domain is
there; `pending_cert` when the Custom Domain exists but the connection or TLS fails or times out; `error` with
`statusDetail` otherwise. `disabled` and `provisioning` rows are never given a new status (the guard is in the
SQL), and the relay is not called for a disabled route. Only `last_checked_at`, `status` and `status_detail` are
written; `updated_at` is untouched so polling never invalidates an owner's edit. A Cloudflare error other than
"not found" (permission, 429 after the client's retries) aborts the check with the mapped error and writes nothing.
Status changes are audited as `route.check`.

**Audit.** `deployment.create` (ok, rejected by a pre-check, or failed and rolled back), `route.update` (ok, or KV
failure), `route.delete` (ok and error) and `route.check` (status changes only). Invalid or stale `PATCH` requests
are not audited, like `zone.update` conflicts.

**Free-plan limits.** Per request, with D1, KV and `fetch` all counted against the 50 subrequests: creating a
pair uses 19 (about 26 when it rolls back), check about 7, delete about 7, patch about 6. CPU stays small
because everything is waiting on I/O (the 10 ms limit matters for the PBKDF2 login, not here). Creating a pair
writes 2 KV keys and deleting one deletes 1; the free plan allows 1 000 KV writes and 1 000 deletes per day.

### Deployments, aliases and the primary hostname (Mode A, M2 step 2c)

A **deployment** is a `deployment_group`: one or more **hostnames** (aliases), each a pair of a cloud route and,
optionally, a site route (PRD 4.5.1). The site route of `quiz.proxy.example.com` is recognised by the naming
scheme (`quiz-site.proxy.example.com`). Aliases can live on any enabled Cloudflare-mode domain. One deployment
has at most **5 hostnames** (`too_many_hostnames`): it keeps every group-wide request below the free plan's 50
subrequests (measured numbers below). All endpoints need a session; writes need the `Origin` + JSON rules.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/api/deployments` | `ech=0` skips the ECH reads | `{ deployments: [Deployment] }` (newest first) |
| GET | `/api/deployments/:groupId` | `ech=0` | `{ deployment: Deployment }` |
| POST | `/api/deployments/:groupId/hostnames` | `{ domainId, name, includeSite? }` | 201 `{ group, hostname: Hostname, routes: [Route], warnings, note }` |
| DELETE | `/api/deployments/:groupId/hostnames/:name` | `newPrimary` in the JSON body or the query string (query wins) | `{ removed, group, hostname, routes: [{ id, hostname, kind }], primary }` |
| PATCH | `/api/deployments/:groupId/primary` | `{ hostname, expectedUpdatedAt }` | `{ group, primary, changed, updatedAt }` |
| PATCH | `/api/deployments/:groupId` | `{ target?, projectLabel?, expectedUpdatedAt, saveAnyway? }`, `?dryRun=1` | `{ group, dryRun, affected: [{ id, hostname, kind, enabled, from, to }], projectLabel, updatedAt, warnings, note }` |
| DELETE | `/api/deployments/:groupId` | | `{ deleted: true, group, routes: [{ id, hostname, kind, outcome, stage, error }] }`; 502 `deployment_delete_incomplete` if any route failed |
| GET | `/api/export` | | the export document (below) |
| POST | `/api/import` | the export document; `?dryRun=1`, `?cursor=N` | plan (dry run) or per-item results (apply) |

`Deployment` = `{ group, projectLabel, deployment, targets: { cloud, site }, targetsConsistent, primary, status,
hostnames: [Hostname], unpaired: [Route], createdAt, updatedAt, lastSeen, warnings }`. `Hostname` = `{ hostname,
primary, domainId, domainName, status, echOn, cloud: Route, site: Route | null, env: { vite, next, generic } }`:
`hostname` is the **cloud** route's full hostname and is the alias key used in URLs; `status` is the worst of the
pair (`error`, `provisioning`, `pending_dns`, `pending_cert`, `disabled`, `active`); `env` comes from `buildEnvLines`.
Hostnames are listed primary first, then oldest first. `unpaired` holds routes that belong to no pair (for example
a site route whose cloud route was deleted with `DELETE /api/routes/:id`). `updatedAt` is the deployment's
version token for `expectedUpdatedAt` (E14): the newest `updated_at` of its routes. The types and Zod schemas are
in `packages/shared/src/api.ts`.

**ECH.** `echOn` and the `ech_on` warnings come from at most one live read per distinct zone per request (capped
at 10 zones; the rest and failed reads are `null`), never per hostname. There is no stored ECH state to reuse
(`POST /api/routes/:id/check` reports it but does not persist it); `ech=0` skips the reads.

**The primary hostname.** Stored as `routes.is_primary` (migration `0004_primary_hostname.sql`), see "Migration"
below. `POST /api/deployments` makes the new cloud route the primary; aliases are added as non-primary.
`PATCH .../primary` moves the flag in one D1 batch that is guarded by the deployment's version, so two requests
with the same `expectedUpdatedAt` cannot both win (409 `conflict`, E14). Asking for the current primary is a
200 with `changed: false` and no write. Deleting a primary route with `DELETE /api/routes/:id` (the older, per-route endpoint) is still allowed; a database trigger then promotes the deployment's oldest remaining cloud route, so there is always one primary while a cloud route exists.

**Add a hostname.** Same pipeline and rollback as `POST /api/deployments` (it is the same code, `provision.ts`):
E1/E4 `invalid_name` / `hostname_too_long`, domain checks, E2 `hostname_taken`, E16 `domain_missing`, E3
`dns_record_exists`, then insert, attach, KV put, status per route, with the full rollback (E7). It reuses the
deployment's current targets (taken from its primary cloud route) and is not probed again; `includeSite` defaults
to whether the primary hostname has a site route. E24: an alias on a zone whose ECH is on is allowed and the
response carries `{ code: "ech_on", message }` (the message names `POST /api/zones/:zoneId/ech-off`). E11: the
response `note` is the propagation text. A failure leaves nothing behind (same table as create below); the
original deployment is never touched.

**Remove a hostname** (`:name` = full cloud hostname). E21: the last hostname answers 409 `last_hostname`, hint:
delete the deployment. E22: removing the primary needs `newPrimary` (a remaining cloud hostname), else 409
`primary_required` with `details.candidates`; a wrong one is 400 `invalid_primary` (also with `candidates`);
`newPrimary` for a non-primary alias is ignored. Order: both routes are detached first (KV key, Custom Domain;
idempotent). Only when both are gone, ONE D1 batch moves the primary flag and deletes both rows, so the primary can
never point at a removed hostname. If a detach fails, nothing is deleted from D1: the failed route is marked
`error` with the stage, the other route of the pair `error` ("detached, waiting"), the primary is unchanged, and the
answer is the mapped error with `details.routes` and `details.stage`. Send the same DELETE again (with
`newPrimary` again) to resume. If the final batch fails, both rows are kept as `error` the same way.

**Change the target of the whole deployment (E23).** `PATCH /api/deployments/:groupId` with `target` (a name or
either URL; the new name is validated once and both `.convex.cloud` / `.convex.site` origins are derived from it)
applies to every route of the deployment, including disabled ones (they get no KV key). `projectLabel` (`null` or
`""` clears it) is written to every route as well. `?dryRun=1` returns the `affected` list with `from`/`to` URLs and
writes nothing; a failing probe is only a warning there. Real runs probe the changed origins (E6, once per origin) and
answer 422 `target_unreachable` unless `saveAnyway: true`. Sequence and rollback: one D1 batch updates all rows (each
conditional on its own `updated_at`, so a concurrent edit loses and the applied rows are put back), then a KV put per
enabled route. If a KV put fails, every key already written (and the one that failed) is put back to the old target
and the rows are restored in one batch; the answer is 502 `kv_write_failed` and the deployment is as before. If a
restore step also fails, the affected routes are marked `error` with a detail, as in `PATCH /api/routes/:id`.

**Delete the deployment.** Every route is deleted with the resumable delete of `DELETE /api/routes/:id` (one
implementation, `delete.ts`), one after the other, without stopping at the first failure. All gone: 200 with an
`outcome: "deleted"` entry per route. Otherwise **502 `deployment_delete_incomplete`** (chosen over a 207 so that
clients keep one error shape): `error.details = { group, routes: [{ id, hostname, kind, outcome, stage, error }] }`;
each failed route stays with status `error` and its stage (`kv`, `custom_domain`, `database`). Send the same DELETE
again: routes that are gone are no longer part of the deployment, the rest resume.

**E25, last seen: planned, not implemented.** `Deployment.lastSeen` is always `null`. It will become
`{ [hostname]: ISO time of the last request }` from the relay's analytics, which needs a different token permission
(Account > Account Analytics > Read); the extension point is the `lastSeen` field in `toDeploymentDto`
(`src/deployments/group-model.ts`) and the `LastSeenMap` type.

**Audit.** `deployment.create`, `deployment.hostname_add`, `deployment.hostname_remove`, `deployment.primary`,
`deployment.update` (also for a group-wide failure or rollback) and `deployment.delete`, each with `result` ok or
error and the actor; rejected requests (E1, E2, E3, E21, E22, stale versions, ...) are audited as `error` with
`rejected: <code>`. `transfer.export` and `transfer.import` are single entries with counts. Dry runs are not audited.

#### Export and import (PRD 4.2, E17)

`GET /api/export` returns `{ version: 1, exportedAt, domains: [{ name, mode, proxyBase, enabled }], deployments:
[{ group, projectLabel, primary, hostnames: [{ hostname, domain, kind, target, enabled }] }] }`, with a
`Content-Disposition: attachment` header. No secrets, no Cloudflare ids, no route ids; `group` is kept so an import
can tell "the same deployment" from "another deployment that uses this hostname". Hostnames are listed cloud
route first, then that hostname's site route. Routes still `provisioning` are left out.

`POST /api/import` takes that document. The body may be up to **1 MB** (413 `payload_too_large`), the document is
validated strictly with Zod (unknown version or unknown field: 400 `invalid_request`), and it may hold at most
**200 hostnames** in total. Domains are matched **by name** against the panel's own domains; the import never
creates a domain or touches `domains` (a missing one is a conflict). Items are processed in document order, a
cloud route immediately followed by its site route.

- **`?dryRun=1`** returns `{ dryRun: true, plan: { creates, updates, unchanged, conflicts }, checkedThrough,
  nextCursor, total, warnings }`; every item has `{ index, hostname, kind, domain, group, action, code, message,
  changes, dnsChecked }`. Conflicts (E17) carry a `code` and a message: `hostname_taken` (used by another
  deployment), `dns_record_exists` (read-only check), `domain_missing`, `domain_disabled`, `domain_unsupported_mode`,
  `domain_misconfigured`, `hostname_outside_domain`, `invalid_hostname`, `invalid_target` / `target_kind_mismatch`,
  `kind_mismatch`, `domain_mismatch`, `duplicate_in_document`, `too_many_hostnames`, `route_busy` and
  `paired_route_conflict` (a site route is not created alone when its cloud route is a conflict). Updates list
  `changes` from `target`, `enabled`, `projectLabel`, `primary`. A dry run writes nothing and only reads
  Cloudflare: one zone read per zone and one DNS read per hostname to be created, for at most **30** creates per
  request (`dnsChecked: false` beyond that; `nextCursor` says where to continue with `?dryRun=1&cursor=N`). A failed
  Cloudflare read is a warning (`cloudflare_check_failed`), not a conflict; the create pipeline still refuses a clash.
- **Without `dryRun`** it applies the plan with the normal pipelines: creates through `provisionRoutes` (a pair
  together, so a failure rolls both back, E7), updates through the code of `PATCH /api/routes/:id` (D1 first, KV, exact
  revert on failure), primaries through the same guarded batch as `PATCH .../primary`. Conflicts are **skipped**;
  one failing item never fails the request: the answer is always 200 with `results: [{ index, hostname, kind,
  status, code, message }]` where `status` is `created`, `updated`, `unchanged`, `skipped` (a conflict, with the
  same code and message as the dry run) or `failed` (the pipeline refused it and rolled it back), plus `counts`.
  Hostnames that already exist unchanged are no-ops, so re-sending a document is safe.
- **Batching.** A free-plan request may make 50 subrequests. A pair costs 19 through the add-hostname endpoint; an
  apply call that creates two pairs measured **31** (and 31 when both fail and are rolled back), so one call
  works through at most **two alias pairs (4 created routes)**, or fewer creates together with edits (estimate: 9
  per created route, 5 per edited route, 1 per primary move and per new zone, budget 40;
  `IMPORT_UNIT_BUDGET` in `src/transfer.ts`). Anything beyond is returned in `remaining` and `nextCursor`
  (the `index` of the first unprocessed item, always a pair boundary). Call again with the **same document** and
  `?cursor=<nextCursor>` until `nextCursor` is `null`; the cursor also means a failing item is not retried forever.
  Units that cost nothing (unchanged, conflicts) are processed without using the budget.
- The primary of a deployment: the document's `primary` when it exists after the call, else the oldest cloud route
  if the deployment has none. A `primary` that is not a cloud hostname of its deployment is ignored with a warning
  (`unknown_primary`).
- Audit: one `transfer.import` entry per apply call with the counts (`result: error` if any item failed), one
  `transfer.export` entry per export; the per-route create/edit entries are not written during an import.

#### Migration `0004_primary_hostname.sql`

Design: **a flag on the route row, not a groups table.** `ALTER TABLE routes ADD COLUMN is_primary INTEGER NOT NULL
DEFAULT 0 CHECK (is_primary IN (0, 1) AND (is_primary = 0 OR kind = 'cloud'))`, a partial unique index
`idx_routes_one_primary ON routes (deployment_group) WHERE is_primary = 1`, and a trigger that promotes the oldest
cloud route of a group when its primary row is deleted. Why: the database itself enforces "at most one primary per
group" (the index) and "only a cloud route" (the CHECK); the flag lives on the row, so it cannot point at a removed
hostname; "never zero while a cloud route remains" holds even for `DELETE /api/routes/:id` on a primary, so the
older endpoints keep working unchanged; and no second table has to be kept in sync with `routes`. Existing groups
are backfilled in the same migration: the oldest cloud route of every group becomes its primary (ties: lowest
hostname). A group with only site routes has no primary (and needs none). 0001-0003 are untouched. Apply with the
usual `wrangler d1 migrations apply` (remote: see "Deploy by hand", step 4; nothing here runs it for you). The test
`test/migration.test.ts` takes the test database back to the 0003 shape, inserts routes the way step 2a/2b wrote
them, applies the real 0004 SQL and checks the backfill and the constraints.

#### Free-plan numbers (measured by the tests with D1, KV and fetch all counted)

| Request | Subrequests |
|---|---|
| Add a hostname (cloud + site) | 19 (rolled back after the second route fails: 20) |
| Remove a hostname, with a primary move | 9 |
| Change the target of a full deployment (5 hostnames, 10 routes) | 16 (the last KV put fails and 10 keys are put back: 27) |
| Delete a full deployment (10 routes) | 33 |
| Import apply, two alias pairs | 31 (both fail and roll back: 31) |
| Import dry run | session + 2 reads + 1 per zone + 1 per create checked (at most 30) |
Every other `/api` path needs a valid session cookie (`__Host-session`) and answers 401 otherwise.

Every POST/PUT/PATCH/DELETE must send `Content-Type: application/json` and an `Origin` header equal
to `https://<ADMIN_HOST>` (`http://` also for `localhost`). Browsers do this by themselves; with curl
add `-H "Origin: https://<ADMIN_HOST>"`.

## External domains (Mode B)

Domains whose DNS is at another provider use **Cloudflare for SaaS** on a *host zone* (one of your enabled Cloudflare
domains). Background, sources and the places where PRD 3.2 / 3.3 were amended: [docs/cloudflare-for-saas-notes.md](../../docs/cloudflare-for-saas-notes.md).
The owner-facing setup is in the [README](../../README.md#external-domains-domains-managed-elsewhere).

All endpoints need a session; state-changing ones also the `Origin` + JSON rules. Nothing here changes the host zone:
the one-time setup (Custom Hostnames, DNS record, fallback origin, Workers route, ECH) stays an owner action, and the
admin only **reads** it. `CfClient` has `setFallbackOrigin` / `deleteFallbackOrigin` (tested) but no endpoint uses them.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/api/external-domains` | | `{ domains: [{ id, name, proxyBase, hostZoneId, hostZoneName, routeCount, route: { state: present|missing|manual|unknown, pattern, id, detail }, createdAt, updatedAt }] }`. One `GET /zones/{host}/workers/routes` per distinct host zone for the route state (a failed read gives `unknown`; the list never fails because of it). |
| POST | `/api/external-domains` | `{ name, hostZoneId, proxyBase? }` | 201 `{ domain, warnings }`; creates the Worker route `*.<proxyBase>/*` -> relay via `POST /zones/{host}/workers/routes` and stores its id (`domains.route_id`). A pattern Cloudflare refuses still adds the domain (`warnings: route_pattern_rejected`, `domain.route.state: "missing"`); a missing token permission or a rate limit adds nothing. An identical route to the relay is adopted. A failing database write deletes the route again. `hostZoneId` must be an **enabled Cloudflare-mode** domain of this panel. `proxyBase` defaults to `proxy.<name>` (or `<name>` when it already starts with `proxy.`) and must be the domain or inside it. 400 `invalid_domain` (not a domain, an IP, one label: addresses are always **subdomains**, a CNAME cannot live at the apex), `invalid_proxy_base`, `domain_in_host_zone` (inside the host zone: use Mode A); 409 `domain_name_taken`, `host_zone_disabled`; 404 `host_zone_not_found`. |
| POST | `/api/external-domains/:id/route` | `{}` | **Recreate route** (PRD 3.3.1): `{ domain, changed, warnings }`. Creates `*.<proxyBase>/*` -> relay on the host zone when it is missing; `changed: false` when it is already there or Cloudflare still refuses (then `warnings` has `route_pattern_rejected`). |
| DELETE | `/api/external-domains/:id` | | `{ deleted: true, id, name, routeDeleted }`. Deletes the managed Worker route first (already gone = fine; a failure keeps the domain, `details.stage = "route"`). 409 `domain_has_routes` while any route uses it. |
| GET | `/api/external-domains/:id/setup` | | the host zone checklist (below) for that domain |
| GET | `/api/external-domains/setup` | `hostZoneId`, `proxyBase` (both required) | the same checklist before the domain exists |

**Host zone checklist** `{ hostZoneId, hostZoneName, proxyBase, ready, checks, steps, relayPattern, fallbackOrigin, checkedAt }`.
`checks[]` = `{ id, label, state: pass|fail|warn|unknown, detail, fix, readme, required }` for `token_permission`,
`custom_hostnames_enabled`, `fallback_origin`, `fallback_record`, `relay_route`, `host_zone_ech` (the last one is a
warning, `required: false`). `steps[]` = the exact manual steps with the values to type. Five read-only Cloudflare calls
(custom hostnames list, fallback origin, Workers routes, ECH, one DNS lookup); a failing read makes that check `unknown`.
The relay route check accepts any route that makes the relay the most specific match for `relay-check.<proxyBase>`
(or, once the domain has routes, for every stored hostname): `*/*`, `*.<base>/*`, per-hostname patterns.

**Routes on an external domain** use the same pipeline as Mode A (`POST /api/deployments` with the external `domainId`,
aliases, primary, group target, export/import):

- Preflight: the usual E1-E6, the host zone still exists (E16), and the fallback origin exists (else 409 `host_zone_not_ready`; a
  pending one is a warning). There is no DNS-record check (the name is not in a zone of this account).
- Create: `POST /zones/{host}/custom_hostnames` with `ssl: { method: "http", type: "dv" }` (the owner adds one CNAME), then the KV key,
  status `pending_dns`. The id is stored as `cf_resource_type = 'custom_hostname'`. 409 `custom_hostname_exists` when the hostname
  already exists (never taken over), 409 `custom_hostnames_not_enabled`, 400 `hostname_rejected`, 403 `missing_permission` (names
  `Zone > SSL and Certificates > Edit`), 429 `rate_limited`.
- Rollback (E7) deletes the custom hostname and the KV key; if the create answered nothing (5xx / timeout) the hostname is looked up
  by name and deleted, but never after a definite refusal. If an undo step fails the row stays as `error` with what is left.
- Delete removes KV key, custom hostname (certificates go with it) and row, resumable like Mode A, and returns the E15 `reminder`.
- Check (`POST /api/routes/:id/check`): `GET` the custom hostname, read the **host zone's** ECH, and fetch the relay's health through the
  hostname only once hostname **and** certificate are active. Status mapping (all 16 hostname and 21 certificate statuses are mapped,
  unknown ones read as "waiting"): hostname `pending`-like -> `pending_dns`; `moved` -> `pending_dns` and validation is restarted
  (`PATCH`); `blocked`, `test_failed`, `deleted` -> `error`; hostname active + certificate waiting -> `pending_cert`; `*_timed_out`,
  `expired` -> `error`; both active + relay answers -> `active`. `?refresh=1` restarts validation of a pending hostname. A route with
  `status = pending_dns` for 24 h reports `reminderDue` (E9); the admin itself never times out.
- `GET /api/routes/:id` carries the records card: `{ hostname, domain, hostZoneName, fallbackOrigin, certificateMethod, hostnameStatus,
  sslStatus, errors, records: [{ id, purpose: traffic|cert|ownership, type: CNAME|TXT, name, value, status: pending|verified|error,
  required, detail }] }`. The CNAME is the only required record with the HTTP method; certificate TXT records and the optional DCV
  delegation CNAME appear only for a TXT-method hostname, the ownership TXT is optional. A Cloudflare failure does not fail the route
  detail: the card then carries the error.

**Subrequests** (free plan: 50 per request; D1, KV and `fetch` counted alike, measured by tests): create a pair 18 (10 D1, 2 KV, 4 Cloudflare,
2 probes), 19 when the second hostname fails and both are rolled back; add an alias pair 18; check 6 / 7 / 8 (a pending route / with a
validation restart / with the relay fetch); route detail 5; delete a pair 9; delete a full deployment of 5 hostnames (10 custom
hostnames) 33 (13 D1, 10 KV, 10 Cloudflare); host zone checklist 8 (5 Cloudflare reads).

Migration `0005_external_domain_route.sql`: `domains.route_id TEXT` (the managed Worker route; NULL = none). Everything else
that changes (hostname status, records, route state) is read live from Cloudflare. Apply it with `pnpm db:migrate` locally and
`wrangler d1 migrations apply relay_db --remote` for the real database. Only the per-domain route is managed by the admin; the rest of the
host zone setup stays read-only.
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
7. First account: open `https://<ADMIN_HOST>/setup` (the dashboard's wizard does the same as the calls below), or by hand:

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

- Password: PBKDF2-SHA256, 100 000 iterations (`PBKDF2_ITERATIONS` in `src/crypto/password.ts`; this is the
  maximum the Workers runtime accepts, a higher count throws `NotSupportedError` in production),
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
