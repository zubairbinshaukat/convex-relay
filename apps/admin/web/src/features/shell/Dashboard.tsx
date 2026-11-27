import { Globe, History, LayoutGrid, LogOut, Moon, Settings, Sun, SunMoon } from "lucide-react";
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
import { ReminderHost } from "../routes/ReminderDialog";
import { RouteDetailDrawer } from "../routes/RouteDetailDrawer";
import { RoutesSection } from "../routes/RoutesSection";
import { SettingsSection } from "../settings/SettingsSection";
import { MockTools } from "./MockTools";

const ICONS: Record<Section, typeof Globe> = { routes: LayoutGrid, domains: Globe, activity: History, settings: Settings };

/** "side" is the vertical desktop sidebar (768px and up); "bottom" is the phone tab bar. */
function NavLinks({ section, variant }: { section: Section; variant: "side" | "bottom" }) {
  return (
    <ul className={cn(variant === "side" ? "flex flex-col gap-1" : "grid grid-cols-4 gap-1")}>
      {SECTIONS.map((id) => {
        const Icon = ICONS[id];
        const active = section === id;
        return (
          <li key={id}>
            <a
              href={`#${id}`}
              aria-current={active ? "page" : undefined}
              className={cn(
                "group flex min-h-11 items-center rounded-xl text-sm font-semibold transition-colors",
                variant === "side" ? "justify-start gap-3 px-3.5" : "flex-col justify-center gap-0.5 py-1.5 text-xs",
                variant === "side" && (active ? "bg-primary text-on-primary shadow-sm" : "text-muted hover:bg-surface-2 hover:text-ink"),
                variant === "bottom" && (active ? "text-primary" : "text-muted"),
              )}
            >
              <span className={cn(variant === "bottom" && "flex h-7 w-12 items-center justify-center rounded-full transition-colors", variant === "bottom" && active && "bg-primary-soft")}>
                <Icon aria-hidden className="size-5" />
              </span>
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
    <div className="min-h-dvh md:flex">
      <a href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }} className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[80] focus:rounded-xl focus:bg-primary focus:px-4 focus:py-3 focus:text-on-primary">
        {S.common.skipToContent}
      </a>

      {/* Desktop sidebar: fixed to the viewport height, stays put while the page scrolls. */}
      <aside className="sticky top-0 z-30 hidden h-dvh w-60 shrink-0 flex-col gap-7 border-r border-line/80 bg-surface/60 px-3 py-5 backdrop-blur-md md:flex">
        <a href="#routes" aria-label={S.common.appName} className="inline-flex min-h-11 items-center rounded-xl px-2"><Wordmark /></a>
        <nav aria-label={S.layout.nav.label}><NavLinks section={nav.section} variant="side" /></nav>
      </aside>

      <div className="min-w-0 flex-1 pb-28 md:pb-12">
        <header className="sticky top-0 z-30 border-b border-line/80 bg-canvas/85 backdrop-blur-md">
          <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-4 sm:px-6 2xl:max-w-7xl">
            <a href="#routes" aria-label={S.common.appName} className="inline-flex min-h-11 items-center rounded-xl md:hidden"><Wordmark /></a>
            <div className="ml-auto flex items-center gap-1">
              <span className="mr-1 hidden items-center gap-2 rounded-full border border-line bg-surface py-1 pr-3 pl-1 text-sm text-muted md:inline-flex">
                <span aria-hidden className="flex size-7 items-center justify-center rounded-full bg-primary-soft font-semibold text-primary">{(username[0] ?? "?").toUpperCase()}</span>
                {S.layout.signedInAs(username)}
              </span>
              <ThemeButton />
              <IconButton label={S.layout.logout} onClick={() => { void auth.loggedOut(); }} icon={<LogOut aria-hidden className="size-5" />} />
            </div>
          </div>
        </header>

        <main id="main" tabIndex={-1} className="mx-auto max-w-6xl px-4 py-7 outline-none sm:px-6 sm:py-10 2xl:max-w-7xl">
          <SectionBoundary name={nav.section} key={nav.section}>
            <div className="anim-rise">
              {nav.section === "routes" ? <RoutesSection nav={nav} /> : null}
              {nav.section === "domains" ? <DomainsSection nav={nav} /> : null}
              {nav.section === "activity" ? <ActivitySection /> : null}
              {nav.section === "settings" ? <SettingsSection /> : null}
            </div>
          </SectionBoundary>
        </main>
      </div>

      <nav aria-label={S.layout.nav.label} className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 px-2 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] shadow-[0_-8px_24px_rgb(0_0_0/0.06)] backdrop-blur md:hidden">
        <NavLinks section={nav.section} variant="bottom" />
      </nav>

      <ReminderHost />
      {overlay?.type === "add" ? <AddDeploymentDrawer nav={nav} presetDomainId={overlay.domainId} /> : null}
      {overlay?.type === "route" ? <RouteDetailDrawer id={overlay.id} nav={nav} /> : null}
      {overlay?.type === "guide" ? <Suspense fallback={null}><GuideModal routeId={overlay.routeId} nav={nav} onClose={() => nav.open({ type: "route", id: overlay.routeId })} /></Suspense> : null}

      {import.meta.env.VITE_MOCK === "1" ? <MockTools onChange={() => void qc.invalidateQueries()} /> : null}
    </div>
  );
}
