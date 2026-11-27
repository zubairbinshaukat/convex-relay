# Cloudflare for SaaS: research notes for Mode B (external domains)

Read on **2026-11-27** from developers.cloudflare.com (the site serves a Markdown copy of every page at `<url>index.md`, which is what was read; nothing refused automated access). Paraphrased and trimmed. The page's own "last modified" date is in brackets. Nothing in here was tested against a real account: see "Not verifiable without an account" at the end.

## Pages read

| Topic | URL | Modified |
|---|---|---|
| Overview, plans | https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/ · `/plans/` | 2026-04-29 · 2026-08-14 |
| Enable | https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/ | 2026-04-29 |
| Getting started (fallback origin, per-hostname setup, "ready" definition) | `.../start/getting-started/` | 2026-06-19 |
| Create custom hostnames | `.../domain-support/create-custom-hostnames/` | 2026-04-15 |
| Hostname validation, pre-validation, real-time validation, status, backoff | `.../domain-support/hostname-validation/` (+ `pre-validation/`, `realtime-validation/`, `validation-status/`, `backoff-schedule/`) | 2026-04..06 |
| Certificate validation: overview, TXT, HTTP, delegated DCV, troubleshooting | `.../security/certificate-management/issue-and-validate/validate-certificates/` (+ `txt/`, `http/`, `delegated-dcv/`, `troubleshooting/`) | 2026-05..10 |
| Remove custom hostnames | `.../domain-support/remove-custom-hostnames/` | 2026-04-15 |
| Troubleshooting (1016, Moved, zone-name restriction, rate limit) | `.../reference/troubleshooting/` | 2026-11-04 |
| API error codes | `.../reference/status-codes/custom-hostnames/` | 2026-04-15 |
| Worker as fallback origin | `.../start/advanced-settings/worker-as-origin/` | 2026-11-08 |
| Hostname routing (Workers for Platforms page, but it has the route/proxy-mode table) | https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/hostname-routing/ | 2026-09-24 |
| Workers routes | https://developers.cloudflare.com/workers/configuration/routing/routes/ | 2026-10-18 |
| Workers Custom Domains | https://developers.cloudflare.com/workers/configuration/routing/custom-domains/ | n/a |
| Workers limits | https://developers.cloudflare.com/workers/platform/limits/ | n/a |
| ECH | https://developers.cloudflare.com/ssl/edge-certificates/ech/ | 2026-04-17 |
| Certificate statuses | https://developers.cloudflare.com/ssl/reference/certificate-statuses/ | n/a |
| API rate limits | https://developers.cloudflare.com/fundamentals/api/reference/limits/ | 2026-08-25 |
| Token permissions | https://developers.cloudflare.com/fundamentals/api/reference/permissions/ | n/a |
| API reference: custom hostnames (create, list, get, edit, delete) and fallback origin (get, update, delete) | https://developers.cloudflare.com/api/resources/custom_hostnames/ | n/a |

## What the docs say (facts the design uses)

**Setup order for a SaaS zone** (host zone): (1) a *proxied* DNS record for the fallback origin; (2) designate it as the fallback origin (dashboard SSL/TLS → Custom Hostnames, or `PUT /zones/{zone}/custom_hostnames/fallback_origin {origin}`); (3) wait until its status is `active`. For a Worker as origin the record is originless: `AAAA 100::`. A friendlier CNAME target is optional; this project points customers straight at the fallback origin. Changing the fallback origin later is non-disruptive.

**Enabling**: SSL/TLS → Custom Hostnames → **Enable**. On non-Enterprise plans Cloudflare asks for **payment information** at this point. Zone must be on any plan (Free is enough).

**Plans / price**: Free, Pro and Business all include **100 custom hostnames**, up to 50,000, **$0.10 per additional hostname**. Wildcard hostnames, custom certificates, selectable CA, mTLS and apex proxying are Enterprise only. Verify the numbers on the plans page before relying on them.

