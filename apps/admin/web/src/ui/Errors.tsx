import { CloudOff, RefreshCw, TriangleAlert } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { ApiError, isRateLimited, isUnavailable } from "../api/client";
import { ERR } from "../api/codes";
import { S } from "../strings";
import { Button } from "./Button";
import { Callout, EmptyState } from "./primitives";

/** Turns any error into "what happened, why, what to do" using the API's own message and hint. */
export function ErrorMessage({ error, onRetry, title }: { error: unknown; onRetry?: () => void; title?: string }) {
  if (isUnavailable(error)) {
    return <FeatureUnavailable />;
  }
  const api = error instanceof ApiError ? error : null;
  const message = api?.message ?? S.common.somethingWrong;
  const hint = isRateLimited(api) ? S.common.rateLimited(api?.retryAfter ?? null) : (api?.hint ?? S.common.tryAgainHint);
  // The admin runs but has no Cloudflare token or account id yet (fresh install, local development): say so plainly.
  const notConfigured = api?.code === ERR.serverMisconfigured;
  const heading = notConfigured ? S.common.notConfiguredTitle : (title ?? message);
  return (
    <Callout
      tone={notConfigured ? "warn" : "bad"}
      urgent
      title={heading}
      actions={onRetry ? <Button size="sm" icon={<RefreshCw aria-hidden className="size-4" />} onClick={onRetry}>{S.common.retry}</Button> : undefined}
    >
      {heading !== message ? <p>{message}</p> : null}
      <p>{hint}</p>
    </Callout>
  );
}

/** Shown when the API answers 404 `not_found` for a feature that ships in a later version. */
export function FeatureUnavailable({ children }: { children?: ReactNode }) {
  return (
    <Callout tone="info" title={S.common.notAvailableTitle}>
      <p>{S.common.notAvailableBody}</p>
      {children}
    </Callout>
  );
}

/** One boundary per section, so a rendering bug in Activity never takes the Routes list down with it. */
export class SectionBoundary extends Component<{ children: ReactNode; name: string }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    // Log the type only; component stacks can contain user-entered text.
    console.error(`section_crashed:${this.props.name}`, error instanceof Error ? error.name : "unknown", info.componentStack ? "stack" : "");
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <EmptyState
        icon={<TriangleAlert aria-hidden className="size-7" />}
        title={S.common.somethingWrong}
        body={S.common.somethingWrongBody}
        action={<Button onClick={() => this.setState({ failed: false })} icon={<RefreshCw aria-hidden className="size-4" />}>{S.common.retry}</Button>}
      />
    );
  }
}

export function OfflineIcon() {
  return <CloudOff aria-hidden className="size-5" />;
}
