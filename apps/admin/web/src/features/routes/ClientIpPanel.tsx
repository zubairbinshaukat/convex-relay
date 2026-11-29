import type { ClientIpConfigDto, ClientIpListResponse } from "@convex-relay/shared";
import { useMutation } from "@tanstack/react-query";
import { Bot, KeyRound, MapPin, Save } from "lucide-react";
import { useState } from "react";
import { isConflict } from "../../api/client";
import { api } from "../../api/endpoints";
import { useClientIp } from "../../api/queries";
import { buildAgentPrompt, checkSiteHost, configForApp, convexEnvCommand, parsePaths, pathsToText, siteHostFromTarget } from "../../lib/clientIp";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { CopyButton } from "../../ui/Copy";
import { ErrorMessage } from "../../ui/Errors";
import { Callout, Field, Input, Pill, Skeleton, Textarea } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { MoreDetails } from "../../ui/visuals";
import { CombinedJson, RemoveClientIpDialog, RotateDialog, SecretField, useStoreClientIp } from "../clientIp/parts";

const T = S.clientIp;

interface PanelProps {
  /** The app (deployment group) this panel belongs to. */
  group: string;
  target: string;
  siteTarget: string | null;
  relaySiteHosts: string[];
}

/**
 * "Real visitor IP" (relay secret CLIENT_IP_SECRETS). The app's host, paths and secret are saved in this admin; the
 * secret is made on the server (Generate) and only ever replaced (Rotate). The panel also shows the combined value of
 * every app to paste into the relay. Nothing here writes the Worker secret or touches the Convex app.
 */
export function ClientIpPanel({ group, target, siteTarget, relaySiteHosts }: PanelProps) {
  const q = useClientIp();
  const appHost = siteHostFromTarget(siteTarget ?? target);
  const config = q.data ? configForApp(q.data.configs, group, appHost) : null;

  return (
    <section aria-labelledby="client-ip-title" className="space-y-4 rounded-3xl border border-line bg-surface p-4 shadow-card sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="client-ip-title" className="flex items-center gap-2 text-xl"><MapPin aria-hidden className="size-5 text-primary" />{T.title}</h3>
        {config ? <Pill tone="ok">{T.saved}</Pill> : <Pill tone="neutral">{T.optional}</Pill>}
        {config && q.data?.pending ? <Pill tone="warn">{T.relayUpdateNeeded}</Pill> : null}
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

      {q.isLoading ? (
        <div className="space-y-2" aria-busy="true" aria-label={S.common.loading}><Skeleton className="h-11" /><Skeleton className="h-24" /></div>
      ) : q.isError ? (
        <ErrorMessage error={q.error} title={T.loadFailed} onRetry={() => void q.refetch()} />
      ) : q.data ? (
        config ? (
          // `key`: a rotate or another tab's save gives a new version; the draft starts again from what is saved.
          <SavedSetup key={`${config.id}:${config.updatedAt}`} config={config} state={q.data} group={group} relaySiteHosts={relaySiteHosts} />
        ) : (
          <MoreDetails summary={T.setUp} className="bg-canvas">
            <NewSetup group={group} initialHost={appHost ?? ""} relaySiteHosts={relaySiteHosts} />
          </MoreDetails>
        )
      ) : null}
    </section>
  );
}

function hostError(text: string): string | undefined {
  const host = checkSiteHost(text);
  if (host.ok) return undefined;
  if (host.problem === "cloud" && host.suggestion) return T.hostErrors.cloud(host.suggestion);
  return host.problem === "empty" ? T.hostErrors.empty : T.hostErrors.invalid;
}

