import { WORKER_SECRET_MAX_BYTES, parseClientIpSecretsImport, type ClientIpConfigDto, type ClientIpImportResponse, type ClientIpListResponse } from "@convex-relay/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, RotateCw, Upload } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { ApiError, hasCode } from "../../api/client";
import { ERR } from "../../api/codes";
import { api } from "../../api/endpoints";
import { qk } from "../../api/queries";
import { isWeakSecret } from "../../lib/clientIp";
import { timeAgo } from "../../lib/time";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyButton } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Field, Input, Pill, Textarea } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

const T = S.clientIp;

/** Every write answers with the whole state: put it in the cache (no refetch) and refresh the activity log. */
export function useStoreClientIp() {
  const qc = useQueryClient();
  return (state: ClientIpListResponse) => {
    qc.setQueryData(qk.clientIp, state);
    void qc.invalidateQueries({ queryKey: ["audit"] });
  };
}

/** Renders `a \`code\` b` with the backticked part as <code>. */
function WithCode({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, i) => (i % 2 === 1 ? <code key={i} className="rounded bg-canvas px-1 font-mono text-[0.85em] break-words">{part}</code> : <span key={i}>{part}</span>))}
    </>
  );
}

/** The combined value with the secrets masked, for showing on screen. Copy always copies the real value. */
function maskSecrets(json: string): string {
  try {
    const value = JSON.parse(json) as Record<string, { secret: string; paths: string[] }>;
    return JSON.stringify(Object.fromEntries(Object.entries(value).map(([host, e]) => [host, { ...e, secret: "••••••••" }])));
  } catch {
    return json;
  }
}

/** Show/hide toggle shared by the secret field and the combined line. */
function RevealButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  return (
    <Button size="sm" aria-pressed={shown} aria-label={shown ? T.hideAria : T.showAria} icon={shown ? <EyeOff aria-hidden className="size-4" /> : <Eye aria-hidden className="size-4" />} onClick={onToggle}>
      {shown ? T.hide : T.show}
    </Button>
  );
}

/** The hosts in a combined line (no secrets), for the confirm text. */
function hostsOf(json: string): string[] {
  try {
    return Object.keys(JSON.parse(json) as Record<string, unknown>);
  } catch {
    return [];
  }
}

/**
 * Confirm before "Apply to relay". It sends the `version` of the line it was opened with, so a line that changed in the
 * meantime is refused by the server instead of being applied unseen; the window then asks to be closed and reopened.
 */
