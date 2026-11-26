import { MIN_PASSWORD_LENGTH } from "@convex-relay/shared";
import { Check, Download, ScanLine } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError } from "../../api/client";
import { api } from "../../api/endpoints";
import { copyText } from "../../lib/clipboard";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { CopyButton } from "../../ui/Copy";
import { Callout, Field, Input } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { Stepper } from "../../ui/visuals";
import { useAuth } from "./AuthContext";
import { AuthLayout } from "./LoginScreen";
import { QrCode } from "./QrCode";

export type Strength = "weak" | "fair" | "good" | "strong";

/** A simple, honest hint (length and variety); the server only enforces the 12-character minimum. */
export function passwordStrength(password: string): Strength {
  if (password.length < MIN_PASSWORD_LENGTH) return "weak";
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  if (password.length >= 20 || (password.length >= 16 && classes >= 3)) return "strong";
  if (password.length >= 14 || classes >= 3) return "good";
  return "fair";
}

const STRENGTH_TONE: Record<Strength, string> = { weak: "bg-bad", fair: "bg-warn", good: "bg-info", strong: "bg-ok" };

function SetupStepper({ step }: { step: number }) {
  return <Stepper steps={S.auth.setup.steps} current={step} label={S.auth.setup.stepOf(step + 1, S.auth.setup.steps[step] ?? "")} className="mb-7" />;
}
export function SetupWizard() {
  const auth = useAuth();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [setupToken, setSetupToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [ticket, setTicket] = useState<{ ticket: string; totpSecret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  const strength = passwordStrength(password);

  function fail(e: unknown) {
    const err = e instanceof ApiError ? e : new ApiError(0, "network_error", S.common.networkDown, S.common.tryAgainHint);
    setError(err);
    if (err.code === "setup_unavailable") void auth.refresh();
    return err;
  }

  async function submitAccount(event: FormEvent) {
    event.preventDefault();
    if (password.length < MIN_PASSWORD_LENGTH || password !== confirm) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.auth.setupStart({ setupToken: setupToken.trim(), username: username.trim(), password });
      setTicket(r);
      setStep(2);
    } catch (e) {
      const err = fail(e);
      if (err.code === "invalid_setup_token") setStep(0);
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    if (!ticket || code.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.auth.setupFinish({ setupToken: setupToken.trim(), ticket: ticket.ticket, code });
      setCodes(r.recoveryCodes);
      setPassword("");
      setConfirm("");
      setStep(3);
    } catch (e) {
      const err = fail(e);
      if (err.code === "invalid_ticket") setStep(1);
    } finally {
      setBusy(false);
    }
  }

  function download() {
    const blob = new Blob([`Convex Relay backup codes for ${username}\nEach code works once.\n\n${codes.join("\n")}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = S.auth.setup.codesFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const errorBox = error ? (
    <Callout tone="bad" urgent title={error.message}>
      {error.hint}
    </Callout>
  ) : null;

  return (
    <AuthLayout title={S.auth.setup.title} subtitle={step === 0 ? S.auth.setup.subtitle : undefined}>
      <SetupStepper step={step} />

      {step === 0 ? (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (setupToken.trim()) {
              setError(null);
              setStep(1);
            }
          }}
        >
          <h2 className="text-xl">{S.auth.setup.tokenTitle}</h2>
          <p className="text-sm text-muted">{S.auth.setup.tokenBody}</p>
          <Field label={S.auth.setup.tokenLabel} hint={S.auth.setup.tokenHint}>
            {(p) => <Input {...p} data-autofocus type="password" autoComplete="off" spellCheck={false} value={setupToken} onChange={(e) => setSetupToken(e.target.value)} />}
          </Field>
          {errorBox}
          <Button type="submit" variant="primary" className="w-full" disabled={!setupToken.trim()}>
            {S.auth.setup.continue}
          </Button>
        </form>
      ) : null}

      {step === 1 ? (
        <form className="space-y-5" onSubmit={submitAccount} noValidate>
          <h2 className="text-xl">{S.auth.setup.accountTitle}</h2>
          <Field label={S.auth.setup.usernameLabel} hint={S.auth.setup.usernameHint}>
            {(p) => <Input {...p} data-autofocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />}
          </Field>
          <Field
            label={S.auth.setup.passwordLabel}
            hint={S.auth.setup.passwordHint}
            error={password.length > 0 && password.length < MIN_PASSWORD_LENGTH ? S.auth.setup.tooShort(MIN_PASSWORD_LENGTH, password.length) : undefined}
          >
            {(p) => <Input {...p} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />}
          </Field>
          <div aria-live="polite" className="-mt-2 flex items-center gap-3 text-sm">
            <span className="text-muted">{S.auth.setup.strengthLabel}</span>
            <span className="flex flex-1 gap-1" aria-hidden>
              {(["weak", "fair", "good", "strong"] as const).map((level, i) => (
                <span key={level} className={cn("h-1.5 flex-1 rounded-full", password && i <= ["weak", "fair", "good", "strong"].indexOf(strength) ? STRENGTH_TONE[strength] : "bg-line")} />
              ))}
            </span>
            <span className="min-w-14 font-semibold">{password ? S.auth.setup.strength[strength] : "–"}</span>
          </div>
          <Field label={S.auth.setup.confirmLabel} error={confirm && confirm !== password ? S.auth.setup.mismatch : undefined}>
            {(p) => <Input {...p} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
          </Field>
          {errorBox}
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!username.trim() || password.length < MIN_PASSWORD_LENGTH || password !== confirm}>
            {busy ? S.auth.setup.creating : S.auth.setup.continue}
          </Button>
        </form>
      ) : null}

      {step === 2 && ticket ? (
        <form className="space-y-5" onSubmit={submitCode} noValidate>
          <h2 className="text-xl">{S.auth.setup.scanTitle}</h2>
          <p className="text-sm text-muted">{S.auth.setup.scanBody}</p>
          <div className="flex justify-center">
            <div className="relative rounded-[2.25rem] border-[6px] border-ink/85 bg-surface-2 px-4 pt-7 pb-5 shadow-lift">
              <span aria-hidden className="absolute top-2.5 left-1/2 h-1.5 w-12 -translate-x-1/2 rounded-full bg-ink/70" />
              <QrCode text={ticket.otpauthUri} label={S.auth.setup.qrLabel} className="size-48" />
              <p aria-hidden className="mt-3 flex items-center justify-center gap-1.5 text-xs font-semibold text-muted"><ScanLine className="size-4" />{S.auth.setup.phoneLabel}</p>
            </div>
          </div>
          <details className="rounded-xl border border-line px-4 py-3 text-sm">
            <summary className="min-h-6 cursor-pointer font-semibold">{S.auth.setup.cantScan}</summary>
            <p className="mt-3 text-muted">{S.auth.setup.secretLabel}</p>
            <div className="mt-1 flex items-center gap-2">
              <code className="min-w-0 flex-1 rounded-lg bg-surface-2 px-3 py-2 font-mono text-sm break-all select-all">{ticket.totpSecret}</code>
              <CopyButton text={ticket.totpSecret} />
            </div>
          </details>
          <Field label={S.auth.setup.confirmCodeLabel} hint={S.auth.setup.confirmCodeHint}>
            {(p) => <Input {...p} data-autofocus inputMode="numeric" pattern="[0-9]*" autoComplete="one-time-code" maxLength={6} className="font-mono tracking-[0.4em]" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />}
          </Field>
          {errorBox}
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={code.length !== 6}>
            {S.auth.setup.continue}
          </Button>
        </form>
      ) : null}

      {step === 3 ? (
        <div className="space-y-5">
          <h2 className="text-xl">{S.auth.setup.codesTitle}</h2>
          <p className="text-sm text-muted">{S.auth.setup.codesBody}</p>
          <ul className="stagger grid grid-cols-1 gap-2 rounded-2xl border-2 border-dashed border-line-strong bg-surface-2/50 p-3 font-mono text-sm min-[400px]:grid-cols-2" aria-label={S.auth.setup.codesTitle}>
            {codes.map((c, i) => (
              <li key={c} className="flex items-center gap-2 rounded-xl bg-surface px-3 py-2 select-all">
                <span aria-hidden className="text-xs text-muted">{String(i + 1).padStart(2, "0")}</span>
                <span className="font-semibold tracking-wide">{c}</span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              icon={<Check aria-hidden className="size-4" />}
              onClick={async () => toast(await copyText(codes.join("\n")) ? { title: S.common.copied } : { tone: "bad", title: S.common.copyFailed })}
            >
              {S.auth.setup.codesCopy}
            </Button>
            <Button icon={<Download aria-hidden className="size-4" />} onClick={download}>
              {S.auth.setup.codesDownload}
            </Button>
          </div>
          <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm font-semibold">
            <input type="checkbox" className="mt-0.5 size-5 accent-(--primary)" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            {S.auth.setup.savedCheckbox}
          </label>
          <Button variant="primary" className="w-full" disabled={!saved} onClick={() => auth.setupFinished(username.trim().toLowerCase())}>
            {S.auth.setup.finish}
          </Button>
        </div>
      ) : null}
    </AuthLayout>
  );
}
