/**
 * Provider-specific help for adding DNS records at the company that manages a domain (Mode B).
 *
 * Content rules:
 *  - Written from the provider's CURRENT official help pages, read on `lastVerified`; paraphrased, never copied.
 *  - `verification`: "verified" = the official page was read in full; "partial" = only a search-engine excerpt of
 *    the official page could be read (the site blocked automated access), so only that part is stated;
 *    "generic" = no current page could be confirmed, so the steps are deliberately generic.
 *  - `note` says what was not confirmed. Where a provider's behaviour was not confirmed, the step does not guess.
 *
 * `hostField` says what the provider's Host/Name box wants for `shop.proxy.example.com` on `example.com`:
 *  "relative" -> only `shop.proxy`;  "full" -> the whole name;  "unknown" -> not confirmed, show both with a rule of thumb.
 */
export type HostField = "relative" | "full" | "unknown";
export type Verification = "verified" | "partial" | "generic";

export interface DocLink {
  label: string;
  url: string;
}

export interface Provider {
  id: string;
  name: string;
  /** One line shown under the tab name. */
  tagline: string;
  hostField: HostField;
  /** The provider's own names for the four things you fill in. */
  fieldNames: { type: string; host: string; value: string; ttl: string };
  steps: string[];
  gotchas: string[];
  officialDocs: DocLink[];
  /** ISO date the official pages were read. */
  lastVerified: string;
  verification: Verification;
  note?: string;
}

const READ_DATE = "2026-11-27";

