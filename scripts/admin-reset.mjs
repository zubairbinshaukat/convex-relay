#!/usr/bin/env node
// pnpm admin:reset
//
// Lost access to the admin panel? This clears the admin account, its recovery codes and all
// sessions from D1 so that /setup works again (PRD 6.1, "Lost access recovery").
//
//   pnpm admin:reset                 clear the LOCAL D1 used by `pnpm dev:admin`
//   pnpm admin:reset --print         only print the command, change nothing
//   pnpm admin:reset --remote        clear the REAL Cloudflare D1 (asks you to confirm)
//   pnpm admin:reset --remote --yes  same, without the confirmation prompt
//
// Default is LOCAL. The remote database is only touched when you pass --remote yourself.
// Before a remote reset, set a NEW SETUP_TOKEN:  wrangler secret put SETUP_TOKEN
// Audit history and rate-limit rows are kept; one audit_log row (actor "cli") records the reset.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATABASE = "relay_db";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN_DIR = path.join(ROOT, "apps", "admin");
// Run wrangler with node directly: no shell, so the SQL needs no platform-specific quoting.
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

// Children first, then the parent (also covered by ON DELETE CASCADE).
export const RESET_SQL = [
  "DELETE FROM sessions;",
  "DELETE FROM recovery_codes;",
  "DELETE FROM admin;",
  "INSERT INTO audit_log (at, actor, action, subject, result, detail) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'cli', 'admin.reset', NULL, 'ok', 'cleared admin, recovery_codes, sessions');",
].join(" ");

export function parseArgs(argv) {
  const flags = new Set(argv);
  const known = new Set(["--remote", "--print", "--yes", "--help", "-h"]);
  const unknown = argv.filter((a) => !known.has(a));
  return {
    remote: flags.has("--remote"),
    print: flags.has("--print"),
    yes: flags.has("--yes"),
    help: flags.has("--help") || flags.has("-h"),
    unknown,
  };
}

export function buildCommand({ remote }) {
  return {
    command: process.execPath,
    args: [WRANGLER, "d1", "execute", DATABASE, remote ? "--remote" : "--local", "--command", RESET_SQL],
    cwd: ADMIN_DIR,
  };
}

function usage() {
  console.log(`Usage: pnpm admin:reset [--remote] [--print] [--yes]

Clears the admin account, recovery codes and sessions from D1 so /setup works again.
Default target is the LOCAL D1. Pass --remote to reset the real Cloudflare database.`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || options.unknown.length > 0) {
    if (options.unknown.length > 0) console.error(`Unknown option(s): ${options.unknown.join(" ")}\n`);
    usage();
    process.exit(options.help ? 0 : 1);
  }

  if (!existsSync(WRANGLER)) {
    console.error("wrangler is not installed. Run `pnpm install` first.");
    process.exit(1);
  }
  const { command, args, cwd } = buildCommand(options);
  const target = options.remote ? "REMOTE (real Cloudflare D1)" : "LOCAL (simulated D1)";
  console.log(`Target: ${target}`);
  console.log(`Run in ${cwd}:\n  wrangler ${args.slice(1).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}\n`);

  if (options.print) {
    console.log("--print given: nothing was executed.");
    return;
  }

  if (options.remote && !options.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(
      `This DELETES the admin account and all sessions in the REMOTE database "${DATABASE}".\nType "reset" to continue: `,
    );
    rl.close();
    if (answer.trim() !== "reset") {
      console.log("Aborted. Nothing was changed.");
      process.exit(1);
    }
  }

  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
  console.log(
    options.remote
      ? "\nDone. Now set a new SETUP_TOKEN (wrangler secret put SETUP_TOKEN) and open /setup."
      : "\nDone (local database only).",
  );
}

// Only run when executed directly, so the helpers above can be imported by tests.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