export function ApplyRelayDialog({ version, hosts, onClose, onApplied }: { version: string; hosts: string[]; onClose: () => void; onApplied: () => void }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const qc = useQueryClient();
  const A = T.apply;
  const apply = useMutation({
    mutationFn: () => api.clientIp.applyRelay(version),
    onSuccess: (next) => {
      store(next);
      toast({ title: A.toast, description: A.toastBody });
      onApplied();
      onClose();
    },
    // Whatever went wrong, show what the server has now.
    onError: () => void qc.invalidateQueries({ queryKey: qk.clientIp }),
  });
  const changed = hasCode(apply.error, ERR.clientIpChanged);
  const known = apply.error instanceof ApiError ? A.errors[apply.error.code] : undefined;
  return (
    <Dialog
      open
      onClose={onClose}
      title={A.title}
      footer={
        <>
          <Button onClick={onClose} disabled={apply.isPending}>{S.common.cancel}</Button>
          <Button variant="primary" loading={apply.isPending} disabled={changed} onClick={() => apply.mutate()} data-autofocus>{A.confirm}</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>{A.body(hosts.length, hosts.join(", "))}</p>
        <p className="text-muted">{A.restart}</p>
        {changed ? (
          <Callout tone="warn" urgent>{A.changed}</Callout>
        ) : known ? (
          <Callout tone="bad" urgent>{known}</Callout>
        ) : apply.error ? (
          <ErrorMessage error={apply.error} />
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * The full CLIENT_IP_SECRETS value built from every saved entry, one line, with Copy, "Apply to relay" (the admin writes
 * the relay secret through Cloudflare) and the "changed since you last updated the relay" state. Pasting it by hand and
 * pressing "I've updated the relay secret" stays as the fallback.
 */
export function CombinedJson({ state, headingLevel = "h4" }: { state: ClientIpListResponse; headingLevel?: "h3" | "h4" }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const qc = useQueryClient();
  const [shown, setShown] = useState(false);
  const [applying, setApplying] = useState<{ version: string; hosts: string[] } | null>(null);
  const { combined, pending, applied } = state;
  const mark = useMutation({
    mutationFn: () => api.clientIp.markApplied(combined.version),
    onSuccess: (next) => {
      store(next);
      toast({ title: T.combined.markedToast });
    },
    onError: (e) => {
      if (hasCode(e, ERR.clientIpChanged)) void qc.invalidateQueries({ queryKey: qk.clientIp });
    },
  });
  const Heading = headingLevel;
  const labelId = useId();
  const nothing = combined.entries === 0 && !pending;

  return (
    <section aria-label={T.combined.title} className="space-y-3 rounded-2xl border border-line bg-surface-2/60 p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <Heading className="font-semibold">{T.combined.title}</Heading>
        <Pill tone="neutral">{T.combined.count(combined.entries)}</Pill>
        {pending ? <Pill tone="warn">{T.relayUpdateNeeded}</Pill> : null}
      </div>
      {nothing ? (
        <p className="text-sm text-muted">{T.combined.empty}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold" id={labelId}>{T.combined.label}</p>
            <div className="flex flex-wrap gap-2">
              {combined.entries > 0 ? <RevealButton shown={shown} onToggle={() => setShown((v) => !v)} /> : null}
              <CopyButton text={combined.json} ariaLabel={T.combined.copyAria} />
              {combined.entries > 0 ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={combined.skipped.length > 0 || combined.bytes > WORKER_SECRET_MAX_BYTES}
                  onClick={() => setApplying({ version: combined.version, hosts: hostsOf(combined.json) })}
                >
                  {T.apply.button}
                </Button>
              ) : null}
            </div>
          </div>
          <pre
            className="max-h-48 overflow-auto rounded-lg bg-canvas px-3 py-2 font-mono text-sm break-all whitespace-pre-wrap"
            tabIndex={0}
            aria-labelledby={labelId}
            data-testid="client-ip-combined"
          >
            {shown ? combined.json : maskSecrets(combined.json)}
          </pre>
          <p className="text-sm"><WithCode text={T.combined.instruction} /></p>
          {combined.bytes > WORKER_SECRET_MAX_BYTES ? <Callout tone="warn">{T.combined.tooBig(combined.bytes)}</Callout> : null}
          {combined.skipped.length > 0 ? <Callout tone="bad">{T.combined.skipped(combined.skipped.join(", "))}</Callout> : null}
          {combined.entries === 0 && pending ? <Callout tone="info">{T.combined.emptyApplied}</Callout> : null}
          {pending ? (
            <Callout
              tone="warn"
              title={applied.version === null ? T.combined.pendingNever : T.combined.pending}
              actions={<Button size="sm" variant="primary" loading={mark.isPending} onClick={() => mark.mutate()}>{T.combined.markApplied}</Button>}
            >
              {hasCode(mark.error, ERR.clientIpChanged) ? T.combined.changedSinceCopy : null}
            </Callout>
          ) : (
            <p className="text-sm text-ok" role="status">{T.combined.upToDate(timeAgo(applied.at))}</p>
          )}
          {mark.error && !hasCode(mark.error, ERR.clientIpChanged) ? <ErrorMessage error={mark.error} /> : null}
        </>
      )}
      {applying ? <ApplyRelayDialog version={applying.version} hosts={applying.hosts} onClose={() => setApplying(null)} onApplied={() => mark.reset()} /> : null}
    </section>
  );
}

/** The saved secret: read-only, hidden until shown, with Copy and Rotate. It is never edited. */
export function SecretField({ config, onRotate }: { config: ClientIpConfigDto; onRotate: () => void }) {
  const [shown, setShown] = useState(false);
  const secret = config.secret;
  return (
    <Field label={T.secretLabel} hint={secret === null ? undefined : T.secretHint(timeAgo(config.secretSetAt))} error={secret === null ? T.secretUnreadable : undefined}>
      {(p) => (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            <Input
              {...p}
              readOnly
              type={shown ? "text" : "password"}
              value={secret ?? ""}
              autoComplete="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              className="min-w-0 flex-1 basis-56 font-mono text-sm"
            />
            {secret !== null ? <RevealButton shown={shown} onToggle={() => setShown((v) => !v)} /> : null}
            {secret !== null ? <CopyButton size="md" text={secret} label={T.copySecret} ariaLabel={T.copySecret} /> : null}
            <Button icon={<RotateCw aria-hidden className="size-4" />} onClick={onRotate}>{T.rotate}</Button>
          </div>
          {secret !== null && isWeakSecret(secret) ? <p className="text-sm text-warn">{T.weakSecret}</p> : null}
        </div>
      )}
    </Field>
  );
}

/** Confirm before rotating: both the Convex env var and the relay secret have to get the new value. */
export function RotateDialog({ config, onClose, onRotated }: { config: ClientIpConfigDto; onClose: () => void; onRotated?: () => void }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const qc = useQueryClient();
  const rotate = useMutation({
    mutationFn: () => api.clientIp.rotate(config.id, { expectedUpdatedAt: config.updatedAt }),
    onSuccess: (next) => {
      store(next);
      toast({ title: T.rotatedToast, description: T.rotatedToastBody });
      onClose();
      onRotated?.();
    },
    onError: () => void qc.invalidateQueries({ queryKey: qk.clientIp }),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={T.rotateTitle}
      description={config.siteHost}
      footer={
        <>
          <Button onClick={onClose} disabled={rotate.isPending}>{S.common.cancel}</Button>
          <Button variant="danger" loading={rotate.isPending} onClick={() => rotate.mutate()} data-autofocus>{T.rotateConfirm}</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>{T.rotateBody}</p>
        <ol className="list-decimal space-y-1.5 pl-5 marker:font-semibold marker:text-primary">
          {T.rotateSteps.map((s) => <li key={s}>{s}</li>)}
        </ol>
        {rotate.error ? <ErrorMessage error={rotate.error} /> : null}
      </div>
    </Dialog>
  );
}

export function RemoveClientIpDialog({ config, onClose }: { config: ClientIpConfigDto; onClose: () => void }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const remove = useMutation({
    mutationFn: () => api.clientIp.remove(config.id),
    onSuccess: (next) => {
      store(next);
      toast({ title: T.remove.removedToast, description: T.savedToastBody });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={T.remove.title(config.siteHost)}
      footer={
        <>
          <Button onClick={onClose} disabled={remove.isPending}>{S.common.cancel}</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()} data-autofocus>{T.remove.confirm}</Button>
        </>
      }
    >
      <p className="text-sm">{T.remove.body}</p>
      {remove.error ? <ErrorMessage error={remove.error} /> : null}
    </Dialog>
  );
}

/** One-time import of the CLIENT_IP_SECRETS line that is live on the relay. Checked here first with the server's rules. */
export function ImportDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const [text, setText] = useState("");
  const [result, setResult] = useState<ClientIpImportResponse | null>(null);
  const check = text.trim() === "" ? null : parseClientIpSecretsImport(text);
  const run = useMutation({
    mutationFn: () => api.clientIp.importJson(text.trim()),
    onSuccess: (answer) => {
      store(answer.state);
      setResult(answer);
      setText("");
      toast({ title: T.import.done });
    },
  });
  const I = T.import;
  let body: ReactNode;
  if (result) {
    body = (
      <div className="space-y-3 text-sm">
        <p className="font-semibold">{I.resultTitle}</p>
        <ul className="space-y-1.5">
          {result.results.map((r) => (
            <li key={r.siteHost} className="flex flex-wrap items-center gap-2">
              <Pill tone={r.status === "unchanged" ? "neutral" : "ok"}>{I.status[r.status]}</Pill>
              <span className="font-mono break-all">{r.siteHost}</span>
              <span className="text-muted">{r.appName ? I.linked(r.appName) : I.notLinked}</span>
            </li>
          ))}
        </ul>
        {result.markedApplied ? <Callout tone="ok">{I.markedApplied}</Callout> : null}
      </div>
    );
  } else {
    body = (
      <div className="space-y-3 text-sm">
        <p>{I.intro}</p>
        <Field label={I.label} hint={I.hint} error={check && !check.ok ? check.message : undefined}>
          {(p) => (
            <Textarea
              {...p}
              rows={5}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-sm"
              placeholder={I.placeholder}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          )}
        </Field>
        {check?.ok ? <p className="text-ok" role="status">{I.valid(check.entries.length)}</p> : null}
        {run.error ? <ErrorMessage error={run.error} /> : null}
      </div>
    );
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={I.title}
      size="wide"
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>{I.close}</Button>
        ) : (
          <>
            <Button onClick={onClose} disabled={run.isPending}>{S.common.cancel}</Button>
            <Button variant="primary" icon={<Upload aria-hidden className="size-4" />} loading={run.isPending} disabled={!check?.ok} onClick={() => run.mutate()}>{I.submit}</Button>
          </>
        )
      }
    >
      {body}
    </Dialog>
  );
}
