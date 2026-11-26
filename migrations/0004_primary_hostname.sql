-- Primary hostname per deployment group (PRD 4.5.1 "Primary", E22). Additive; 0001-0003 are untouched.
--
-- Design: a flag on the route row instead of a separate groups table.
--   * "at most one primary per group" is enforced by the partial UNIQUE index below;
--   * the flag lives on the row, so it can never point at a removed hostname;
--   * only cloud routes can carry it (CHECK); the site route of an alias follows its cloud route;
--   * "never zero while a cloud route remains" is kept by the trigger below, which promotes the oldest
--     remaining cloud route when a primary row is deleted (for example by DELETE /api/routes/:id).
ALTER TABLE routes ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0
  CHECK (is_primary IN (0, 1) AND (is_primary = 0 OR kind = 'cloud'));

-- Backfill: the oldest cloud route of every existing group becomes its primary.
UPDATE routes SET is_primary = 1
 WHERE kind = 'cloud'
   AND id = (SELECT r.id FROM routes r
              WHERE r.deployment_group = routes.deployment_group AND r.kind = 'cloud'
              ORDER BY r.created_at, r.hostname, r.id LIMIT 1);

CREATE UNIQUE INDEX idx_routes_one_primary ON routes (deployment_group) WHERE is_primary = 1;

CREATE TRIGGER trg_routes_promote_primary AFTER DELETE ON routes WHEN OLD.is_primary = 1
BEGIN
  UPDATE routes SET is_primary = 1
   WHERE id = (SELECT r.id FROM routes r
                WHERE r.deployment_group = OLD.deployment_group AND r.kind = 'cloud'
                ORDER BY r.created_at, r.hostname, r.id LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM routes WHERE deployment_group = OLD.deployment_group AND is_primary = 1);
END;