**Create** (`POST /zones/{zone}/custom_hostnames`, needs *SSL and Certificates Write*): body `{hostname, ssl:{method, type:"dv", ...}}`. `ssl.method` is one of `http` | `txt` | `email`; `type` must be `dv`. The API reference says `http` is recommended "if the CNAME is already in place (or will be soon)"; with `http`, a `PATCH` is needed once the CNAME exists to complete validation. The POST response may not contain `ssl.validation_records` yet: fetch them with a later GET. Hostnames longer than 64 characters need `ssl.cloudflare_branding: true`. Success is 201 (create), 202 (PATCH), 200 (GET/DELETE). A custom hostname must not equal the host zone's own name (403 "DNS override restrictions").

**Two independent validations** (both must be `active`; "ready" = `status` active AND `ssl.status` active AND DNS points at the SaaS target):
- *Hostname validation* (`status`): real-time (default) = Cloudflare sees the CNAME to the fallback origin; or pre-validation with a TXT `_cf-custom-hostname.<host>` / HTTP token (`ownership_verification`, `ownership_verification_http`). Not supported for hostnames whose DNS is also on Cloudflare (O2O).
- *Certificate validation* (`ssl.status`, `ssl.validation_records`): `http` (automatic once the CNAME exists, nothing else to add), `txt` (one or two `_acme-challenge.<host>` TXT records; `txt_name`/`txt_value`), or Delegated DCV (a one-time CNAME `_acme-challenge.<host>` → `<token>.dcv.cloudflare.com`; the API returns it as `ssl.dcv_delegation_records[{cname, cname_target}]`).
- HTTP DCV: the token is served by Cloudflare's edge after the CNAME exists; renewals reuse HTTP while the hostname points at the SaaS target and no CAA record blocks the CA.

**Hostname `status` values** (API enum, 16): `active`, `pending`, `active_redeploying`, `moved`, `pending_deletion`, `deleted`, `pending_blocked`, `pending_migration`, `pending_provisioned`, `test_pending`, `test_active`, `test_active_apex`, `test_blocked`, `test_failed`, `provisioned`, `blocked`. The docs only describe six: Pending, Active, Active re-deploying, **Blocked** (abuse-flagged; contact Cloudflare), **Moved** (not active after the whole backoff, or no longer points at the fallback origin) and **Deleted** (Moved for more than 7 days). Refreshing (PATCH with `ssl.method` + `ssl.type`) sets Moved/Deleted back to Pending and resets the backoff.

**`ssl.status` values** (API enum, 21): `initializing`, `pending_validation`, `pending_issuance`, `pending_deployment`, `active`, `pending_expiration`, `expired`, `pending_cleanup`, `deleted`, `pending_deletion`, `staging_deployment`, `staging_active`, `deactivating`, `inactive`, `backup_issued`, `holding_deployment`, and five time-outs (`initializing_timed_out`, `validation_timed_out`, `issuance_timed_out`, `deployment_timed_out`, `deletion_timed_out`). New certificates go initializing → pending validation → pending issuance → pending deployment → active. `ssl.validation_errors[{message}]` carries CA errors (for example CAA problems); `verification_errors[]` carries hostname errors (for example "custom hostname does not CNAME to this zone.").

**Backoff**: hostname validation retries for **7 days (75 attempts)**, first ten within ~20 minutes, then growing to every 4 hours; after that the hostname becomes Moved, and Deleted after 7 more days. Sending a no-change PATCH restarts the schedule (documented technique to cut the delay after the customer adds the CNAME).

**Errors worth mapping** (HTTP / API code): 403/1404 *No quota allocated for this zone* (= Custom Hostnames not enabled / not entitled); 403/1405 quota exceeded; 409/1406 duplicate custom hostname; 404/1436 not found; 400/1407-1411 invalid or reserved hostname (**`*.example.com/.net/.org` and the reserved TLDs `test`, `example`, `invalid`, `localhost` are refused by the real API**, and IP addresses); 409/1439 modification not supported; 400/1469 hostname over 64 chars needs branding. Certificate issuance limit: **15 per minute**, then 30 s lockout.

