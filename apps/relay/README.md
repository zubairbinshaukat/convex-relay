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
