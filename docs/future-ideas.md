# Ideas for later versions

Not planned for a milestone yet. Moved into the roadmap in the README when someone picks one up.

## Free backup fallbacks

The panel already has Export / Import (`GET /api/export`, `POST /api/import`, JSON `version: 1`), but both need a
working admin login. These two options work without the UI and stay on the free tier.

1. **Command-line backup tool (no UI needed).** A script (for example `pnpm backup`) that writes all routes and
   domains to a local JSON file, so a backup is possible even if the dashboard is down or the login is lost.
2. **Scheduled backup to R2.** A scheduled job (Cron Trigger) saves all routes and domains as JSON into an R2
   bucket every time something changes, and keeps the last 30 copies.

### Notes for whoever builds this
- Reuse the existing export format and its Zod schema (`packages/shared`), so a backup can be restored with the
  normal import (dry run first).
- Keep secrets out of the files: the export has none today, and a backup must not add any.
- "Every time something changes" can be a write hook after each mutation, or a cron that compares a hash with the
  last copy. The second needs no change to the request path, which matters on the free plan's 50-subrequest limit.
- A Cron Trigger is also what milestone M6 (scheduled health checks and alerts) needs, so the two can share one.
- Check current R2 free-tier numbers and whether an R2 bucket needs payment details before promising "free".
