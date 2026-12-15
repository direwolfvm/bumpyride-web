-- A pair of routes (the same trip in both directions) gets its own
-- cached profile: one line, fed by both directions' rides. It has
-- different inputs from either route's own profile, so it is cached
-- separately. route_id is the route the line is measured along (the
-- older of the two).
--
-- A separate table rather than a new key column on route_profile_cache:
-- the revision serving during a deploy still upserts that table by its
-- (user_id, route_id) key, and changing the key under it would make
-- those writes fail until the new revision takes over.
--
-- PRIVATE, like route_profile_cache: removed with the route, when the
-- pair is undone, on clear-data and on account deletion.
CREATE TABLE IF NOT EXISTS route_pair_profile_cache (
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  route_id    UUID        NOT NULL,
  fingerprint TEXT        NOT NULL,
  profile     JSONB       NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, route_id)
);
