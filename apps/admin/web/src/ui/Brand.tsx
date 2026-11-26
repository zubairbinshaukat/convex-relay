/** Wordmark: a rounded teal tile with a relay arrow. Pure inline SVG, no external assets. */
export function Logo({ className = "size-9" }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} role="img" aria-label="Convex Relay logo">
      <rect width="64" height="64" rx="16" fill="var(--primary)" />
      <path d="M14 24h22a8 8 0 0 1 0 16H22" fill="none" stroke="var(--on-primary)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M42 18l8 6-8 6" fill="none" stroke="var(--on-primary)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="18" cy="46" r="3.5" fill="var(--on-primary)" />
    </svg>
  );
}

export function Wordmark({ onHero = false, textClassName }: { onHero?: boolean; textClassName?: string }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      {onHero ? <LogoOnHero /> : <Logo />}
      <span className={`font-serif text-xl font-semibold tracking-tight whitespace-nowrap ${textClassName ?? ""}`}>Convex Relay</span>
    </span>
  );
}

/** The same mark, inverted for the dark teal hero panels. */
function LogoOnHero() {
  return (
    <svg viewBox="0 0 64 64" className="size-9" role="img" aria-label="Convex Relay logo">
      <rect width="64" height="64" rx="16" fill="var(--hero-ink)" />
      <path d="M14 24h22a8 8 0 0 1 0 16H22" fill="none" stroke="var(--hero-from)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M42 18l8 6-8 6" fill="none" stroke="var(--hero-from)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="18" cy="46" r="3.5" fill="var(--hero-from)" />
    </svg>
  );
}