/** Host and paths fields, shared by the first-time and the saved state. */
function HostAndPaths({ hostText, setHostText, pathsText, setPathsText, showEmpty }: { hostText: string; setHostText: (v: string) => void; pathsText: string; setPathsText: (v: string) => void; showEmpty: boolean }) {
  const { paths, invalid } = parsePaths(pathsText);
  const pathsError = invalid.length > 0 ? T.pathsInvalid(invalid.join(", ")) : showEmpty && paths.length === 0 ? T.pathsEmpty : undefined;
  return (
    <div className="grid gap-4">
      <Field label={T.hostLabel} hint={T.hostHint} error={hostError(hostText)}>
        {(p) => <Input {...p} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono" value={hostText} onChange={(e) => setHostText(e.target.value)} />}
      </Field>
      <Field label={T.pathsLabel} hint={T.pathsHint} error={pathsError}>
        {(p) => <Textarea {...p} rows={3} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono" placeholder={T.pathsPlaceholder} value={pathsText} onChange={(e) => setPathsText(e.target.value)} />}
      </Field>
    </div>
  );
}

function AgentInstructions({ host, paths, relaySiteHosts, primary = true }: { host: string; paths: string[]; relaySiteHosts: string[]; primary?: boolean }) {
  const prompt = buildAgentPrompt({ host, paths, relayHosts: relaySiteHosts });
  return (
    <div className="space-y-2">
      <CopyButton size="md" variant={primary ? "primary" : "secondary"} text={prompt} label={T.agentCopy} ariaLabel={T.agentAria} icon={<Bot aria-hidden className="size-4" />} />
      <p className="text-muted">{T.agentNote}</p>
      <MoreDetails summary={T.agentPreview}>
        <pre className="max-h-80 overflow-auto rounded-lg bg-canvas px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap" tabIndex={0} aria-label={T.agentPreview}>{prompt}</pre>
      </MoreDetails>
    </div>
  );
}

/** Steps before anything is saved. */
function StepsNew() {
  return (
    <div className="space-y-2">
      <h4 className="font-semibold">{T.stepsTitle}</h4>
      <ol className="list-decimal space-y-3 pl-5 marker:font-semibold marker:text-primary">
        <li>{T.steps.agent}</li>
        <li>{T.steps.convexWaiting}</li>
        <li>{T.steps.relay}</li>
        <li>{T.steps.check}</li>
        <li>{T.steps.prod}</li>
      </ol>
    </div>
  );
}

/** The Convex command with the secret masked on screen; Copy copies the real command. */
function ConvexCommand({ secret }: { secret: string }) {
  return (
    <div className="mt-2 rounded-2xl border border-line bg-surface-2/60 p-3.5">
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <p className="text-sm font-semibold">{T.convexCommandLabel}</p>
        <CopyButton text={convexEnvCommand(secret)} ariaLabel={`${S.common.copy}: ${T.convexCommandLabel}`} />
      </div>
      <pre className="overflow-x-auto rounded-lg bg-canvas px-3 py-2 font-mono text-sm break-all whitespace-pre-wrap" tabIndex={0} aria-label={T.convexCommandLabel}>
        {`${convexEnvCommand("x").slice(0, -1)}••••••••`}
      </pre>
    </div>
  );
}

/** No saved entry yet: the owner picks host and paths, then Generate saves them with a new secret. */
function NewSetup({ group, initialHost, relaySiteHosts }: { group: string; initialHost: string; relaySiteHosts: string[] }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const [hostText, setHostText] = useState(initialHost);
  const [pathsText, setPathsText] = useState("");
  const [tried, setTried] = useState(false);
  const host = checkSiteHost(hostText);
  const { paths, invalid } = parsePaths(pathsText);
  const ready = host.ok && paths.length > 0 && invalid.length === 0;
  const create = useMutation({
    mutationFn: () => api.clientIp.create({ siteHost: host.ok ? host.host : "", paths, deploymentGroup: group }),
    onSuccess: (next) => {
      store(next);
      toast({ title: T.savedToast, description: T.savedToastBody });
    },
  });
  return (
    <div className="space-y-5 pt-2">
      <p className="text-muted">{T.notSavedNote}</p>
      {relaySiteHosts.length === 0 ? <p className="rounded-xl bg-warn-bg px-3 py-2 text-ink/90">{T.noSite}</p> : null}
      <HostAndPaths hostText={hostText} setHostText={setHostText} pathsText={pathsText} setPathsText={setPathsText} showEmpty={tried} />
      <div className="space-y-1.5">
        <Button
          variant="primary"
          icon={<KeyRound aria-hidden className="size-4" />}
          loading={create.isPending}
          onClick={() => {
            setTried(true);
            if (ready) create.mutate();
          }}
        >
          {T.generate}
        </Button>
        <p className="text-muted">{T.generateHint}</p>
        {create.error ? <ErrorMessage error={create.error} /> : null}
      </div>
      {host.ok ? <AgentInstructions host={host.host} paths={invalid.length === 0 ? paths : []} relaySiteHosts={relaySiteHosts} primary={false} /> : null}
      <StepsNew />
    </div>
  );
}

/** A saved entry: host and paths can be edited, the secret is read-only (Rotate only), plus the combined line. */
function SavedSetup({ config, state, group, relaySiteHosts }: { config: ClientIpConfigDto; state: ClientIpListResponse; group: string; relaySiteHosts: string[] }) {
  const toast = useToast();
  const store = useStoreClientIp();
  const [hostText, setHostText] = useState(config.siteHost);
  const [pathsText, setPathsText] = useState(pathsToText(config.paths));
  const [rotating, setRotating] = useState(false);
  const [removing, setRemoving] = useState(false);
  const host = checkSiteHost(hostText);
  const { paths, invalid } = parsePaths(pathsText);
  const dirty = (host.ok ? host.host : hostText.trim()) !== config.siteHost || pathsToText(paths) !== pathsToText(config.paths);
  const ready = host.ok && paths.length > 0 && invalid.length === 0;
  const linkHere = config.deploymentGroup !== group;
  const save = useMutation({
    mutationFn: () =>
      api.clientIp.patch(config.id, {
        ...(host.ok && host.host !== config.siteHost ? { siteHost: host.host } : {}),
        ...(pathsToText(paths) !== pathsToText(config.paths) ? { paths } : {}),
        ...(linkHere ? { deploymentGroup: group } : {}),
        expectedUpdatedAt: config.updatedAt,
      }),
    onSuccess: (next) => {
      store(next);
      toast({ title: T.savedToast, description: T.savedToastBody });
    },
  });
  const conflict = isConflict(save.error);

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted">{T.savedNote}</p>
      {relaySiteHosts.length === 0 ? <p className="rounded-xl bg-warn-bg px-3 py-2 text-sm text-ink/90">{T.noSite}</p> : null}
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && (dirty || linkHere)) save.mutate();
        }}
      >
        <HostAndPaths hostText={hostText} setHostText={setHostText} pathsText={pathsText} setPathsText={setPathsText} showEmpty />
        {conflict ? <Callout tone="warn" urgent>{T.conflict}</Callout> : save.error ? <ErrorMessage error={save.error} /> : null}
        <Button type="submit" icon={<Save aria-hidden className="size-4" />} loading={save.isPending} disabled={!ready || (!dirty && !linkHere)}>{T.saveChanges}</Button>
      </form>

      <SecretField config={config} onRotate={() => setRotating(true)} />

      <CombinedJson state={state} headingLevel="h4" />

      <MoreDetails summary={T.manage} className="bg-canvas">
        <div className="space-y-5 pt-2 text-sm">
          <AgentInstructions host={config.siteHost} paths={config.paths} relaySiteHosts={relaySiteHosts} />
          <StepsSaved secret={config.secret} />
          <Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>{T.remove.turnOff}</Button>
        </div>
      </MoreDetails>

      {rotating ? <RotateDialog config={config} onClose={() => setRotating(false)} /> : null}
      {removing ? <RemoveClientIpDialog config={config} onClose={() => setRemoving(false)} /> : null}
    </div>
  );
}

/** Steps for a saved entry (the combined line is shown above, so step 3 points at it). */
function StepsSaved({ secret }: { secret: string | null }) {
  return (
    <div className="space-y-2">
      <h4 className="font-semibold">{T.stepsTitle}</h4>
      <ol className="list-decimal space-y-3 pl-5 marker:font-semibold marker:text-primary">
        <li>{T.steps.agent}</li>
        <li>
          {T.steps.convex}
          {secret ? <ConvexCommand secret={secret} /> : null}
        </li>
        <li>{T.steps.relaySaved}</li>
        <li>{T.steps.check}</li>
        <li>{T.steps.prod}</li>
      </ol>
    </div>
  );
}
