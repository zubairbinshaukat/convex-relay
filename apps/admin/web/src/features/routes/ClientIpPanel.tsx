import { Bot, KeyRound, MapPin } from "lucide-react";
import { useState } from "react";
import { buildAgentPrompt, buildClientIpEntry, checkSecret, checkSiteHost, convexEnvCommand, generateSecret, parsePaths, siteHostFromTarget } from "../../lib/clientIp";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyBlock, CopyButton } from "../../ui/Copy";
import { Field, Input, Pill, Textarea } from "../../ui/primitives";
import { MoreDetails } from "../../ui/visuals";

const T = S.clientIp;

/**
 * "Real visitor IP" (relay secret CLIENT_IP_SECRETS). Read and copy only: nothing here calls the API, writes the Worker
 * secret or touches the Convex app, because many live apps share the one relay Worker. The secret lives in component state
 * only (never in storage) and never goes into the agent instructions.
 */
export function ClientIpPanel({ target, siteTarget, relaySiteHosts }: { target: string; siteTarget: string | null; relaySiteHosts: string[] }) {
  const [hostText, setHostText] = useState(() => siteHostFromTarget(siteTarget ?? target) ?? "");
  const [pathsText, setPathsText] = useState("");
  const [secret, setSecret] = useState("");

  const host = checkSiteHost(hostText);
  const { paths, invalid } = parsePaths(pathsText);
  const secretProblem = checkSecret(secret);
  const secretOk = secretProblem === null;

  const hostError = host.ok
    ? undefined
    : host.problem === "cloud" && host.suggestion
      ? T.hostErrors.cloud(host.suggestion)
      : hostText.trim() === "" || host.problem === "empty"
        ? T.hostErrors.empty
        : T.hostErrors.invalid;
  const secretError = secretProblem === "chars" ? T.secretErrors.chars : secretProblem === "short" ? T.secretErrors.short : undefined;

  const entry = host.ok && paths.length > 0 && invalid.length === 0 && secretOk ? buildClientIpEntry(host.host, secret, paths) : null;
  const prompt = host.ok ? buildAgentPrompt({ host: host.host, paths: invalid.length === 0 ? paths : [], relayHosts: relaySiteHosts }) : null;

  return (
    <section aria-labelledby="client-ip-title" className="space-y-4 rounded-3xl border border-line bg-surface p-4 shadow-card sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="client-ip-title" className="flex items-center gap-2 text-xl"><MapPin aria-hidden className="size-5 text-primary" />{T.title}</h3>
        <Pill tone="neutral">{T.optional}</Pill>
      </div>
      <dl className="space-y-2 text-sm">
        <div>
          <dt className="font-semibold">{T.problemLabel}</dt>
          <dd className="text-muted">{T.problem}</dd>
        </div>
        <div>
          <dt className="font-semibold">{T.fixLabel}</dt>
          <dd className="text-muted">{T.fix}</dd>
        </div>
      </dl>

      <MoreDetails summary={T.setUp} className="bg-canvas">
        <div className="space-y-5 pt-2">
          <p className="text-muted">{T.readOnly}</p>
          {relaySiteHosts.length === 0 ? <p className="rounded-xl bg-warn-bg px-3 py-2 text-ink/90">{T.noSite}</p> : null}

          <div className="grid gap-4">
            <Field label={T.hostLabel} hint={T.hostHint} error={hostError}>
              {(p) => <Input {...p} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono" value={hostText} onChange={(e) => setHostText(e.target.value)} />}
            </Field>
            <Field label={T.pathsLabel} hint={T.pathsHint} error={invalid.length > 0 ? T.pathsInvalid(invalid.join(", ")) : undefined}>
              {(p) => <Textarea {...p} rows={3} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono" placeholder={T.pathsPlaceholder} value={pathsText} onChange={(e) => setPathsText(e.target.value)} />}
            </Field>
            <Field label={T.secretLabel} hint={T.secretHint} error={secretError}>
              {(p) => (
                <div className="flex flex-wrap gap-2">
                  <Input {...p} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} className="min-w-0 flex-1 basis-56 font-mono text-sm" value={secret} onChange={(e) => setSecret(e.target.value.trim())} />
                  <Button icon={<KeyRound aria-hidden className="size-4" />} onClick={() => setSecret(generateSecret())}>{T.generate}</Button>
                  <CopyButton size="md" text={secret} label={T.copySecret} ariaLabel={T.copySecret} disabled={!secretOk} />
                </div>
              )}
            </Field>
          </div>

          {entry ? (
            <CopyBlock label={T.entryLabel} value={entry} hint={T.entryHint} copyAriaLabel={`${S.common.copy}: ${T.entryLabel}`} />
          ) : (
            <p className="rounded-2xl border border-dashed border-line-strong px-3.5 py-3 text-muted" aria-live="polite">{T.entryWaiting}</p>
          )}

          {prompt ? (
            <div className="space-y-2">
              <CopyButton size="md" variant="primary" text={prompt} label={T.agentCopy} ariaLabel={T.agentAria} icon={<Bot aria-hidden className="size-4" />} />
              <p className="text-muted">{T.agentNote}</p>
              <MoreDetails summary={T.agentPreview}>
                <pre className="max-h-80 overflow-auto rounded-lg bg-canvas px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap" tabIndex={0} aria-label={T.agentPreview}>{prompt}</pre>
              </MoreDetails>
            </div>
          ) : null}

          <div className="space-y-2">
            <h4 className="font-semibold">{T.stepsTitle}</h4>
            <ol className="list-decimal space-y-3 pl-5 marker:font-semibold marker:text-primary">
              <li>{T.steps.agent}</li>
              <li>
                {secretOk ? T.steps.convex : T.steps.convexWaiting}
                {secretOk ? <CopyBlock className="mt-2" label={T.convexCommandLabel} value={convexEnvCommand(secret)} copyAriaLabel={`${S.common.copy}: ${T.convexCommandLabel}`} /> : null}
              </li>
              <li>
                {T.steps.relay}
                <CopyBlock className="mt-2" label={T.relayCommandLabel} value="wrangler secret put CLIENT_IP_SECRETS" hint={T.steps.relayTip} />
              </li>
              <li>{T.steps.check}</li>
              <li>{T.steps.prod}</li>
            </ol>
          </div>
        </div>
      </MoreDetails>
    </section>
  );
}