export const PROVIDERS: Provider[] = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    tagline: "Nothing to paste here",
    hostField: "relative",
    fieldNames: { type: "Type", host: "Name", value: "Target / Content", ttl: "TTL" },
    steps: [
      "If your domain's DNS is already in Cloudflare (in the same account as this dashboard), you do not need this guide.",
      "Open Domains in this dashboard and switch the domain on under \"Your Cloudflare domains\". The records are created for you.",
      "If it is in a different Cloudflare account, pick \"Other / I don't know\" and follow the provider-neutral steps, using Cloudflare's DNS page as the place to add records.",
    ],
    gotchas: ["Do not add these records by hand for a domain that is in your own Cloudflare account; the one-click setup is simpler and safer."],
    officialDocs: [{ label: "How Cloudflare for SaaS custom hostnames work", url: "https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/" }],
    lastVerified: READ_DATE,
    verification: "verified",
    note: "Not a provider you add records at for this feature; the page above explains the mechanism behind the records.",
  },
  {
    id: "spaceship",
    name: "Spaceship",
    tagline: "Advanced DNS Manager",
    hostField: "unknown",
    fieldNames: { type: "Type", host: "Host", value: "Value", ttl: "TTL" },
    steps: [
      "Sign in to Spaceship and open the Advanced DNS Manager.",
      "Pick your domain.",
      "Go to DNS records, then the Custom records area.",
      "Choose the record type you need (CNAME or TXT) from the list of suggested types, fill in its values, and press Add.",
      "For the next record, use the \"Add record\" button and pick its type from the drop-down. Add the CNAME shown on the next screen of this guide. If that screen also lists a TXT record you need, add it the same way.",
    ],
    gotchas: [
      "A CNAME can only sit on a subdomain like shop.proxy.example.com, never on the bare domain itself. That is a general DNS rule; our addresses are always subdomains.",
      "Spaceship's page did not say whether the Host box wants the short or the full name. Try the short one first; if the saved record shows your domain twice (for example shop.proxy.example.com.example.com), edit it to the short form.",
      "Only one CNAME can exist for a name, and a CNAME cannot share a name with another record type. Delete a conflicting record on the same name first.",
    ],
    officialDocs: [{ label: "Spaceship: what DNS records are and how to add them", url: "https://www.spaceship.com/knowledgebase/dns-records-types/" }],
    lastVerified: READ_DATE,
    verification: "partial",
    note: "Spaceship's help centre refused automated access on the verification date, so the menu path above comes from a search-engine excerpt of its official knowledge-base article. Field labels, how the Host box works, TTL options and propagation time were NOT confirmed; those lines are kept generic on purpose.",
  },
  {
    id: "namecheap",
    name: "Namecheap",
    tagline: "Advanced DNS tab",
    hostField: "relative",
    fieldNames: { type: "Type", host: "Host", value: "Value", ttl: "TTL" },
    steps: [
      "Sign in to Namecheap and choose Domain List in the left sidebar.",
      "Click Manage next to your domain, then open the Advanced DNS tab at the top.",
      "In the Host Records section, click Add New Record.",
      "Pick CNAME Record as the type. In Host type only the subdomain part, paste the target into Value, and leave TTL on Automatic (or choose the lowest option if you want changes to show up sooner).",
      "If the next screen lists a TXT record you need, click Add New Record again and choose TXT Record. Put the shortened name in Host and the long code in Value.",
      "Click the green Save All Changes (a tick icon) button after the last record. Nothing is stored until you do.",
    ],
    gotchas: [
      "Host wants only the part before your domain. Namecheap adds the domain for you, so typing the full name would double it.",
      "A CNAME cannot share a name with another record such as an A record, an ALIAS or a URL Redirect. Delete those on the same Host first.",
      "Advanced DNS only edits records when your domain uses Namecheap's own name servers (BasicDNS, FreeDNS or PremiumDNS). If your domain points at someone else's name servers or at Namecheap hosting servers, add the records there instead.",
      "Namecheap says changes normally show up within about 30 minutes.",
      "The HTTPS toggle that can appear on some record types only applies to hosts with an SSL certificate set up through Namecheap. Leave it alone.",
    ],
    officialDocs: [
      { label: "Namecheap: set up host records for a domain", url: "https://www.namecheap.com/support/knowledgebase/article.aspx/434/2237/how-do-i-set-up-host-records-for-a-domain/" },
      { label: "Namecheap: create a CNAME record", url: "https://www.namecheap.com/support/knowledgebase/article.aspx/9646/2237/how-to-create-a-cname-record-for-your-domain/" },
      { label: "Namecheap: add TXT, SPF, DKIM or DMARC records", url: "https://www.namecheap.com/support/knowledgebase/article.aspx/317/2237/how-do-i-add-txtspfdkimdmarc-records-for-my-domain" },
    ],
    lastVerified: READ_DATE,
    verification: "verified",
    note: "Read in full (articles last updated 2026-03-31, 2024-09-23 and 2025-04-14 by Namecheap). Screenshots were not inspected, only the text. Whether TXT values need quotes and whether a trailing dot is needed on the CNAME target is not stated; the examples in the articles show TXT values without quotes.",
  },
  {
    id: "godaddy",
    name: "GoDaddy",
    tagline: "Domain Portfolio → DNS",
    hostField: "relative",
    fieldNames: { type: "Type", host: "Name", value: "Value", ttl: "TTL" },
    steps: [
      "Sign in to GoDaddy and open your Domain Portfolio.",
      "Open your domain's settings and go to DNS.",
      "Choose Add New Record, then pick CNAME from the Type menu. In Name enter only the part before your domain, put the target in Value, and save.",
      "If the next screen lists a TXT record you need, add it the same way: Add New Record, Type TXT, the shortened name in Name, the long code in Value, then save.",
      "If GoDaddy asks you to confirm your identity (Domain Protection), complete that step and save again.",
    ],
    gotchas: [
      "Name is the prefix without your domain. For a CNAME it cannot be @, cannot start or end with a hyphen, cannot contain two dots in a row, and cannot already be used by another record.",
      "If a record of another type (A, TXT, MX) already uses that exact name, GoDaddy will not let you save the CNAME. Delete or change the other record first.",
      "GoDaddy says most changes apply within an hour but can take up to 48 hours to show everywhere.",
      "Domains with Domain Protection switched on need extra identity verification before a record can be saved.",
    ],
    officialDocs: [
      { label: "GoDaddy: add a CNAME record", url: "https://www.godaddy.com/help/add-a-cname-record-19236" },
      { label: "GoDaddy: add a TXT record", url: "https://www.godaddy.com/help/add-a-txt-record-19232" },
    ],
    lastVerified: READ_DATE,
    verification: "partial",
    note: "GoDaddy's help centre refused automated access on the verification date. The CNAME steps come from a search-engine excerpt of the official CNAME article; the TXT article could not be read, so the TXT steps are kept generic (same form, Type = TXT). Whether TXT values need quotes was NOT confirmed.",
  },
  {
    id: "porkbun",
    name: "Porkbun",
    tagline: "Domain Management → DNS",
    hostField: "relative",
    fieldNames: { type: "Type", host: "Host", value: "Answer", ttl: "TTL" },
    steps: [
      "Sign in to Porkbun. Click ACCOUNT in the top right, then Domain Management.",
      "Under your domain, click the DNS button. (The other way in: click Details next to the domain, then the edit icon beside DNS RECORDS.)",
      "Click Add Record.",
      "Choose CNAME as the Type. In Host type only the subdomain part, paste the target into Answer, leave TTL as it is, and click Add.",
      "If the next screen lists a TXT record you need, repeat with Type TXT, the shortened name in Host, the long code in Answer, then Add.",
    ],
    gotchas: [
      "Host is just the subdomain part. Leave it empty only for the bare domain (not needed here).",
      "A CNAME host must be unique. Adding a CNAME on a name that already has other records can fail with an error that a CNAME or ALIAS already exists, and Porkbun's own docs say a new CNAME replaces other records on that name. Delete the old records first.",
      "Brand-new domains often come with default \"parking\" records. If you get that error, delete them and add yours again.",
      "A new record usually resolves within minutes; a changed record follows its TTL (Porkbun's minimum is 600 seconds). Porkbun also says changes can take up to 24-48 hours to appear everywhere.",
      "These records only work if the domain uses Porkbun's name servers. If you moved the name servers elsewhere, add the records at that provider.",
    ],
    officialDocs: [
      { label: "Porkbun: how to add DNS records", url: "https://kb.porkbun.com/article/231-how-to-add-dns-records-on-porkbun" },
      { label: "Porkbun: how to edit DNS records", url: "https://kb.porkbun.com/article/68-how-to-edit-dns-records-for-your-domain" },
      { label: "Porkbun: \"CNAME/ALIAS record with that host already exists\" error", url: "https://kb.porkbun.com/article/239-cname-alias-record-with-that-host-already-exists-error" },
      { label: "Porkbun: how long DNS changes take", url: "https://kb.porkbun.com/article/33-how-long-will-it-take-for-changes-to-dns-to-show-up" },
    ],
    lastVerified: READ_DATE,
    verification: "verified",
    note: "Read in full (articles last updated 2026-04-15, 2026-09-04, 2025-10-01 and 2026-07-16). Not stated by Porkbun: the default TTL, whether a full name is accepted in Host, trailing dots on the CNAME answer, or quotes around TXT values.",
  },
  {
    id: "hostinger",
    name: "Hostinger",
    tagline: "hPanel → Domains → DNS",
    hostField: "relative",
    fieldNames: { type: "Type", host: "Name", value: "Value (TXT Value)", ttl: "TTL" },
    steps: [
      "Sign in to hPanel (the Hostinger dashboard) and choose Domains in the left sidebar, then DNS. (Or: Domains, Manage next to the domain, then DNS / Nameservers.)",
      "Select your domain and open the DNS records tab.",
      "In the Manage DNS records box, choose the record Type, fill in Name, the value and TTL, and click Add Record.",
      "Do this once for the CNAME, and the same way for any TXT record the next screen lists. \"Add more records\" lets you queue several before saving.",
    ],
    gotchas: [
      "Name takes only the subdomain part (for shop.example.com you type shop). Use @ only for the bare domain.",
      "A CNAME is not allowed on the bare domain; Hostinger offers an ALIAS record for that. Not relevant here, since our addresses are subdomains.",
      "The form's default TTL is 14400 seconds (4 hours). Hostinger says changes can take up to 24 hours to spread.",
      "Hostinger lets you edit records even when your domain's name servers point somewhere else, but those edits do nothing until the name servers point back to Hostinger. Edit at the provider that is actually in charge.",
    ],
    officialDocs: [
      { label: "Hostinger: how to manage DNS records", url: "https://www.hostinger.com/support/1583249-how-to-manage-dns-records-at-hostinger/" },
      { label: "Hostinger: how to manage TXT records", url: "https://www.hostinger.com/support/1583664-how-to-add-and-remove-txt-records-in-hpanel/" },
    ],
    lastVerified: READ_DATE,
    verification: "verified",
    note: "Read in full (pages modified 2026-11-16 and 2026-11-03). The dedicated Hostinger CNAME article was not read, so CNAME-target format, trailing dot, conflicts with other records and TXT quoting are not stated here.",
  },
  {
    id: "squarespace",
    name: "Squarespace / Google Domains",
    tagline: "Domains dashboard → DNS Settings",
    hostField: "relative",
    fieldNames: { type: "Type", host: "Name", value: "Data (CNAME) / Text (TXT)", ttl: "TTL" },
    steps: [
      "Domains that used to be at Google Domains now live at Squarespace. Go to the Squarespace domains dashboard (account.squarespace.com/domains) and sign in.",
      "Click your domain, then DNS, then DNS Settings, and scroll to Custom Records.",
      "Click Add record. Squarespace asks for your password (or a two-step code) before it lets you continue.",
      "For the CNAME: choose CNAME as the Type, enter only the subdomain part in Name, paste the target into Data, and click Save.",
      "For a TXT record, if the next screen lists one you need: add a record, choose TXT, enter the shortened name in Name, paste the long code into Text, and click Save.",
    ],
    gotchas: [
      "Squarespace adds your domain to the Name box for you. Type only the part before it (use @ only for the bare domain; a CNAME cannot use @).",
      "Custom records only work while the domain uses Squarespace's own name servers (registered there, or connected with Nameserver Connect). If you switched to custom name servers, add the records at that provider.",
      "If a new record clashes with another record or with a forwarding rule on the same name, it will not save and an error appears. Remove the conflicting rule or record first.",
      "Squarespace's own help says changes can take 24 to 48 hours to appear everywhere. The default TTL for custom records is 4 hours.",
      "Google Domains no longer exists; there is no separate Google login for it. Domains that were migrated may also show an extra CNAME ending in googlehosted.com; leave it alone.",
    ],
    officialDocs: [
      { label: "Squarespace: edit your domain's DNS records", url: "https://support.squarespace.com/hc/en-us/articles/360002101888-Adding-custom-DNS-records-to-your-Squarespace-managed-domain" },
      { label: "Squarespace: DNS records for web hosting (CNAME)", url: "https://support.squarespace.com/hc/en-us/articles/31119879125645" },
      { label: "Squarespace: adding TXT records", url: "https://support.squarespace.com/hc/en-us/articles/31120980444429" },
      { label: "Squarespace: Google Domains is now at Squarespace", url: "https://domains.squarespace.com/google-domains" },
    ],
    lastVerified: READ_DATE,
    verification: "verified",
    note: "Pages updated 2026-09-22, 2026-11-09 and 2026-04-27. Part of each Squarespace article was read through an automatic summary rather than word for word, so treat small label differences (for example \"Data\" vs \"Text\") as worth a glance on screen. Not stated: trailing dots, TXT quoting, TTL options on the add forms. Squarespace's migration help article was not read.",
  },
  {
    id: "route53",
    name: "Amazon Route 53",
    tagline: "AWS console → Hosted zones",
    hostField: "unknown",
    fieldNames: { type: "Record type", host: "Record name", value: "Value / Route traffic to", ttl: "TTL (seconds)" },
    steps: [
      "Sign in to the AWS Management Console and open Route 53.",
      "In the left navigation choose Hosted zones, then click the name of your domain's zone.",
      "Click Create record. Keep the routing policy on Simple routing.",
      "Fill in Record name, choose the Record type (CNAME or TXT), put the target or text in Value, and set TTL. Create the CNAME first.",
      "Add any TXT record the next screen lists the same way, then click Create records.",
    ],
    gotchas: [
      "TXT values must be wrapped in double quotation marks, for example \"kQ3m8f0h...\". Route 53 expects that, unlike most other providers.",
      "A CNAME cannot be created on the same name as the hosted zone itself (the bare domain). Not an issue here.",
      "For a CNAME value Route 53 accepts the target with or without a trailing dot; both mean the same thing.",
      "AWS suggests starting with a short TTL (such as 300 seconds) while you are changing records. Changes normally reach all of Route 53's servers within about a minute.",
      "These records only take effect if the domain's registrar points its name servers to this hosted zone.",
    ],
    officialDocs: [
      { label: "AWS: creating records with the Route 53 console", url: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html" },
      { label: "AWS: values for simple records", url: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-values-basic.html" },
      { label: "AWS: values common to all routing policies", url: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-values-shared.html" },
    ],
    lastVerified: READ_DATE,
    verification: "verified",
    note: "Read in full (AWS pages show no date). Not stated on those pages: whether the console fills in the zone name after what you type in Record name (so we show both forms), the maximum length of a single TXT string, and the default TTL.",
  },
  {
    id: "other",
    name: "Other / I don't know",
    tagline: "Works for any provider",
    hostField: "unknown",
    fieldNames: { type: "Type / Record type", host: "Host / Name / Hostname", value: "Value / Target / Content / Answer / Data", ttl: "TTL" },
    steps: [
      "Find who manages your domain's DNS (see \"How do I find out?\" below). That company's website is where you add the records, which may be different from the company you bought the domain from.",
      "Sign in there and look for a page called DNS, DNS records, Manage DNS, Zone editor or Advanced DNS for your domain.",
      "Add a new record. Choose CNAME as the type, enter the name and the target exactly as shown on the next screen of this guide, and save.",
      "If the next screen lists TXT records, add each one as a record of type TXT and paste the long text as the value.",
      "Come back here and press Check. New records usually appear within minutes, but it can take longer.",
    ],
    gotchas: [
      "The Name/Host box either wants only the part before your domain (most common) or the full name. If the saved record shows your domain twice, you typed the full name where the short one was expected.",
      "Do not put a trailing dot unless the provider asks for one, and copy values without extra spaces. Some providers want TXT text wrapped in quotation marks; most add them for you. If a check never turns green, look at how the provider displays an existing TXT record and match it.",
      "A name can have only one CNAME, and it cannot share a name with another record type. If the provider refuses to save, delete the older record on that name.",
      "If your provider offers a \"proxy\", \"forwarding\" or \"redirect\" switch next to a record, leave it off.",
      "A CNAME cannot be placed on the bare domain (example.com). Our addresses always use a subdomain.",
    ],
    officialDocs: [
      { label: "Cloudflare: how custom hostnames are validated", url: "https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/" },
      { label: "Google Public DNS: JSON lookup API (what the check links use)", url: "https://developers.google.com/speed/public-dns/docs/doh/json" },
    ],
    lastVerified: READ_DATE,
    verification: "generic",
    note: "Provider-neutral on purpose. The name-server hints in \"How do I find out?\" are general knowledge, not taken from any single company's page. ICANN's lookup page is an interactive tool whose help text could not be read automatically.",
  },
];

/** Plain-language help for "I do not know where my domain is managed". */
export const FIND_PROVIDER_STEPS: string[] = [
  "Open https://lookup.icann.org, type your domain (like example.com) and search. Look for the name servers in the result. They are the computers that answer for your domain.",
  "Or use the quick check below: it asks Google's public DNS for your domain's name servers.",
  "The name server names usually contain the company's name (for example something.cloudflare.com points to Cloudflare). That company is where you add the records.",
  "If the names mention the company you bought the domain from, sign in there. If they mention a different company (a website builder or hosting company), add the records at that company instead.",
];

export function getProvider(id: string): Provider {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS.find((p) => p.id === "other")!;
}

/** Link that asks Google's public DNS what a name currently answers (opens in a new tab only when clicked). */
export function publicDnsUrl(name: string, type: "TXT" | "CNAME" | "NS"): string {
  return `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`;
}

/** After 24 hours without the records, the guide shows a gentle reminder (E9). It never gives up. */
export const REMINDER_AFTER_MS = 24 * 3_600_000;
