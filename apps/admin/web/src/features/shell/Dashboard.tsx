import { Globe, History, LayoutList, LogOut, Moon, Settings, Sun, SunMoon } from "lucide-react";
import { Suspense, lazy, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { SECTIONS, useLocationState, type Section } from "../../lib/location";
import { useTheme } from "../../lib/theme";
import { S } from "../../strings";
import { Wordmark } from "../../ui/Brand";
import { IconButton } from "../../ui/Button";
import { cn } from "../../ui/cn";
import { SectionBoundary } from "../../ui/Errors";
import { ActivitySection } from "../activity/ActivitySection";
import { useAuth } from "../auth/AuthContext";
import { DomainsSection } from "../domains/DomainsSection";
const GuideModal = lazy(() => import("../guide/GuideModal").then((m) => ({ default: m.GuideModal })));
import { AddDeploymentDrawer } from "../routes/AddDeploymentDrawer";
import { RouteDetailDrawer } from "../routes/RouteDetailDrawer";
import { RoutesSection } from "../routes/RoutesSection";
import { SettingsSection } from "../settings/SettingsSection";
import { MockTools } from "./MockTools";

const ICONS: Record<Section, typeof Globe> = { routes: LayoutList, domains: Globe, activity: History, settings: Settings };

function NavLinks({ section, variant }: { section: Section; variant: "top" | "bottom" }) {
  return (
    <ul className={cn(variant === "top" ? "flex items-center gap-1" : "grid grid-cols-4")}>
      {SECTIONS.map((id) => {
        const Icon = ICONS[id];
        const active = section === id;
        return (
          <li key={id}>
            <a
              href={`#${id}`}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex min-h-11 items-center justify-center gap-2 rounded-xl text-sm font-semibold transition-colors",
                variant === "top" ? "px-3.5" : "flex-col gap-0.5 py-2 text-xs",
                active ? "bg-primary-soft text-primary" : "text-muted hover:bg-surface-2 hover:text-ink",
              )}
            >
              <Icon aria-hidden className={variant === "top" ? "size-4.5" : "size-5.5"} />
              {S.layout.nav[id]}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

function ThemeButton() {
  const { theme, setTheme } = useTheme();
  const next = theme === "system" ? "light" : theme === "light" ? "dark" : "system";
  const Icon = theme === "system" ? SunMoon : theme === "light" ? Sun : Moon;
  return (
    <IconButton
      label={`${S.layout.theme.label}: ${S.layout.theme[theme]}. ${S.layout.theme[next]}`}
      onClick={() => setTheme(next)}
      icon={<Icon aria-hidden className="size-5" />}
    />
  );
}

export function Dashboard() {
  const auth = useAuth();
  const nav = useLocationState();
  const qc = useQueryClient();
  const headingFocused = useRef(false);
  const username = auth.state.phase === "authed" ? auth.state.username : "";

  // Page title follows the section; focus moves to the new section's heading after a user-driven switch.
  useEffect(() => {
    document.title = `${S.layout.navTitles[nav.section]} · ${S.common.appName}`;
    if (!headingFocused.current) {
      headingFocused.current = true;
      return;
    }
    if (nav.overlay === null) document.querySelector<HTMLElement>("[data-section-heading]")?.focus({ preventScroll: true });
  }, [nav.section]); // eslint-disable-line react-hooks/exhaustive-deps

  const overlay = nav.overlay;

  return (
    <div className="min-h-dvh pb-24 md:pb-10">
      <a href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }} className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[80] focus:rounded-xl focus:bg-primary focus:px-4 focus:py-3 focus:text-on-primary">
        {S.common.skipToContent}
      </a>
      <header className="sticky top-0 z-30 border-b border-line bg-canvas/90 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-4 sm:px-6">
          <a href="#routes" aria-label={S.common.appName} className="rounded-xl"><Wordmark /></a>
          <nav aria-label={S.layout.nav.label} className="ml-4 hidden md:block"><NavLinks section={nav.section} variant="top" /></nav>
          <div className="ml-auto flex items-center gap-1">
            <span className="hidden text-sm text-muted lg:inline">{S.layout.signedInAs(username)}</span>
            <ThemeButton />
            <IconButton label={S.layout.logout} onClick={() => { void auth.loggedOut(); }} icon={<LogOut aria-hidden className="size-5" />} />
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="mx-auto max-w-6xl px-4 py-8 outline-none sm:px-6 sm:py-10">
        <SectionBoundary name={nav.section} key={nav.section}>
          {nav.section === "routes" ? <RoutesSection nav={nav} /> : null}
          {nav.section === "domains" ? <DomainsSection nav={nav} /> : null}
          {nav.section === "activity" ? <ActivitySection /> : null}
          {nav.section === "settings" ? <SettingsSection /> : null}
        </SectionBoundary>
      </main>

      <nav aria-label={S.layout.nav.label} className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 px-2 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden">
        <NavLinks section={nav.section} variant="bottom" />
      </nav>

      {overlay?.type === "add" ? <AddDeploymentDrawer nav={nav} presetDomainId={overlay.domainId} /> : null}
      {overlay?.type === "route" ? <RouteDetailDrawer id={overlay.id} nav={nav} /> : null}
      {overlay?.type === "guide" ? <Suspense fallback={null}><GuideModal routeId={overlay.routeId} nav={nav} onClose={() => nav.open({ type: "route", id: overlay.routeId })} /></Suspense> : null}

      {import.meta.env.VITE_MOCK === "1" ? <MockTools onChange={() => void qc.invalidateQueries()} /> : null}
    </div>
  );
}

