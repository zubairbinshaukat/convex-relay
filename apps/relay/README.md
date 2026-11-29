# relay (Cloudflare Worker)

Hot path of Convex Relay. Resolves the request hostname to a Convex deployment and
forwards HTTP and WebSocket traffic using `packages/relay-core`. It holds no secrets.

Requires Node 22+ (Wrangler requirement) and pnpm.

## Configuration

`wrangler.toml`:

| Name | Kind | Purpose |
|---|---|---|
| `RELAY_ROUTES` | KV binding | key = hostname, value = `{"target":"https://x.convex.cloud","v":1}` |
| `PASSTHROUGH_UNKNOWN` | var | `"true"` passes unknown hosts to origin instead of returning 404 (only for a catch-all `*/*` route on the host zone, see the root README "External domains") |
| `PASSTHROUGH_ZONE` | var | host zone name(s), comma separated. With `PASSTHROUGH_UNKNOWN=true` only hosts equal to or inside these zones pass through; an unknown or paused custom hostname still answers `404 unknown_host`. Empty = every unknown host passes |
| `CLIENT_IP_SECRETS` | secret (optional) | JSON map `{"<upstream-host>":{"secret":"...","paths":["/quota-token"]}}`: opt-in real client IP headers for those hosts and paths only, see "Real client IP" below. Unset = off |

Targets are limited to `https://<name>.convex.cloud` and `https://<name>.convex.site`.
Anything else in KV is ignored (treated as an unknown host).

Lookup order: in-memory map (30 s for hits, 5 s for misses) then
`KV.get(host, { cacheTtl: 60 })`. A new route is live within about 60 s.

## Seed the M1 test route

The value lives in `seed/test-route.json`:

```json
{"target":"https://gallant-civet-568.convex.cloud","v":1}
```

Local (simulated KV, safe, used by `pnpm dev:relay`):

```powershell
cd apps/relay
pnpm exec wrangler kv key put --binding RELAY_ROUTES "test.proxy.example.com" --path seed/test-route.json --local
```

Real account (do this only after pasting the KV id into `wrangler.toml`):

```powershell
cd apps/relay
pnpm exec wrangler kv key put --binding RELAY_ROUTES "test.proxy.example.com" --path seed/test-route.json --remote
```

## Deploy and verify (M1 acceptance)

1. `pnpm exec wrangler login` (once).
2. `pnpm exec wrangler kv namespace create RELAY_ROUTES` and paste the printed `id` over
   `REPLACE_ME` in `apps/relay/wrangler.toml`.
3. Run the `--remote` seed command above.
4. `pnpm deploy:relay` from the repo root.
5. Cloudflare dashboard: Workers & Pages -> `relay` -> Settings -> Domains & Routes ->
   Add -> Custom domain -> `test.proxy.example.com`.
6. Confirm ECH is off for that hostname: `curl "https://dns.google/resolve?name=test.proxy.example.com&type=HTTPS"` has no `ech=`.
7. `curl -i https://test.proxy.example.com` returns "This Convex deployment is running"
   and an `x-relay: 1` header. `curl https://test.proxy.example.com/_relay/health` returns
   `{"ok":true,"host":"test.proxy.example.com","routed":true}`.
8. Point an app at `https://test.proxy.example.com` and, in Chrome on the affected
   network without VPN, check DevTools -> Network -> WS shows status 101.

## Local development

```powershell
pnpm dev:relay      # wrangler dev on http://localhost:8787
```

To exercise it locally, seed a key named `localhost` (same `--local` command, key `localhost`)
and call `http://localhost:8787/`. Plain `curl` may show gzip bytes locally; use `curl --compressed`.

## Real client IP (opt-in `CLIENT_IP_SECRETS`)

Behind the relay a Convex HTTP action sees the Worker's egress address, not the visitor's (cross-zone Worker subrequests get
`CF-Connecting-IP` overwritten). A deployment that needs the visitor's IP (per-network quotas, rate limits) can opt in; nothing
changes for any other host.

`CLIENT_IP_SECRETS` is a Worker **secret** holding JSON, keyed by the **upstream** Convex host:

```json
{"zany-octopus-197.convex.site":{"secret":"<long random, printable ASCII, no spaces>","paths":["/quota-token","/contact","/csp-report","/ip-debug"]}}
```

For a routed request whose upstream host and exact path are listed, and that is not a WebSocket upgrade, the relay:

- removes any `x-qs-client-ip` / `x-qs-relay-secret` the client sent,
- sets `x-qs-client-ip` to `cf-connecting-ip` (or `cf-connecting-ipv6` when `cf-connecting-ip` is a Class E `240.0.0.0/4` pseudo-IPv4 and the IPv6 header exists) and `x-qs-relay-secret` to the secret,
- fetches with `redirect: "manual"` (the 3xx goes to the client instead of being followed with the secret attached).

If no IP is known, the forged headers are still removed and no secret is sent. Unlisted hosts, unlisted paths, WebSockets,
validation paths, health, unknown hosts and passthrough are forwarded byte-for-byte as before (x-qs-* from clients is **not** stripped there).
Missing, empty or invalid JSON (or an entry with an empty or non-ASCII secret or no paths) turns that entry or the whole feature off.
The JSON is parsed once per isolate and re-parsed only if the secret text changes. The relay never logs headers or the secret.

The Convex side must hold the same value (`RELAY_CLIENT_IP_SECRET`, and `RELAY_CLIENT_IP_SECRET_PREV` while rotating) and only
trusts `x-qs-client-ip` when `x-qs-relay-secret` matches. Rollout order: set the Convex env var first, upload the Worker version (inert without
the secret), deploy it, then `wrangler secret put CLIENT_IP_SECRETS` with the dev host only; verify, then add prod. Rollback: `wrangler secret delete CLIENT_IP_SECRETS`
(or put the previous JSON); the Convex env var can stay, it is inert without the headers. Rotate by setting `RELAY_CLIENT_IP_SECRET_PREV` to the old value
and `RELAY_CLIENT_IP_SECRET` to the new one on Convex, then updating the Worker secret, then removing `_PREV`.

A Worker secret can't be read back, so the admin dashboard keeps every entry (D1 table `client_ip_configs`, migration 0006; secrets
encrypted with a key derived from the admin's `SESSION_SECRET`) and shows the whole value as one line to copy: each app's
"Real visitor IP" panel (Generate, Rotate, host and paths) and Settings → Real visitor IP (all entries, the combined line, and a
one-time "Import current JSON" for a value that is already live). The admin never writes this secret itself: paste the line, then
press "I've updated the relay secret" so the dashboard knows which version the relay has.

## Behaviour notes

- Response header `x-relay: 1` is added to every relayed response, including `101`
  WebSocket upgrades. Upstream headers (including Convex CORS headers) are kept as is.
- Passthrough responses (unknown host, passthrough on) are returned untouched, without `x-relay`.
- `/_relay/health` is answered by the relay and never forwarded.
- **Custom hostnames (external domains).** Requests for a customer-owned name arrive through a Workers route on the host zone; the relay
  resolves them by their `Host` exactly like its own hostnames, so a KV key per custom hostname is all it needs. The paths
  `/.well-known/pki-validation/*`, `/.well-known/acme-challenge/*` and `/.well-known/cf-custom-hostname-challenge/*` are passed to the edge
  untouched for every host (Cloudflare requires this of a Worker in front of a SaaS zone, otherwise certificates cannot be issued or renewed).
- Errors from the relay itself: `404 {"error":"unknown_host"}`, `502 resolve_failed`,
  `502 invalid_target`, `502 upstream_unreachable`.
- The relay never logs request bodies or headers (it does not log at all).