**Fallback origin** (`GET/PUT/DELETE /zones/{zone}/custom_hostnames/fallback_origin`): `{origin, status, errors[], created_at, updated_at}`; status one of `initializing`, `pending_deployment`, `pending_deletion`, `active`, `deployment_timed_out`, `deletion_timed_out`. `errors` e.g. "DNS records are not setup correctly. Origin should be a proxied A/AAAA/CNAME dns record". "Active" only means Cloudflare is ready to send traffic to that record.

**Permissions**: the dashboard names are *SSL and Certificates Read* / *Edit* (zone) (API reference lists *SSL and Certificates Write* for POST/PATCH/DELETE and fallback origin PUT, Read or Write for GETs). Zone resources must include the **host zone**. Workers Routes needs *Zone > Workers Routes*. API rate limit: 1,200 requests / 5 min per user, 200/s per IP; 429 carries `retry-after`.

**How traffic reaches a Worker** (worker-as-origin, hostname-routing, routes pages): custom-hostname traffic enters the *host zone*, and the host zone's Workers routes are evaluated for it.
- `*/*` on the host zone is the documented recommendation; it matches custom hostnames *and* the zone's own hostnames, and works whether or not the customer's record is proxied by Cloudflare.
- Per-hostname routes are also documented ("Route only custom hostname traffic to the Worker", pattern `vanity.customer.com`). The table on the hostname-routing page: a route on the *custom hostname* is invoked when the customer's record is **not** orange-clouded (our case: DNS at Spaceship etc.); a route on the *target hostname* only when it is orange-clouded.
- Route patterns follow normal rules: wildcard only as a host prefix (`*.proxy.example.com/*`), most specific wins; a route with no Worker switches Workers off for what it matches; "route patterns must include your zone" is relaxed for SaaS zones (the documented example uses a foreign hostname), but **wildcards for a foreign base are not shown anywhere**.
- Per-hostname `custom_origin_server` is bypassed once a Worker route matches.
- **DCV paths**: Cloudflare's troubleshooting page says a Worker in front of a SaaS zone must pass `/.well-known/pki-validation/*` and `/.well-known/acme-challenge/*` through *unmodified*, otherwise certificate validation fails (also needed for renewals).
- Workers routes "take precedence" over a Custom Domain on the same hostname (routes page). A broad `*/*` on a zone that also serves the admin as a Custom Domain is therefore a risk; see the amendment below.

**Limits that matter here**: Workers Free = 100,000 requests/day (error 1027), **50 subrequests per invocation**; every request to a custom hostname is a Worker request.

**ECH**: on by default for Free zones; Cloudflare then publishes `ech=` in the HTTPS DNS record of proxied hostnames. Networks that block ECH make clients fail when they use it.

## Where PRD 3.2 / 3.3 is outdated or wrong, and what was done

