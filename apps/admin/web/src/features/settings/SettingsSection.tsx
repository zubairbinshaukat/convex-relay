import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, Download, HelpCircle, LogOut, RefreshCw, Upload, XCircle } from "lucide-react";
import { useState, type ChangeEvent } from "react";
import { isUnavailable } from "../../api/client";
import { api } from "../../api/endpoints";
import { useHealth, useInvalidateRoutes } from "../../api/queries";
import type { ImportPreview } from "../../api/types";
import { useTheme, type ThemePref } from "../../lib/theme";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage, FeatureUnavailable } from "../../ui/Errors";
import { Callout, Card, Skeleton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { useAuth } from "../auth/AuthContext";

export function SettingsSection() {
  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-3xl sm:text-4xl" tabIndex={-1} data-section-heading>{S.settings.title}</h1>
        <p className="mt-1 text-muted">{S.settings.subtitle}</p>
      </header>
      <EnvironmentCheck />
      <AppearanceCard />
      <SchemeCard />
      <DataCard />
      <AccountCard />
    </div>
  );
}

function CheckLine({ ok, label, body, fix }: { ok: boolean; label: string; body: string; fix?: string }) {
  return (
    <li className="flex gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3">
      {ok ? <CheckCircle2 aria-label="OK" className="mt-0.5 size-5 shrink-0 text-ok" /> : <XCircle aria-label="Needs attention" className="mt-0.5 size-5 shrink-0 text-bad" />}
      <div className="min-w-0">
        <p className="font-semibold">{label}</p>
        <p className={cn("text-sm", ok ? "text-muted" : "font-medium text-bad")}>{body}</p>
        {!ok && fix ? <p className="mt-1 text-sm">{fix}</p> : null}
      </div>
    </li>
  );
}

