-- External domains (PRD 3.3.1): the Worker route `*.<proxy_base>/*` -> relay that the admin creates on the host zone
-- when an external domain is added and deletes when it is removed. Additive; 0001-0004 are untouched.
-- NULL = no route is managed for this domain (the route could not be created, or the owner uses a catch-all route).
ALTER TABLE domains ADD COLUMN route_id TEXT;
