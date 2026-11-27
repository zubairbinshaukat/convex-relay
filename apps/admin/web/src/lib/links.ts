/**
 * Where the project's README lives. The dashboard does not know the repository of the person who deployed it, so
 * the link is optional: set `VITE_README_URL` at build time (for example the GitHub page of your fork) and the
 * setup checklist links each open step to its README section. Without it the section name is shown as plain text.
 */
export function readmeUrl(anchor: string): string | null {
  const base = (import.meta.env["VITE_README_URL"] as string | undefined)?.trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== "https:") return null;
    url.hash = anchor;
    return url.toString();
  } catch {
    return null;
  }
}