function EnvironmentCheck() {
  const q = useHealth();
  const e = S.settings.env;
  const h = q.data;
  const issues = h
    ? [!h.checks.db.ok, !h.checks.kv.ok, !h.checks.accountId.ok, !h.checks.token.ok, ...h.checks.permissions.items.map((p) => p.status === "missing")].filter(Boolean).length
    : 0;

  return (
    <Card className="space-y-4 p-5 sm:p-6" aria-labelledby="env-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="env-title" className="text-2xl">{e.title}</h2>
          <p className="text-sm text-muted">{e.help}</p>
        </div>
        <Button size="sm" loading={q.isFetching} icon={<RefreshCw aria-hidden className="size-4" />} onClick={() => void q.refetch()}>{e.recheck}</Button>
      </div>
      {q.isError ? <ErrorMessage error={q.error} title={e.loadFailed} onRetry={() => void q.refetch()} /> : null}
      {q.isLoading ? <div className="space-y-2" aria-busy="true"><Skeleton className="h-14" /><Skeleton className="h-14" /><Skeleton className="h-14" /></div> : null}
      {h ? (
        <>
          <Callout tone={issues === 0 ? "ok" : "bad"} urgent={issues > 0}>{issues === 0 ? e.allGood : e.problems(issues)}</Callout>
          <ul className="space-y-2">
            <CheckLine ok={h.checks.db.ok} label={e.items.db.label} body={h.checks.db.ok ? e.items.db.ok : (h.checks.db.error ?? e.items.db.bad)} fix={e.items.db.fix} />
            <CheckLine ok={h.checks.kv.ok} label={e.items.kv.label} body={h.checks.kv.ok ? e.items.kv.ok : (h.checks.kv.error ?? e.items.kv.bad)} fix={e.items.kv.fix} />
            <CheckLine ok={h.checks.accountId.ok} label={e.items.accountId.label} body={h.checks.accountId.ok ? e.items.accountId.ok : (h.checks.accountId.error ?? e.items.accountId.bad)} fix={e.items.accountId.fix} />
            <CheckLine ok={h.checks.token.ok} label={e.items.token.label} body={h.checks.token.ok ? e.items.token.ok : (h.checks.token.error ? `${h.checks.token.error.message} ${h.checks.token.error.hint}` : e.items.token.bad)} fix={e.items.token.fix} />
          </ul>
          <div className="space-y-2">
            <h3 className="text-xl">{e.permissions.title}</h3>
            <ul className="space-y-2">
              {h.checks.permissions.items.map((p) => (
                <li key={p.name} className="flex gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3">
                  {p.status === "ok" ? <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0 text-ok" /> : p.status === "missing" ? <XCircle aria-hidden className="mt-0.5 size-5 shrink-0 text-bad" /> : <HelpCircle aria-hidden className="mt-0.5 size-5 shrink-0 text-muted" />}
                  <div className="min-w-0">
                    <p className="font-mono text-sm font-semibold break-words">{p.name}{!p.required ? <span className="ml-2 font-sans font-normal text-muted">({e.permissions.optional})</span> : null}</p>
                    <p className={cn("text-sm", p.status === "missing" ? "font-semibold text-bad" : "text-muted")}>
                      {p.status === "ok" ? e.permissions.ok : p.status === "missing" ? e.permissions.missing : e.permissions.unverified}
                    </p>
                    {p.detail && p.status === "missing" ? <p className="text-sm">{p.detail}</p> : null}
                  </div>
                </li>
              ))}
            </ul>
            {h.checks.permissions.missing.length > 0 ? (
              <Callout tone="warn" title={e.permissions.fixTitle}>
                <p className="font-semibold">{e.permissions.missingList(h.checks.permissions.missing.join(", "))}</p>
                <ol className="mt-2 list-decimal space-y-1 pl-5">{e.permissions.fixSteps.map((s) => <li key={s}>{s}</li>)}</ol>
              </Callout>
            ) : null}
            <p className="text-sm text-muted">{e.permissions.unverifiedNote}</p>
          </div>
        </>
      ) : null}
    </Card>
  );
}

function AppearanceCard() {
  const { theme, setTheme } = useTheme();
  const t = S.settings.theme;
  return (
    <Card className="space-y-3 p-5 sm:p-6">
      <div>
        <h2 className="text-2xl">{t.title}</h2>
        <p className="text-sm text-muted">{t.help}</p>
      </div>
      <div role="radiogroup" aria-label={t.title} className="inline-flex flex-wrap gap-2">
        {(["system", "light", "dark"] as ThemePref[]).map((opt) => (
          <button
            key={opt}
            type="button"
            role="radio"
            aria-checked={theme === opt}
            onClick={() => setTheme(opt)}
            className={cn("min-h-11 rounded-xl border px-4 text-sm font-semibold transition-colors", theme === opt ? "border-primary bg-primary-soft text-primary" : "border-line-strong bg-surface hover:bg-surface-2")}
          >
            {t.options[opt]}
          </button>
        ))}
      </div>
    </Card>
  );
}

function SchemeCard() {
  const s = S.settings.scheme;
  return (
    <Card className="space-y-3 p-5 sm:p-6">
      <div>
        <h2 className="text-2xl">{s.title}</h2>
        <p className="text-sm text-muted">{s.help}</p>
      </div>
      <dl className="divide-y divide-line rounded-2xl border border-line">
        {s.rows.map((r) => (
          <div key={r.label} className="px-4 py-3">
            <dt className="text-sm text-muted">{r.label}</dt>
            <dd className="font-mono text-sm font-semibold break-all">{r.value}</dd>
            <dd className="text-sm text-muted">{r.note}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function readText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

function DataCard() {
  const d = S.settings.data;
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const [file, setFile] = useState<unknown>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);

  const exportMut = useMutation({
    mutationFn: () => api.export(),
    onSuccess: (data) => {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = d.exportFile;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast({ title: d.exportDone });
    },
  });

  const dryRun = useMutation({
    mutationFn: (payload: unknown) => api.importFile(payload, true),
    onSuccess: setPreview,
  });
  const apply = useMutation({
    mutationFn: () => api.importFile(file, false),
    onSuccess: async () => {
      await invalidate();
      toast({ title: d.applied });
      setPreview(null);
      setFile(null);
    },
  });

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const f = event.target.files?.[0];
    setPreview(null);
    setFileError(null);
    if (!f) return;
    try {
      const parsed: unknown = JSON.parse(await readText(f));
      setFile(parsed);
      dryRun.mutate(parsed);
    } catch {
      setFile(null);
      setFileError(d.importInvalid);
    }
    event.target.value = "";
  }

  const unavailable = (exportMut.error && isUnavailable(exportMut.error)) || (dryRun.error && isUnavailable(dryRun.error));

  return (
    <Card className="space-y-4 p-5 sm:p-6">
      <div>
        <h2 className="text-2xl">{d.title}</h2>
        <p className="text-sm text-muted">{d.help}</p>
      </div>
      <div className="flex flex-wrap gap-3">
        <Button loading={exportMut.isPending} icon={<Download aria-hidden className="size-4" />} onClick={() => exportMut.mutate()}>{exportMut.isPending ? d.exporting : d.export}</Button>
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-line-strong bg-surface px-4 text-sm font-semibold hover:bg-surface-2 focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-(--focus)">
          <Upload aria-hidden className="size-4" />
          {d.importLabel}
          <input type="file" accept="application/json,.json" className="sr-only" onChange={onFile} />
        </label>
      </div>
      <p className="text-sm text-muted">{d.importHint}</p>
      {unavailable ? <FeatureUnavailable><p className="mt-1 font-semibold">{d.unavailableTitle}</p></FeatureUnavailable> : null}
      {fileError ? <Callout tone="bad" urgent>{fileError}</Callout> : null}
      {(exportMut.error && !isUnavailable(exportMut.error)) ? <ErrorMessage error={exportMut.error} /> : null}
      {(dryRun.error && !isUnavailable(dryRun.error)) ? <ErrorMessage error={dryRun.error} /> : null}
      {dryRun.isPending ? <Skeleton className="h-16" /> : null}
      {preview ? (
        <div className="space-y-3 rounded-2xl border border-line bg-surface-2/50 p-4" aria-live="polite">
          <h3 className="text-xl">{d.previewTitle}</h3>
          <p className="text-sm font-semibold">{d.creates(preview.creates.length)} · {d.updates(preview.updates.length)} · {d.conflicts(preview.conflicts.length)}</p>
          {preview.creates.length + preview.updates.length === 0 ? <p className="text-sm text-muted">{d.nothing}</p> : null}
          <ul className="font-mono text-sm break-all">
            {preview.creates.map((h) => <li key={`c-${h}`}>+ {h}</li>)}
            {preview.updates.map((h) => <li key={`u-${h}`}>~ {h}</li>)}
          </ul>
          {preview.conflicts.length > 0 ? (
            <Callout tone="warn" title={d.conflictsTitle}>
              <ul className="space-y-0.5">{preview.conflicts.map((c) => <li key={c.hostname}><span className="font-mono">{c.hostname}</span>: {c.reason}</li>)}</ul>
            </Callout>
          ) : null}
          {apply.error ? <ErrorMessage error={apply.error} /> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={apply.isPending} disabled={preview.creates.length + preview.updates.length === 0} onClick={() => apply.mutate()}>{d.apply}</Button>
            <Button onClick={() => { setPreview(null); setFile(null); }}>{d.cancel}</Button>
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function AccountCard() {
  const a = S.settings.account;
  const auth = useAuth();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const out = useMutation({
    mutationFn: () => api.auth.logoutAll(),
    onSuccess: () => auth.loggedOut(),
    onError: () => toast({ tone: "bad", title: a.logoutAllFailed }),
  });
  return (
    <Card className="space-y-3 p-5 sm:p-6">
      <h2 className="text-2xl">{a.title}</h2>
      <p className="text-sm text-muted">{a.logoutAllHelp}</p>
      <Button icon={<LogOut aria-hidden className="size-4" />} onClick={() => setConfirm(true)}>{a.logoutAll}</Button>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={a.logoutAllConfirmTitle}
        footer={<><Button onClick={() => setConfirm(false)}>{S.common.cancel}</Button><Button variant="danger" loading={out.isPending} onClick={() => out.mutate()}>{a.logoutAllConfirm}</Button></>}
      >
        <p className="text-sm">{a.logoutAllConfirmBody}</p>
      </Dialog>
    </Card>
  );
}


