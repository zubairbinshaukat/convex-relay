export const layout = {
  nav: {
    label: "Main sections",
    routes: "Apps",
    domains: "Domains",
    activity: "Activity",
    settings: "Settings",
  },
  navTitles: {
    routes: "Routes",
    domains: "Domains",
    activity: "Activity",
    settings: "Settings",
  },
  signedInAs: (name: string) => `Signed in as ${name}`,
  path: {
    visitors: "Visitors",
    relay: "Your address",
    convex: "Convex",
    label: (l: readonly string[]) => `How a request travels: ${l.join(", then ")}`,
  },
  logout: "Log out",
  loggingOut: "Logging out…",
  theme: { label: "Theme", system: "Match my device", light: "Light", dark: "Dark" },
  addDeployment: "Add an app",
  mock: {
    button: "Demo tools",
    title: "Demo tools",
    intro: "You are using a built-in demo with made-up data. Use these to see how the dashboard reacts when things go wrong.",
    conflict: "Simulate: someone else edits a route",
    expire: "Simulate: my session expires",
    ech: "Simulate: ECH turned back on for example.com",
    dns: "Pretend I added the DNS records",
    reset: "Reset the demo",
  },
  sessionExpired: "Your session ended. Sign in again to continue; anything you were typing is kept.",
  offline: "You appear to be offline. Changes will not save until you reconnect.",
} as const;

