# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Report them privately using GitHub's "Report a vulnerability" button on this repository's Security tab (private vulnerability reporting). Include what you found, how to reproduce it, and which version or commit.

You can expect an acknowledgement within a few days. Please give us reasonable time to fix a problem before you publish details.

## Scope

In scope: the relay Worker (`apps/relay`, `packages/relay-core`), the admin Worker and its login, sessions and API (`apps/admin`), and the dashboard (`apps/admin/web`).

Of particular interest:

- anything that lets the relay forward to a target outside `https://<name>.convex.cloud` / `https://<name>.convex.site` (open-proxy abuse)
- authentication or session bypass, or anything that reads or changes data without a valid session
- leaking the Cloudflare API token, the setup token, the session secret, TOTP secrets or recovery codes
- cross-site request forgery or script injection in the dashboard

Out of scope: problems that need a malicious owner or access to your Cloudflare account, and vulnerabilities in Cloudflare, Convex or your own applications.

## Hardening you control

- Use a **scoped** API token limited to the zones you use, with only the permissions listed in the README.
- Keep `SETUP_TOKEN` and `SESSION_SECRET` long and random, and rotate `SETUP_TOKEN` after setup.
- Store your 10 recovery codes offline.
- Use "Log out all devices" (Settings) if you lose a device.
