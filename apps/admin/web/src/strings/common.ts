export const common = {
  appName: "Convex Relay",
  close: "Close",
  cancel: "Cancel",
  save: "Save",
  saving: "Saving…",
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Could not copy. Select the text and copy it by hand.",
  retry: "Try again",
  reload: "Reload",
  loading: "Loading…",
  back: "Back",
  next: "Next",
  done: "Done",
  delete: "Delete",
  edit: "Edit",
  optional: "optional",
  whatsThis: "What's this?",
  yes: "Yes",
  no: "No",
  unknown: "Unknown",
  never: "never",
  open: "Open",
  show: "Show",
  hide: "Hide",
  details: "Details",
  tryAgainHint: "Try again in a moment.",
  networkDown: "Could not reach the server.",
  somethingWrong: "Something went wrong here",
  somethingWrongBody: "This part of the page hit an unexpected problem. The rest of the dashboard still works.",
  notConfiguredTitle: "Cloudflare is not connected yet",
  notAvailableTitle: "Not available in this version yet",
  notAvailableBody: "The admin service you are connected to does not have this feature yet. Nothing is broken; it will appear after an update.",
  rateLimited: (seconds: number | null) =>
    seconds
      ? `Too many requests. Wait ${seconds} seconds and try again.`
      : "Too many requests. Wait a minute and try again.",
  saved: "Saved",
  liveWithin60: "Live everywhere within about 60 seconds.",
  skipToContent: "Skip to content",
} as const;

/** Plain-language explanations for jargon. Every term shown in the UI links to one of these via <Jargon>. */
export const glossary = {
  ech: {
    term: "ECH",
    title: "What is ECH?",
    body: "ECH (Encrypted Client Hello) hides which website a browser is visiting. It is a good privacy feature, but some internet providers block connections that use it. When that happens your app cannot reach its Convex backend. Turning ECH off for your relay domain makes the connection look ordinary, so it gets through.",
  },
  convex: {
    term: "Convex deployment",
    title: "What is a Convex deployment?",
    body: "It is the online backend your app talks to. Its name looks like calm-otter-456. You can find it in your Convex dashboard, or copy any address that ends in .convex.cloud or .convex.site.",
  },
  convexSite: {
    term: ".site address",
    title: "What is the .site address?",
    body: "Besides the main address (.convex.cloud), a Convex deployment has a second one ending in .convex.site. It receives webhooks and sign-in callbacks (HTTP actions). If your app uses those, keep this option on.",
  },
  worker: {
    term: "relay",
    title: "What is the relay?",
    body: "A tiny program that runs on Cloudflare's network. It receives requests on your own address and passes them on to Convex, then passes the answer back. It cannot reach anything except Convex.",
  },
  cname: {
    term: "CNAME record",
    title: "What is a CNAME record?",
    body: "A DNS entry that says \"this address is another name for that one\". You add it at the company that manages your domain, so visitors to your address are sent to the relay.",
  },
  txt: {
    term: "TXT record",
    title: "What is a TXT record?",
    body: "A DNS entry that holds a short piece of text. Here it is used twice: to prove the domain is yours and to let Cloudflare issue the secure padlock (certificate) for it.",
  },
  certificate: {
    term: "certificate",
    title: "What is a certificate?",
    body: "The secure padlock (HTTPS). Cloudflare issues one for each address automatically. It usually takes 1 to 5 minutes. You do not need to do anything while you wait.",
  },
  proxyBase: {
    term: "proxy base",
    title: "What is a proxy base?",
    body: "The part of the address that comes after your app's name. With the base proxy.example.com, an app called shop gets the address shop.proxy.example.com. Leave it empty to use shop.example.com.",
  },
  hostname: {
    term: "address",
    title: "What is an address (hostname)?",
    body: "The web address your app connects to, like shop.proxy.example.com. You choose the first part; the rest comes from your domain.",
  },
  kv: {
    term: "KV",
    title: "What is KV?",
    body: "Cloudflare's small key-value storage. The relay looks up where to send each address in it. You never need to touch it; the admin keeps it up to date.",
  },
  dns: {
    term: "DNS",
    title: "What is DNS?",
    body: "The internet's address book. It tells browsers which server belongs to a name. Whoever manages your domain also manages its DNS records.",
  },
} as const;

