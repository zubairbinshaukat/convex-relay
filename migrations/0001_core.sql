-- PRD 4.3: core tables.

CREATE TABLE domains (
  id TEXT PRIMARY KEY,            -- uuid
  name TEXT NOT NULL UNIQUE,      -- rulebox.org
  mode TEXT NOT NULL,             -- 'cloudflare' | 'external'
  zone_id TEXT,                   -- mode cloudflare
  host_zone_id TEXT,              -- mode external
  proxy_base TEXT NOT NULL,       -- 'proxy.rulebox.org' or 'rulebox.org'
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE routes (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL REFERENCES domains(id),
  deployment_group TEXT NOT NULL, -- links cloud + site pair
  project_label TEXT,
  hostname TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,             -- 'cloud' | 'site'
  target_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cf_resource_type TEXT NOT NULL, -- 'workers_domain' | 'custom_hostname'
  cf_resource_id TEXT,
  status TEXT NOT NULL,           -- 'provisioning'|'pending_dns'|'pending_cert'|'active'|'error'|'disabled'
  status_detail TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT,
  result TEXT NOT NULL,           -- 'ok' | 'error'
  detail TEXT
);
