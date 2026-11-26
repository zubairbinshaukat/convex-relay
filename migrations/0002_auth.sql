-- PRD 4.3 / 6.1: built-in authentication tables.

CREATE TABLE admin (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,        -- PBKDF2-SHA256, base64
  password_salt TEXT NOT NULL,        -- per-user
  totp_secret_enc TEXT NOT NULL,      -- AES-GCM, key derived from SESSION_SECRET
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE recovery_codes (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,            -- hashed, never stored in clear
  used_at TEXT                        -- NULL = unused, single-use
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,           -- SHA-256 of the random cookie value
  admin_id TEXT NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,           -- created_at + 7 days
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE auth_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  username TEXT,
  ip TEXT NOT NULL,
  ok INTEGER NOT NULL                 -- 1 success, 0 failure
);
