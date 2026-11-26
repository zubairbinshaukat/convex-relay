import { useMutation } from "@tanstack/react-query";
import { Download, Upload } from "lucide-react";
import { useState, type ChangeEvent } from "react";
import { isUnavailable } from "../../api/client";
import { api } from "../../api/endpoints";
import { useInvalidateRoutes } from "../../api/queries";
import { applyImport, type ImportOutcome } from "../../api/loaders";
import type { ImportDryRunResponse, ImportItem } from "../../api/types";
import { S } from "../../strings";
import { Button } from "../../ui/Button";
import { ErrorMessage, FeatureUnavailable } from "../../ui/Errors";
import { Callout, Card, Skeleton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";

function readText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

/**
 * Export and import (PRD 4.2, E17). Import is always previewed first (`?dryRun=1`). Applying works through the
 * document in batches: the server does a few hostnames per call (free-plan request limit) and returns
 * `nextCursor` until it is done, so the loop below simply keeps calling with the cursor it was given.
 */
export function DataCard() {
  const d = S.settings.data;
  const toast = useToast();
  const invalidate = useInvalidateRoutes();
  const [file, setFile] = useState<unknown>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [plan, setPlan] = useState<ImportDryRunResponse | null>(null);
  const [applied, setApplied] = useState<ImportOutcome | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const exportMut = useMutation({
    mutationFn: () => api.transfer.export(),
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
    mutationFn: async (payload: unknown) => {
      const answer = await api.transfer.import(payload, { dryRun: true });
      if (!answer.dryRun) throw new Error("unexpected import answer");
      return answer;
    },
    onSuccess: setPlan,
  });

  const apply = useMutation({
    mutationFn: () => applyImport(file, (done, total) => setProgress({ done, total })),
    onSuccess: (result) => {
      setApplied(result);
      setPlan(null);
      setFile(null);
      toast({ title: d.applied });
    },
    onSettled: async () => {
      setProgress(null);
      await invalidate();
    },
  });

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const f = event.target.files?.[0];
    setPlan(null);
    setApplied(null);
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
  const partial = apply.error ? (apply.error as { outcome?: ImportOutcome }).outcome : undefined;
  const actionable = plan ? plan.plan.creates.length + plan.plan.updates.length : 0;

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
      {plan ? (
        <div className="space-y-3 rounded-2xl border border-line bg-surface-2/50 p-4" aria-live="polite">
          <h3 className="text-xl">{d.previewTitle}</h3>
          <p className="text-sm font-semibold">{d.creates(plan.plan.creates.length)} · {d.updates(plan.plan.updates.length)} · {d.conflicts(plan.plan.conflicts.length)}</p>
          {actionable === 0 ? <p className="text-sm text-muted">{d.nothing}</p> : null}
          <ul className="font-mono text-sm break-all">
            {plan.plan.creates.map((i) => <li key={`c-${i.index}`}>+ {i.hostname}</li>)}
            {plan.plan.updates.map((i) => <li key={`u-${i.index}`}>~ {i.hostname}{i.changes.length > 0 ? ` (${i.changes.join(", ")})` : ""}</li>)}
          </ul>
          {plan.plan.conflicts.length > 0 ? (
            <Callout tone="warn" title={d.conflictsTitle}>
              <ul className="space-y-0.5">{plan.plan.conflicts.map((c: ImportItem) => <li key={c.index}><span className="font-mono">{c.hostname}</span>: {c.message ?? c.code}</li>)}</ul>
            </Callout>
          ) : null}
          {plan.nextCursor !== null ? <Callout tone="info">{d.partialCheck(plan.checkedThrough, plan.total)}</Callout> : null}
          {plan.warnings.map((w) => <Callout key={`${w.code}-${w.message}`} tone="warn">{w.message}</Callout>)}
          {apply.error && !partial ? <ErrorMessage error={apply.error} /> : null}
          {progress ? <p className="text-sm text-muted">{d.progress(progress.done, progress.total)}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={apply.isPending} disabled={actionable === 0} onClick={() => apply.mutate()}>{d.apply}</Button>
            <Button onClick={() => { setPlan(null); setFile(null); }}>{d.cancel}</Button>
          </div>
        </div>
      ) : null}
      {partial ? (
        <Callout tone="bad" urgent title={d.stoppedTitle}>
          <p>{d.stoppedBody}</p>
          <ErrorMessage error={apply.error} />
        </Callout>
      ) : null}
      {applied ? (
        <div className="space-y-2 rounded-2xl border border-line bg-surface-2/50 p-4" aria-live="polite">
          <h3 className="text-xl">{d.resultTitle}</h3>
          <p className="text-sm font-semibold">{d.resultCounts(applied.counts)}</p>
          {applied.problems.length > 0 ? (
            <Callout tone="warn" title={d.problemsTitle}>
              <ul className="space-y-0.5">{applied.problems.map((r) => <li key={r.index}><span className="font-mono">{r.hostname}</span>: {r.message ?? r.code}</li>)}</ul>
            </Callout>
          ) : null}
          {applied.stoppedAt !== null ? <Callout tone="info">{d.stoppedBody}</Callout> : null}
        </div>
      ) : null}
    </Card>
  );
}