1. **ECH is not automatically absent for external domains (PRD 3.2: "No ECH record is published for external DNS, so ECH is never used").** The owner's CNAME `quiz.proxy.example.com → saas.<host-zone>` makes resolvers follow the alias when they ask for the HTTPS record, so they receive the HTTPS record (with `ech=`) of `saas.<host-zone>` while ECH is on for the host zone. E10/E24 therefore apply to the **host zone** and its fallback origin. *Resolution:* the setup checklist and every external route check read the host zone's ECH value and offer the existing "Turn off ECH" action for the host zone. (Inferred from DNS semantics, not stated on a Cloudflare page; see below.)
2. **Certificate validation method (PRD 3.2: `ssl.method: "txt"`).** TXT works, but needs the owner to add one or two `_acme-challenge` TXT records per hostname (plus optional ownership TXT) and to re-add them if tokens expire. For a brand-new hostname nobody uses yet, `http` is the documented simplest path and the API reference recommends it when the CNAME is coming: the owner adds **one** CNAME. *Resolution:* create with `{method: "http", type: "dv"}`; the records card shows the CNAME as the only required record, shows TXT/delegation records only when Cloudflare actually returns them for a TXT-method hostname, and lists the ownership TXT as optional. One constant (`CERTIFICATE_METHOD` in `apps/admin/src/external/custom-hostname.ts`) switches to `txt`. PRD 3.2 amended.
3. **E9 "pending_dns never times out".** Cloudflare gives up: after the 7-day backoff the hostname becomes `moved`, and `deleted` 7 days later. *Resolution:* the admin itself never times out and keeps polling; a check restarts validation for a `moved` hostname (documented refresh) and an owner-triggered re-check refreshes a `pending` one. The 24 h reminder (`reminderDue`) stays. PRD E9 amended.
4. **Relay routing (PRD 3.3: "preferred: pattern matching the external hostnames; fallback: `*/*`").** Both exist in the docs, but Cloudflare itself recommends `*/*`. `*/*` also catches the host zone's own hostnames and, per the routes page, can take precedence over Custom Domains such as the admin hostname, so it is the riskier option for an owner who runs the admin on the host zone. *Resolution:* the one-time setup recommends one narrow route per external domain base (`*.<proxy base>/*` → relay), tells the owner to fall back to the per-hostname pattern or `*/*` if Cloudflare rejects it, and the setup check accepts any relay route that covers the base. The relay got `PASSTHROUGH_ZONE` so that, with `*/*`, only the host zone's own hosts pass through and unknown custom hostnames answer 404 `unknown_host` instead of going to a dead `100::` origin (E18). It also passes the three DCV paths through untouched. PRD 3.3 amended.
5. **"Free for the first 100"** is right, but non-Enterprise accounts must enter payment information to enable Custom Hostnames (Enable page). Added to README and the setup checklist.
6. **Fallback origin name.** PRD fixes `saas.<host-zone>`; the docs allow any proxied record. The admin reads the real fallback origin and uses it as the CNAME target; `saas` stays the recommended name.
7. **Zone-name restriction / reserved names**: not in the PRD; added as validation (an external domain inside the host zone is refused; the real API's refusal of `example.*` and reserved TLDs is mapped to a readable message).

## Automatic route per external domain (PRD 3.3.1, added later the same day)

The admin creates `*.<proxy base>/*` -> relay with `POST /zones/{zone}/workers/routes` (body `{pattern, script}`; Workers Routes Edit) when an external domain is added and deletes it with `DELETE .../routes/{id}` when the domain is removed. Cloudflare's routes page says patterns "must include your zone" while the SaaS pages show foreign hostnames as route patterns; a wildcard for a foreign base is shown nowhere, so Cloudflare may refuse it. The admin then adds the domain without a route, shows Cloudflare's message and offers the documented `*/*` fallback, and the Domains screen has Recreate route. Which patterns the API really accepts is the first thing a real account will confirm.

## Not verifiable without an account (so assumed, and flagged in the code and README)

- The exact error Cloudflare returns when Custom Hostnames is not enabled (assumed 403 with API code 1404, the "no quota allocated" row).
- Whether `GET .../custom_hostnames?hostname=<name>` filters by exact hostname (the reference shows `hostname` alongside `hostname.exact`); the code compares the returned hostname itself and never trusts the filter.
- Whether a Workers route with a wildcard host outside the host zone (`*.proxy.example.com/*`) is accepted; whether `*/*` shadows a Custom Domain; whether a Worker `fetch()` to a custom hostname of the same account behaves like Mode A's relay check.
- That the HTTPS-record alias chase really exposes the host zone's `ech=` through the customer's CNAME (DNS standard behaviour, not documented by Cloudflare).
- The per-record `validation_records[].status` strings (the schema says "string"); the mapping is lenient and shows unknown values as pending.
