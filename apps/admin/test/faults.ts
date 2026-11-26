import { env } from "cloudflare:workers";
import { vi } from "vitest";

/** Which matching operations fail: skip the first `skip`, then fail `times` (default: all the rest). */
export interface FaultRule {
  skip?: number;
  times?: number;
}

function shouldFail(rule: FaultRule, state: { seen: number; failed: number }): boolean {
  state.seen += 1;
  if (state.seen <= (rule.skip ?? 0)) return false;
  if (rule.times !== undefined && state.failed >= rule.times) return false;
  state.failed += 1;
  return true;
}

const boom = () => Promise.reject(new Error("injected failure"));

/** A prepared statement whose execution always rejects (what a failing D1 does). */
const failingStatement = (): D1PreparedStatement => {
  const statement = { bind: () => statement, run: boom, first: boom, all: boom, raw: boom } as unknown as D1PreparedStatement;
  return statement;
};

/**
 * Wrap a D1 binding so that statements whose SQL matches `match` fail. Pass the result as
 * `call(path, { env: { DB } })`. Everything else, including the session lookup, goes through.
 */
export function failingDb(db: D1Database, match: RegExp, rule: FaultRule = {}): D1Database {
  const state = { seen: 0, failed: 0 };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => (match.test(sql) && shouldFail(rule, state) ? failingStatement() : target.prepare(sql));
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/**
 * Run `hook` right before a matching statement executes (after it was prepared and bound), to
 * simulate another request changing the database in between (E14).
 */
export function beforeRun(db: D1Database, match: RegExp, hook: () => Promise<void>): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!match.test(sql)) return statement;
          const wrap = (bound: D1PreparedStatement): D1PreparedStatement =>
            ({
              bind: (...values: unknown[]) => wrap(bound.bind(...values)),
              run: async () => {
                await hook();
                return bound.run();
              },
            }) as unknown as D1PreparedStatement;
          return wrap(statement);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Wrap KV so that `put` / `delete` fail, optionally only for keys matching `key`. */
export function failingKv(kv: KVNamespace, op: "put" | "delete", options: FaultRule & { key?: RegExp } = {}): KVNamespace {
  const state = { seen: 0, failed: 0 };
  return new Proxy(kv, {
    get(target, prop) {
      if (prop === op) {
        return (key: string, ...rest: unknown[]) => {
          if ((options.key === undefined || options.key.test(key)) && shouldFail(options, state)) return boom();
          return (target[op] as (...args: unknown[]) => Promise<void>)(key, ...rest);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** A fetch that answers by exact URL; an unlisted URL is a test failure because it must never be requested. */
export function fetchFor(answers: Record<string, Response | Error | (() => Response | Error)>) {
  return vi.fn<typeof fetch>(async (input) => {
    const answer = answers[String(input)];
    if (answer === undefined) throw new Error(`unexpected fetch: ${String(input)}`);
    const resolved = typeof answer === "function" ? answer() : answer;
    if (resolved instanceof Error) throw resolved;
    return resolved.clone();
  });
}

export async function clearKv(): Promise<void> {
  const { keys } = await env.RELAY_ROUTES.list();
  await Promise.all(keys.map((k) => env.RELAY_ROUTES.delete(k.name)));
}

export async function kvEntries(): Promise<Record<string, string>> {
  const { keys } = await env.RELAY_ROUTES.list();
  const entries: Record<string, string> = {};
  for (const k of keys) entries[k.name] = (await env.RELAY_ROUTES.get(k.name)) ?? "";
  return entries;
}

/** Run `hook` right before a `batch` executes (another request "wins" between the read and the write, E14). */
export function beforeBatch(db: D1Database, hook: () => Promise<void>): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          await hook();
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Make `batch` calls fail (the whole transaction is rejected, nothing is applied). */
export function failingBatch(db: D1Database, rule: FaultRule = {}): D1Database {
  const state = { seen: 0, failed: 0 };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => (shouldFail(rule, state) ? boom() : target.batch(statements));
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const REAL = Symbol("real statement");

/**
 * Counts what a free-plan Worker would count as subrequests on D1 and KV: every statement execution, every
 * `batch` call (once) and every KV operation. Pass `db` / `kv` as `env` overrides; add the Cloudflare fake's
 * `calls.length` and the probe fetches yourself.
 */
export function meter(db: D1Database, kv: KVNamespace) {
  const counts = { d1: 0, kv: 0 };
  const wrapStatement = (real: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      [REAL]: real,
      bind: (...values: unknown[]) => wrapStatement(real.bind(...values)),
      run: () => (counts.d1++, real.run()),
      first: (column?: string) => (counts.d1++, column === undefined ? real.first() : real.first(column)),
      all: () => (counts.d1++, real.all()),
      raw: () => (counts.d1++, real.raw()),
    };
    return wrapped as unknown as D1PreparedStatement;
  };
  const meteredDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrapStatement(target.prepare(sql));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => (counts.d1++, target.batch(statements.map((s) => ((s as unknown as Record<symbol, D1PreparedStatement>)[REAL] ?? s))));
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const meteredKv = new Proxy(kv, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (counts.kv++, (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  return { db: meteredDb, kv: meteredKv, counts, total: () => counts.d1 + counts.kv };
}
