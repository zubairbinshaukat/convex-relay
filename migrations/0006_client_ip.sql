-- Real visitor IP (relay secret CLIENT_IP_SECRETS): each app's entry is saved here so the dashboard can show the
-- whole, merged value to paste into the relay. The admin never writes the Worker secret. Additive; 0001-0005 are untouched.

CREATE TABLE client_ip_configs (
  id TEXT PRIMARY KEY,                -- uuid
  site_host TEXT NOT NULL UNIQUE,     -- <name>.convex.site, lower-case
  deployment_group TEXT,              -- the app it belongs to; NULL = unlinked (kept in the combined value all the same)
  paths TEXT NOT NULL,                -- JSON array of exact paths
  secret_enc TEXT NOT NULL,           -- AES-GCM, key derived from SESSION_SECRET (purpose client-ip-secret)
  secret_set_at TEXT NOT NULL,        -- last Generate, Rotate or Import of the secret
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- At most one entry per app.
CREATE UNIQUE INDEX idx_client_ip_group ON client_ip_configs (deployment_group) WHERE deployment_group IS NOT NULL;

-- One row (id = 1): which combined value the owner said is live on the relay, and when anything last changed.
CREATE TABLE client_ip_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  applied_version TEXT,
  applied_at TEXT,
  changed_at TEXT
);
