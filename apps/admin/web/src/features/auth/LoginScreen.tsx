import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../../api/client";
import { api } from "../../api/endpoints";
import { formatDuration } from "../../lib/time";
import { S } from "../../strings";
import { Wordmark } from "../../ui/Brand";
import { Button } from "../../ui/Button";
import { Callout, Card, Field, Input } from "../../ui/primitives";
import { cn } from "../../ui/cn";
import { RequestPath } from "../../ui/visuals";
import { Check } from "lucide-react";
import { useAuth } from "./AuthContext";

export function AuthLayout({ children, title, subtitle, wide = false }: { children: ReactNode; title: string; subtitle?: string; wide?: boolean }) {
  const b = S.auth.brand;
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
      <aside className="hero relative hidden overflow-hidden p-10 lg:flex lg:flex-col lg:justify-between xl:p-14" aria-label={b.pointsLabel}>
        <Wordmark onHero />
        <div className="max-w-lg">
          <p className="font-serif text-4xl leading-tight font-semibold xl:text-5xl">{b.tagline}</p>
          <p className="mt-4 text-hero-muted">{b.body}</p>
          <div className="hero-tile anim-float mt-10 rounded-3xl p-6">
            <RequestPath onHero />
          </div>
        </div>
        <ul className="grid gap-2 text-sm xl:grid-cols-3">
          {b.points.map((p) => (
            <li key={p} className="hero-tile flex items-center gap-2 rounded-2xl px-3 py-2.5">
              <Check aria-hidden className="size-4 shrink-0" strokeWidth={3} />
              {p}
            </li>
          ))}
        </ul>
      </aside>
      <main className={cn("mx-auto flex min-h-dvh w-full flex-col justify-center px-4 py-10 sm:px-6", wide ? "max-w-xl" : "max-w-md")}>
        <div className="mb-8 flex justify-center lg:hidden">
          <Wordmark />
        </div>
        <Card className="anim-rise p-6 shadow-lift sm:p-8">
          <h1 className="text-3xl sm:text-4xl">{title}</h1>
          {subtitle ? <p className="mt-2 text-muted">{subtitle}</p> : null}
          <div className="mt-6">{children}</div>
        </Card>
      </main>
    </div>
  );
}
/** Counts down a lockout (429 + Retry-After) once per second and re-enables the form when it reaches zero. */
export function useCountdown(initialSeconds: number | null): { remaining: number; start: (s: number) => void } {
  const [endsAt, setEndsAt] = useState<number | null>(initialSeconds ? Date.now() + initialSeconds * 1000 : null);
  const [remaining, setRemaining] = useState(initialSeconds ?? 0);
  useEffect(() => {
    if (endsAt === null) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      setRemaining(left);
      if (left === 0) setEndsAt(null);
    };
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [endsAt]);
  return { remaining, start: (s) => setEndsAt(Date.now() + s * 1000) };
}

export function LoginScreen() {
  const auth = useAuth();
  const reason = auth.state.phase === "login" ? auth.state.reason : "fresh";
  const presetName = auth.state.phase === "login" ? (auth.state.username ?? "") : "";
  const [username, setUsername] = useState(presetName);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useCountdown(null);
  const first = useRef<HTMLInputElement>(null);
  const locked = lock.remaining > 0;

  useEffect(() => {
    first.current?.focus();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (locked || busy) return;
    if (!username.trim() || !password || !code.trim()) {
      setError(new ApiError(400, "invalid_request", S.auth.login.required, ""));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.auth.login({
        username: username.trim(),
        password,
        ...(useRecovery ? { recoveryCode: code.trim() } : { code: code.trim() }),
      });
      setPassword("");
      setCode("");
      auth.loggedIn(result.username);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(0, "network_error", S.common.networkDown, S.common.tryAgainHint);
      setError(err);
      setCode("");
      if (err.status === 429) lock.start(err.retryAfter ?? 30);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout title={S.auth.login.title} subtitle={S.auth.login.subtitle}>
      <form onSubmit={submit} className="space-y-5" noValidate>
        {reason === "expired" ? <Callout tone="warn" urgent>{S.auth.login.expired}</Callout> : null}
        {reason === "setup_done" ? <Callout tone="ok">{S.auth.login.setupDone}</Callout> : null}

        <Field label={S.auth.login.username}>
          {(p) => (
            <Input {...p} ref={first} name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />
          )}
        </Field>
        <Field label={S.auth.login.password}>
          {(p) => <Input {...p} name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
        {useRecovery ? (
          <Field label={S.auth.login.recoveryCode} hint={S.auth.login.recoveryHint}>
            {(p) => <Input {...p} name="recovery" autoComplete="off" autoCapitalize="characters" spellCheck={false} className="font-mono tracking-wider" value={code} onChange={(e) => setCode(e.target.value)} />}
          </Field>
        ) : (
          <Field label={S.auth.login.code} hint={S.auth.login.codeHint}>
            {(p) => (
              <Input {...p} name="code" inputMode="numeric" pattern="[0-9]*" autoComplete="one-time-code" maxLength={6} className="font-mono tracking-[0.4em]" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
            )}
          </Field>
        )}

        {locked ? (
          <Callout tone="bad" urgent title={S.auth.login.lockedTitle}>
            {S.auth.login.lockedBody(formatDuration(lock.remaining))}
          </Callout>
        ) : error ? (
          <Callout tone="bad" urgent title={error.message}>
            {error.hint}
          </Callout>
        ) : null}

        <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={locked}>
          {locked ? S.auth.login.retryIn(formatDuration(lock.remaining)) : busy ? S.auth.login.submitting : S.auth.login.submit}
        </Button>
        <button
          type="button"
          className="min-h-11 w-full text-sm font-semibold text-primary underline-offset-4 hover:underline"
          onClick={() => {
            setUseRecovery((v) => !v);
            setCode("");
            setError(null);
          }}
        >
          {useRecovery ? S.auth.login.useCode : S.auth.login.useRecovery}
        </button>
      </form>
    </AuthLayout>
  );
}
