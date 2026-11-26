-- Additive change to the PRD 4.3 `admin` table (not in the PRD, see apps/admin/README.md).
--
-- RFC 6238 section 5.2: a verifier must not accept the same OTP twice. This stores the
-- time-step counter of the last accepted TOTP code so a code (or an earlier one inside
-- the +/-1 step window) cannot be replayed. NULL = no code accepted yet.
ALTER TABLE admin ADD COLUMN totp_last_step INTEGER;

-- Rate-limit queries filter on these columns.
CREATE INDEX idx_auth_attempts_user ON auth_attempts (username, ok, at);
CREATE INDEX idx_auth_attempts_ip ON auth_attempts (ip, ok, at);
CREATE INDEX idx_sessions_admin ON sessions (admin_id);
