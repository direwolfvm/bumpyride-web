-- Cache for a route's bumpiness-along-the-route profile
-- (src/lib/route-stats.ts).
--
-- Building the profile reads every GPS point of up to 30 rides, about
-- two seconds of work, and the answer only changes when one of those
-- rides does. `fingerprint` names the exact inputs (which rides, and
-- when each last changed); a mismatch means recompute.
--
-- PRIVATE, like routes: the profile holds the route's track. It is
-- removed with the route, on clear-data and on account deletion.
-- No foreign key to routes, because every route sync deletes and
-- re-inserts the routes rows and would wipe the cache each time.
CREATE TABLE IF NOT EXISTS route_profile_cache (
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  route_id    UUID        NOT NULL,
  fingerprint TEXT        NOT NULL,
  profile     JSONB       NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, route_id)
);
