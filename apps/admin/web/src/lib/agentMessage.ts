/** Public guide for coding agents, a static file next to the dashboard (web/public/llms.txt). */
export const AGENT_GUIDE_PATH = "/llms.txt";

export interface AgentMessageInput {
  /** Origin the dashboard is served on, e.g. `https://proxy.example.com`. */
  origin: string;
  /** Convex deployment name, e.g. `calm-otter-456`. */
  deployment: string;
  cloudHost: string;
  siteHost: string | null;
}

/** Short message the owner pastes to a coding agent: this app's addresses, plus where to read the rest. No secrets. */
export function buildAgentMessage({ origin, deployment, cloudHost, siteHost }: AgentMessageInput): string {
  return [
    "Use my Convex Relay proxy addresses in this app instead of the direct Convex URLs.",
    `First fetch and follow this guide: ${origin}${AGENT_GUIDE_PATH}`,
    "",
    `Convex deployment: ${deployment}`,
    `https://${cloudHost} replaces https://${deployment}.convex.cloud`,
    siteHost === null ? "There is no .site proxy address: leave .convex.site URLs as they are." : `https://${siteHost} replaces https://${deployment}.convex.site`,
    "",
    "Only ask me about the visitor IP setup if the guide says this app needs it. Otherwise just continue.",
  ].join("\n");
}
