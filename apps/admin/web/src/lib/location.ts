import { useCallback, useEffect, useState } from "react";
import { readPref, writePref } from "./storage";

export const SECTIONS = ["routes", "domains", "activity", "settings"] as const;
export type Section = (typeof SECTIONS)[number];

export type Overlay =
  | { type: "add"; domainId?: string }
  | { type: "route"; id: string }
  | { type: "guide"; routeId: string }
  | null;

/**
 * Deep links live in the hash so the dashboard stays one page:
 *   #routes #domains #activity #settings   -> which section is showing
 *   #add                                   -> add-an-app drawer
 *   #route/<id>                            -> route detail drawer
 *   #guide/<routeId>                       -> external-domain setup guide
 */
export function parseHash(hash: string): { section: Section | null; overlay: Overlay } {
  const value = decodeURIComponent(hash.replace(/^#\/?/, ""));
  if ((SECTIONS as readonly string[]).includes(value)) return { section: value as Section, overlay: null };
  const [head, ...rest] = value.split("/");
  const id = rest.join("/");
  if (head === "add") return { section: null, overlay: id ? { type: "add", domainId: id } : { type: "add" } };
  if (head === "route" && id) return { section: null, overlay: { type: "route", id } };
  if (head === "guide" && id) return { section: null, overlay: { type: "guide", routeId: id } };
  return { section: null, overlay: null };
}

export function overlayHash(overlay: NonNullable<Overlay>): string {
  if (overlay.type === "add") return overlay.domainId ? `#add/${encodeURIComponent(overlay.domainId)}` : "#add";
  if (overlay.type === "route") return `#route/${encodeURIComponent(overlay.id)}`;
  return `#guide/${encodeURIComponent(overlay.routeId)}`;
}

function initialSection(): Section {
  const fromHash = parseHash(window.location.hash).section;
  if (fromHash) return fromHash;
  const saved = readPref<string>("section", "routes");
  return (SECTIONS as readonly string[]).includes(saved) ? (saved as Section) : "routes";
}

export interface LocationApi {
  section: Section;
  overlay: Overlay;
  goSection: (section: Section) => void;
  open: (overlay: NonNullable<Overlay>) => void;
  close: () => void;
}

export function useLocationState(): LocationApi {
  const [section, setSection] = useState<Section>(initialSection);
  const [overlay, setOverlay] = useState<Overlay>(() => parseHash(window.location.hash).overlay);

  useEffect(() => {
    const onHash = () => {
      const parsed = parseHash(window.location.hash);
      if (parsed.section) {
        setSection(parsed.section);
        writePref("section", parsed.section);
      }
      setOverlay(parsed.overlay);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const goSection = useCallback((next: Section) => {
    window.location.hash = `#${next}`;
  }, []);
  const open = useCallback((next: NonNullable<Overlay>) => {
    window.location.hash = overlayHash(next);
  }, []);
  const close = useCallback(() => {
    window.location.hash = `#${section}`;
  }, [section]);

  return { section, overlay, goSection, open, close };
}

