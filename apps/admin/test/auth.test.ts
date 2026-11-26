import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ORIGIN,
  PASSWORD,
  USERNAME,
  advance,
  call,
  codeFor,
  json,
  loginTotp,
  nowSeconds,
  resetDb,
  rows,
  sessionCookie,
  setupAdmin,
} from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const GENERIC = {
  error: { code: "invalid_credentials", message: "Invalid username, password or code.", hint: expect.any(String) },
};

async function start(overrides: Record<string, unknown> = {}) {
  return call("/api/auth/setup/start", {
    body: { setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD, ...overrides },
  });
}

describe("setup", () => {
  it("status reports setupRequired until an admin exists", async () => {
    const before = await call("/api/auth/status");
    expect(before.status).toBe(200);
    expect(await json(before)).toEqual({ setupRequired: true, authMode: "password_totp" });
    await setupAdmin();
    expect(await json(await call("/api/auth/status"))).toEqual({ setupRequired: false, authMode: "password_totp" });
  });

  it("requires the SETUP_TOKEN (start and finish) and creates nothing without it", async () => {
    for (const setupToken of ["", "wrong-token", env.SETUP_TOKEN + "x", env.SETUP_TOKEN.slice(0, -1)]) {
      const res = await start({ setupToken });
      expect(res.status).toBe(setupToken === "" ? 400 : 403);
    }
    const ok = await json<{ ticket: string; totpSecret: string }>(await start());
    const res = await call("/api/auth/setup/finish", {
      body: { setupToken: "wrong-token", ticket: ok.ticket, code: await codeFor(ok.totpSecret) },
    });
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("invalid_setup_token");
    expect(await rows("SELECT * FROM admin")).toHaveLength(0);
  });

  it("enforces a 12 character minimum password", async () => {
    const res = await start({ password: "elevenchars" });
    expect(res.status).toBe(400);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("invalid_request");
    expect((await start({ password: "twelve chars" })).status).toBe(200);
  });

  it("start returns a TOTP secret and an otpauth URI; nothing is stored yet", async () => {
    const res = await json<{ ticket: string; totpSecret: string; otpauthUri: string }>(await start());
    expect(res.totpSecret).toMatch(/^[A-Z2-7]{32}$/); // 160 bits
    expect(res.otpauthUri).toBe(
      `otpauth://totp/Convex%20Relay:${USERNAME}?secret=${res.totpSecret}&issuer=Convex%20Relay&algorithm=SHA1&digits=6&period=30`,
    );
    expect(res.ticket).not.toContain(res.totpSecret);
    expect(await rows("SELECT * FROM admin")).toHaveLength(0);
  });

  it("finish confirms one code, creates the admin and returns 10 recovery codes once", async () => {
    const { totpSecret, ticket } = await json<{ ticket: string; totpSecret: string }>(await start());
    const res = await call("/api/auth/setup/finish", {
      body: { setupToken: env.SETUP_TOKEN, ticket, code: await codeFor(totpSecret) },
    });
    expect(res.status).toBe(200);
    const { recoveryCodes } = await json<{ recoveryCodes: string[] }>(res);
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);

    const [admin] = await rows<Record<string, string>>("SELECT * FROM admin");
    expect(admin).toMatchObject({ username: USERNAME });
    expect(admin!["password_hash"]).toMatch(/^pbkdf2-sha256\$210000\$/);
    expect(admin!["password_salt"]).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(admin!["totp_secret_enc"]).toMatch(/^v1\./);
    expect(admin!["totp_secret_enc"]).not.toContain(totpSecret);
    expect(JSON.stringify(admin)).not.toContain(PASSWORD);

    const stored = await rows<{ code_hash: string; used_at: string | null }>(
      "SELECT code_hash, used_at FROM recovery_codes",
    );
    expect(stored).toHaveLength(10);
    for (const row of stored) {
      expect(row.used_at).toBeNull();
      expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(recoveryCodes).not.toContain(row.code_hash);
    }
  });

  it("finish rejects a wrong code and a tampered or expired ticket", async () => {
    const { totpSecret, ticket } = await json<{ ticket: string; totpSecret: string }>(await start());
    const finish = (t: string, code: string) =>
      call("/api/auth/setup/finish", { body: { setupToken: env.SETUP_TOKEN, ticket: t, code } });

    const wrong = await finish(ticket, "000000");
    expect(wrong.status).toBe(400);
    expect((await json<{ error: { code: string } }>(wrong)).error.code).toBe("invalid_code");

    const tampered = ticket.slice(0, -2) + (ticket.endsWith("AA") ? "BB" : "AA");
    expect((await finish(tampered, await codeFor(totpSecret))).status).toBe(400);
    expect((await finish("v1.x.y", await codeFor(totpSecret))).status).toBe(400);

    advance(11 * 60_000);
    const expired = await finish(ticket, await codeFor(totpSecret));
    expect(expired.status).toBe(400);
    expect((await json<{ error: { code: string } }>(expired)).error.code).toBe("invalid_ticket");
    expect(await rows("SELECT * FROM admin")).toHaveLength(0);
  });

  it("only works once: after an admin exists both steps are refused, even with the right token", async () => {
    await setupAdmin();
    const again = await start({ username: "intruder" });
    expect(again.status).toBe(403);
    expect((await json<{ error: { code: string } }>(again)).error.code).toBe("setup_unavailable");
    const finish = await call("/api/auth/setup/finish", {
      body: { setupToken: env.SETUP_TOKEN, ticket: "x", code: "123456" },
    });
    expect(finish.status).toBe(403);
    expect(await rows("SELECT username FROM admin")).toEqual([{ username: USERNAME }]);
  });

  it("two concurrent finishes with the same ticket create exactly one admin", async () => {
    const { totpSecret, ticket } = await json<{ ticket: string; totpSecret: string }>(await start());
    const code = await codeFor(totpSecret);
    const attempt = () => call("/api/auth/setup/finish", { body: { setupToken: env.SETUP_TOKEN, ticket, code } });
    const results = await Promise.all([attempt(), attempt()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(await rows("SELECT * FROM admin")).toHaveLength(1);
    expect(await rows("SELECT * FROM recovery_codes")).toHaveLength(10);
  });

  it("refuses to run with a missing or short SETUP_TOKEN / SESSION_SECRET", async () => {
    const res = await call("/api/auth/setup/start", {
      env: { SETUP_TOKEN: "short" },
      body: { setupToken: "short", username: USERNAME, password: PASSWORD },
    });
    expect(res.status).toBe(503);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("server_misconfigured");
    const res2 = await call("/api/auth/login", {
      env: { SESSION_SECRET: "" },
      body: { username: USERNAME, password: PASSWORD, code: "123456" },
    });
    expect(res2.status).toBe(503);
  });

  it("locks setup attempts per IP after 20 wrong tokens", async () => {
    for (let i = 0; i < 20; i++) expect((await start({ setupToken: `wrong-${i}` })).status).toBe(403);
    const locked = await start();
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toMatch(/^\d+$/);
    // Another IP is unaffected.
    const other = await call("/api/auth/setup/start", {
      ip: "198.51.100.9",
      body: { setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD },
    });
    expect(other.status).toBe(200);
  });
});

describe("login", () => {
  it("succeeds with password + TOTP, sets a hardened 7-day cookie and stores only the SHA-256 of the id", async () => {
    const { secret } = await setupAdmin();
    const res = await loginTotp(secret);
    expect(res.status).toBe(200);
    const body = await json<{ username: string; sessionExpiresAt: string; recoveryCodesRemaining: number | null }>(res);
    expect(body.username).toBe(USERNAME);
    expect(body.recoveryCodesRemaining).toBeNull();
    expect(Date.parse(body.sessionExpiresAt) - Date.now()).toBe(7 * 24 * 3600 * 1000);

    const header = res.headers.get("set-cookie")!;
    expect(header).toMatch(/^__Host-session=[A-Za-z0-9_-]{43};/);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Strict");
    expect(header).toContain("Path=/");
    expect(header).toContain("Max-Age=604800");
    expect(header).not.toMatch(/Domain=/i);

    const token = sessionCookie(res).split("=")[1]!;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    const expectedHash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    const stored = await rows<{ id_hash: string }>("SELECT id_hash FROM sessions");
    expect(stored).toEqual([expect.objectContaining({ id_hash: expectedHash })]);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it("treats the username case-insensitively", async () => {
    const { secret } = await setupAdmin();
    expect((await loginTotp(secret, { username: "  OWNER " })).status).toBe(200);
  });

  it("returns an identical response for wrong username, password and code", async () => {
    const { secret } = await setupAdmin();
    advance(31_000);
    const good = await codeFor(secret);
    const attempts = [
      { username: "nobody", password: PASSWORD, code: good },
      { username: USERNAME, password: "not the password", code: good },
      { username: USERNAME, password: PASSWORD, code: good === "000000" ? "000001" : "000000" },
      { username: "nobody", password: "not the password", code: "000000" },
      { username: "not a valid username!", password: PASSWORD, code: good },
    ];
    const responses = [];
    for (const [i, body] of attempts.entries()) {
      responses.push(await call("/api/auth/login", { body, ip: `198.51.100.${i + 1}` }));
    }
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await json(res)).toEqual(GENERIC);
    }
    const texts = await Promise.all(responses.map((r) => r.text()));
    expect(new Set(texts).size).toBe(1);
    expect(await rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("an unknown user costs about as much work as a wrong password (no timing oracle)", async () => {
    await setupAdmin();
    const time = async (username: string) => {
      const t = performance.now();
      await call("/api/auth/login", { body: { username, password: PASSWORD, code: "000000" }, ip: "198.51.100.50" });
      return performance.now() - t;
    };
    await time(USERNAME); // warm up
    const known = Math.min(await time(USERNAME), await time(USERNAME));
    const unknown = Math.min(await time("ghost"), await time("ghost"));
    // Without the dummy PBKDF2 the unknown-user path would be an order of magnitude faster.
    expect(unknown).toBeGreaterThan(known * 0.5);
  });

  it("requires exactly one of code / recoveryCode", async () => {
    await setupAdmin();
    for (const body of [
      { username: USERNAME, password: PASSWORD },
      { username: USERNAME, password: PASSWORD, code: "123456", recoveryCode: "AAAA-AAAA-AAAA-AAAA" },
    ]) {
      const res = await call("/api/auth/login", { body });
      expect(res.status).toBe(400);
    }
  });

  it("upgrades a hash made with fewer iterations after a successful login", async () => {
    const { secret } = await setupAdmin();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(PASSWORD), "PBKDF2", false, [
      "deriveBits",
    ]);
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256),
    );
    const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    await env.DB.prepare("UPDATE admin SET password_hash = ?1, password_salt = ?2")
      .bind(`pbkdf2-sha256$1000$${b64(bits)}`, b64(salt))
      .run();
    expect((await loginTotp(secret)).status).toBe(200);
    const [row] = await rows<{ password_hash: string }>("SELECT password_hash FROM admin");
    expect(row!.password_hash.startsWith("pbkdf2-sha256$210000$")).toBe(true);
    expect((await loginTotp(secret)).status).toBe(200);
  });
});

describe("TOTP window and replay", () => {
  async function loginWith(secret: string, offsetSteps: number, ip = "203.0.113.7") {
    return call("/api/auth/login", {
      ip,
      body: { username: USERNAME, password: PASSWORD, code: await codeFor(secret, nowSeconds() + offsetSteps * 30) },
    });
  }

  it("accepts the previous 30 s step, rejects two steps away", async () => {
    const { secret } = await setupAdmin();
    advance(10 * 60_000);
    expect((await loginWith(secret, -2, "198.51.100.1")).status).toBe(401);
    expect((await loginWith(secret, 2, "198.51.100.2")).status).toBe(401);
    expect((await loginWith(secret, -1, "198.51.100.3")).status).toBe(200);
  });

  it("accepts the next step too", async () => {
    const { secret } = await setupAdmin();
    advance(10 * 60_000);
    expect((await loginWith(secret, 1)).status).toBe(200);
  });

  it("rejects a replay of an accepted code, and older codes from the window", async () => {
    const { secret } = await setupAdmin();
    advance(10 * 60_000);
    const code = await codeFor(secret);
    const login = (c: string, ip: string) =>
      call("/api/auth/login", { ip, body: { username: USERNAME, password: PASSWORD, code: c } });
    expect((await login(code, "198.51.100.1")).status).toBe(200);
    const replay = await login(code, "198.51.100.2");
    expect(replay.status).toBe(401);
    expect(await json(replay)).toEqual(GENERIC);
    // The previous step is also inside the +/-1 window but is older than the accepted one.
    expect((await login(await codeFor(secret, nowSeconds() - 30), "198.51.100.3")).status).toBe(401);
    // A genuinely newer step still works.
    advance(31_000);
    expect((await login(await codeFor(secret), "198.51.100.4")).status).toBe(200);
  });

  it("cannot reuse the code that confirmed setup", async () => {
    const begun = await json<{ ticket: string; totpSecret: string }>(await start());
    const code = await codeFor(begun.totpSecret);
    await call("/api/auth/setup/finish", { body: { setupToken: env.SETUP_TOKEN, ticket: begun.ticket, code } });
    const res = await call("/api/auth/login", { body: { username: USERNAME, password: PASSWORD, code } });
    expect(res.status).toBe(401);
  });

  it("a wrong password does not burn the TOTP step", async () => {
    const { secret } = await setupAdmin();
    advance(10 * 60_000);
    const code = await codeFor(secret);
    const bad = await call("/api/auth/login", {
      ip: "198.51.100.1",
      body: { username: USERNAME, password: "nope nope nope", code },
    });
    expect(bad.status).toBe(401);
    const good = await call("/api/auth/login", {
      ip: "198.51.100.2",
      body: { username: USERNAME, password: PASSWORD, code },
    });
    expect(good.status).toBe(200);
  });

  it("a TOTP secret that cannot be decrypted (SESSION_SECRET rotated) fails generically; recovery codes still work", async () => {
    const { secret, recoveryCodes } = await setupAdmin();
    const rotated = { SESSION_SECRET: "a-completely-different-session-secret-0123456789" };
    advance(31_000);
    const totpTry = await call("/api/auth/login", {
      env: rotated,
      body: { username: USERNAME, password: PASSWORD, code: await codeFor(secret) },
    });
    expect(totpTry.status).toBe(401);
    expect(await json(totpTry)).toEqual(GENERIC);
    const recovery = await call("/api/auth/login", {
      env: rotated,
      ip: "198.51.100.2",
      body: { username: USERNAME, password: PASSWORD, recoveryCode: recoveryCodes[0] },
    });
    expect(recovery.status).toBe(200);
  });
});

describe("recovery codes", () => {
  const loginRecovery = (recoveryCode: string, ip = "203.0.113.7", password = PASSWORD) =>
    call("/api/auth/login", { ip, body: { username: USERNAME, password, recoveryCode } });

  it("work once, case- and dash-insensitively, and report how many remain", async () => {
    const { recoveryCodes } = await setupAdmin();
    const code = recoveryCodes[3]!;
    const first = await loginRecovery(code.toLowerCase().replaceAll("-", " "));
    expect(first.status).toBe(200);
    expect((await json<{ recoveryCodesRemaining: number }>(first)).recoveryCodesRemaining).toBe(9);
    expect(await rows("SELECT * FROM recovery_codes WHERE used_at IS NOT NULL")).toHaveLength(1);

    const reuse = await loginRecovery(code, "198.51.100.2");
    expect(reuse.status).toBe(401);
    expect(await json(reuse)).toEqual(GENERIC);
    // A different unused code still works.
    expect((await loginRecovery(recoveryCodes[4]!, "198.51.100.3")).status).toBe(200);
  });

  it("are rejected when wrong, malformed, or paired with a wrong password (and then stay unused)", async () => {
    const { recoveryCodes } = await setupAdmin();
    expect((await loginRecovery("AAAA-AAAA-AAAA-AAAA", "198.51.100.1")).status).toBe(401);
    expect((await loginRecovery("garbage", "198.51.100.2")).status).toBe(401);
    const wrongPw = await loginRecovery(recoveryCodes[0]!, "198.51.100.3", "wrong password here");
    expect(wrongPw.status).toBe(401);
    expect(await rows("SELECT * FROM recovery_codes WHERE used_at IS NOT NULL")).toHaveLength(0);
    expect((await loginRecovery(recoveryCodes[0]!, "198.51.100.4")).status).toBe(200);
  });
});

describe("rate limiting", () => {
  const bad = (username: string, ip: string) =>
    call("/api/auth/login", { ip, body: { username, password: "definitely wrong", code: "000000" } });

  it("locks a username after 5 failures in 15 minutes, with the same generic body", async () => {
    const { secret } = await setupAdmin();
    for (let i = 0; i < 5; i++) expect((await bad(USERNAME, `198.51.100.${i + 1}`)).status).toBe(401);

    // Even correct credentials from a fresh IP are refused while locked.
    const locked = await loginTotp(secret, { ip: "192.0.2.50" });
    expect(locked.status).toBe(429);
    expect(await json(locked)).toEqual(GENERIC);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(locked.headers.get("retry-after"))).toBeLessThanOrEqual(900);
    expect(locked.headers.get("set-cookie")).toBeNull();

    // Blocked attempts are not recorded, so they cannot extend the lockout.
    expect(await rows("SELECT * FROM auth_attempts WHERE ok = 0")).toHaveLength(5);

    // The lockout ends once the window passes.
    advance(15 * 60_000 + 1000);
    expect((await loginTotp(secret, { ip: "192.0.2.50" })).status).toBe(200);
  });

  it("4 failures do not lock", async () => {
    const { secret } = await setupAdmin();
    for (let i = 0; i < 4; i++) await bad(USERNAME, `198.51.100.${i + 1}`);
    expect((await loginTotp(secret, { ip: "192.0.2.50" })).status).toBe(200);
  });

  it("locks unknown usernames identically, so lockout does not reveal which accounts exist", async () => {
    await setupAdmin();
    for (let i = 0; i < 5; i++) await bad("ghost", `198.51.100.${i + 1}`);
    const locked = await bad("ghost", "192.0.2.60");
    expect(locked.status).toBe(429);
    expect(await json(locked)).toEqual(GENERIC);
  });

  it("locks an IP after 20 failures in an hour, whatever the usernames", async () => {
    const { secret } = await setupAdmin();
    for (let i = 0; i < 20; i++) expect((await bad(`user${i}`, "198.51.100.77")).status).toBe(401);
    const blocked = await loginTotp(secret, { ip: "198.51.100.77" });
    expect(blocked.status).toBe(429);
    expect(await json(blocked)).toEqual(GENERIC);
    // The same account from another IP is fine (the username itself has no failures).
    expect((await loginTotp(secret, { ip: "192.0.2.61" })).status).toBe(200);
    advance(61 * 60_000);
    expect((await bad("user1", "198.51.100.77")).status).toBe(401);
  });

  it("purgeStale removes old attempts and expired sessions only", async () => {
    const { purgeStale } = await import("../src/auth/rate-limit.js");
    const { secret } = await setupAdmin();
    await bad(USERNAME, "198.51.100.1");
    await loginTotp(secret);
    advance(25 * 3600_000);
    await bad(USERNAME, "198.51.100.1");
    await purgeStale(env.DB);
    expect(await rows("SELECT * FROM auth_attempts")).toHaveLength(1);
    expect(await rows("SELECT * FROM sessions")).toHaveLength(1);
    advance(7 * 24 * 3600_000);
    await purgeStale(env.DB);
    expect(await rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("login triggers the cleanup opportunistically", async () => {
    const { secret } = await setupAdmin();
    await env.DB.prepare(
      "INSERT INTO auth_attempts (at, username, ip, ok) VALUES ('2000-01-01T00:00:00.000Z', 'x', '1.1.1.1', 0)",
    ).run();
    vi.spyOn(Math, "random").mockReturnValue(0);
    await loginTotp(secret);
    expect(await rows("SELECT * FROM auth_attempts WHERE at < '2001-01-01'")).toHaveLength(0);
  });
});

describe("sessions", () => {
  it("GET /api/me returns the user for a valid session", async () => {
    const { secret } = await setupAdmin();
    const cookie = sessionCookie(await loginTotp(secret));
    const me = await call("/api/me", { cookie });
    expect(me.status).toBe(200);
    expect(await json(me)).toEqual({ username: USERNAME, sessionExpiresAt: expect.any(String) });
  });

  it("returns 401 without a session, with junk, and for unknown ids; never falls back to anonymous (E19)", async () => {
    await setupAdmin();
    const unauth = { error: { code: "unauthenticated", message: expect.any(String), hint: expect.any(String) } };
    for (const cookie of [null, "__Host-session=", "__Host-session=short", `__Host-session=${"a".repeat(43)}`, "session=abc"]) {
      const res = await call("/api/me", { cookie });
      expect(res.status).toBe(401);
      expect(await json(res)).toEqual(unauth);
    }
    // Every other /api path is protected too, existing or not, any method.
    const protectedCalls = [
      ["/api/zones", "GET"],
      ["/api/anything/else", "GET"],
      ["/api/routes", "DELETE"],
      ["/api/auth/login", "GET"],
      ["/api/auth/status", "POST"],
    ] as const;
    for (const [path, method] of protectedCalls) {
      const res = await call(path, { method, ...(method === "GET" ? {} : { body: {} }) });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("expires after 7 days and the row is removed", async () => {
    const { secret } = await setupAdmin();
    const cookie = sessionCookie(await loginTotp(secret));
    advance(7 * 24 * 3600_000 - 1000);
    expect((await call("/api/me", { cookie })).status).toBe(200);
    advance(2000);
    const expired = await call("/api/me", { cookie });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("set-cookie")).toMatch(/__Host-session=;/);
    expect(await rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("logout ends only the current session and clears the cookie", async () => {
    const { secret } = await setupAdmin();
    const a = sessionCookie(await loginTotp(secret));
    const b = sessionCookie(await loginTotp(secret));
    expect(a).not.toBe(b);
    const out = await call("/api/auth/logout", { method: "POST", body: {}, cookie: a });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toMatch(/__Host-session=;.*Max-Age=0/);
    expect((await call("/api/me", { cookie: a })).status).toBe(401);
    expect((await call("/api/me", { cookie: b })).status).toBe(200);
  });

  it("logout-all ends every session of the admin", async () => {
    const { secret } = await setupAdmin();
    const cookies: string[] = [];
    for (let i = 0; i < 3; i++) cookies.push(sessionCookie(await loginTotp(secret)));
    expect(await rows("SELECT * FROM sessions")).toHaveLength(3);
    expect((await call("/api/auth/logout-all", { body: {}, cookie: cookies[1]! })).status).toBe(200);
    for (const cookie of cookies) expect((await call("/api/me", { cookie })).status).toBe(401);
    expect(await rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("logout and logout-all need a session", async () => {
    await setupAdmin();
    expect((await call("/api/auth/logout", { body: {} })).status).toBe(401);
    expect((await call("/api/auth/logout-all", { body: {} })).status).toBe(401);
  });
});

describe("hardening", () => {
  it("rejects state-changing requests with a missing or foreign Origin (S6)", async () => {
    const body = { setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD };
    for (const origin of [null, "https://evil.example", "http://admin.test.example", `${ORIGIN}.evil.example`, "null"]) {
      const res = await call("/api/auth/setup/start", { body, origin });
      expect(res.status, String(origin)).toBe(403);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe("bad_origin");
    }
    expect((await call("/api/auth/setup/start", { body, origin: ORIGIN })).status).toBe(200);
  });

  it("does not require Origin on safe methods", async () => {
    expect((await call("/api/auth/status")).status).toBe(200);
  });

  it("accepts only JSON bodies (S6)", async () => {
    const body = JSON.stringify({ setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD });
    for (const contentType of [null, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const res = await call("/api/auth/setup/start", { rawBody: body, contentType });
      expect(res.status, String(contentType)).toBe(415);
    }
    const ok = await call("/api/auth/setup/start", { rawBody: body, contentType: "application/json; charset=utf-8" });
    expect(ok.status).toBe(200);
  });

  it("rejects malformed and oversized JSON with the standard error shape", async () => {
    const bad = await call("/api/auth/login", { rawBody: "{nope" });
    expect(bad.status).toBe(400);
    expect((await json<{ error: { code: string } }>(bad)).error.code).toBe("invalid_json");
    const big = await call("/api/auth/login", { rawBody: JSON.stringify({ username: "a".repeat(20_000) }) });
    expect(big.status).toBe(413);
  });

  it("sends the security headers on every response, success or error (S7)", async () => {
    const responses = [
      await call("/api/auth/status"),
      await call("/api/me"), // 401
      await call("/nope"), // 404
      await call("/api/auth/login", { origin: "https://evil.example", body: {} }), // 403
      await call("/api/auth/login", { rawBody: "x" }), // 400
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 401, 404, 403, 400]);
    for (const res of responses) {
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect(responses[0]!.headers.get("cache-control")).toBe("no-store");
  });

  it("every error uses { error: { code, message, hint } }", async () => {
    await setupAdmin();
    const errors = [
      await call("/nope"),
      await call("/api/me"),
      await call("/api/auth/login", { body: { username: "a", password: "b", code: "c" } }),
      await call("/api/auth/login", { origin: null, body: {} }),
      await call("/api/auth/login", { contentType: "text/plain", rawBody: "{}" }),
      await call("/api/auth/login", { rawBody: "[" }),
      await call("/api/auth/setup/start", { body: {} }),
    ];
    for (const res of errors) {
      expect(res.status).toBeGreaterThanOrEqual(400);
      const body = await json<{ error: Record<string, unknown> }>(res);
      expect(Object.keys(body)).toEqual(["error"]);
      expect(Object.keys(body.error).sort()).toEqual(["code", "hint", "message"]);
      for (const v of Object.values(body.error)) expect(typeof v).toBe("string");
    }
  });
});

describe("audit log", () => {
  it("records setup, login, failures, lockout, recovery use and logout with the right actor, and never a secret", async () => {
    const { secret, recoveryCodes } = await setupAdmin();
    const typedIntoUsernameBox = "my-super-secret-password";

    // Failures: wrong password, a password typed into the username box, then enough to lock out.
    await call("/api/auth/login", {
      ip: "198.51.100.1",
      body: { username: USERNAME, password: "wrong-password-xyz", code: "654321" },
    });
    await call("/api/auth/login", {
      ip: "198.51.100.2",
      body: { username: typedIntoUsernameBox, password: PASSWORD, code: "111111" },
    });
    for (let i = 0; i < 4; i++) {
      await call("/api/auth/login", {
        ip: `198.51.100.${10 + i}`,
        body: { username: USERNAME, password: "bad-bad-bad-bad", code: "222222" },
      });
    }
    // Locked now. Wait it out, then log in with TOTP and with a recovery code.
    advance(16 * 60_000);
    const cookie = sessionCookie(await loginTotp(secret));
    const code = await codeFor(secret);
    await call("/api/auth/login", {
      ip: "192.0.2.9",
      body: { username: USERNAME, password: PASSWORD, recoveryCode: recoveryCodes[0] },
    });
    await call("/api/auth/logout-all", { body: {}, cookie });

    // A wrong setup token is audited too (setup is closed now, so use a fresh DB state).
    await env.DB.batch([env.DB.prepare("DELETE FROM sessions"), env.DB.prepare("DELETE FROM admin")]);
    await call("/api/auth/setup/start", {
      ip: "192.0.2.77",
      body: { setupToken: "wrong-setup-token-abc", username: "x1y2z3", password: PASSWORD },
    });

    const log = await rows<{ actor: string; action: string; subject: string | null; result: string; detail: string | null }>(
      "SELECT actor, action, subject, result, detail FROM audit_log ORDER BY id",
    );
    const has = (action: string, actor: string, result: string) =>
      log.some((r) => r.action === action && r.actor === actor && r.result === result);
    expect(has("auth.setup_start", "anonymous", "ok")).toBe(true);
    expect(has("auth.setup_finish", USERNAME, "ok")).toBe(true);
    expect(has("auth.login", "anonymous", "error")).toBe(true);
    expect(has("auth.lockout", "anonymous", "error")).toBe(true);
    expect(log.filter((r) => r.action === "auth.lockout")).toHaveLength(1);
    expect(has("auth.login", USERNAME, "ok")).toBe(true);
    expect(has("auth.recovery_code_used", USERNAME, "ok")).toBe(true);
    expect(has("auth.logout_all", USERNAME, "ok")).toBe(true);
    expect(has("auth.setup_start", "anonymous", "error")).toBe(true);

    // Nothing sensitive anywhere in audit_log or auth_attempts.
    const dump = JSON.stringify([log, await rows("SELECT * FROM auth_attempts")]);
    const forbidden = [
      PASSWORD,
      "wrong-password-xyz",
      "bad-bad-bad-bad",
      typedIntoUsernameBox,
      env.SETUP_TOKEN,
      "wrong-setup-token-abc",
      env.SESSION_SECRET,
      secret,
      cookie.split("=")[1]!,
      code,
      "654321",
      "222222",
      "111111",
      ...recoveryCodes,
      ...recoveryCodes.map((c) => c.replaceAll("-", "")),
    ];
    for (const value of forbidden) expect(dump, `leaked ${value.slice(0, 6)}...`).not.toContain(value);
  });

  it("the logout action is audited", async () => {
    const { secret } = await setupAdmin();
    const cookie = sessionCookie(await loginTotp(secret));
    await call("/api/auth/logout", { body: {}, cookie });
    const log = await rows<{ action: string; actor: string }>(
      "SELECT action, actor FROM audit_log WHERE action = 'auth.logout'",
    );
    expect(log).toEqual([{ action: "auth.logout", actor: USERNAME }]);
  });
});
