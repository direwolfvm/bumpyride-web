-- Routes: named paths a rider takes more than once (iOS 2.4,
-- bumpy-ride/docs/ROUTES.md). The phone owns them and sends its whole
-- routes.json array to PUT /api/me/routes; the website shows them.
--
-- PRIVATE. A route's start and end are effectively a home and a
-- workplace. Nothing here feeds any public surface, and clearing data
-- or deleting the account removes it (src/lib/account-deletion.ts).
--
-- Routes are deliberately not a column on rides: a ride is hashed and
-- uploaded as a unit, and putting it on a route must not change it.

-- One row per route. `doc` is the route object exactly as the app sent
-- it, minus `rideIDs` (kept in route_rides), so fields a newer app adds
-- round-trip untouched. `id` and `name` are copied out for queries.
CREATE TABLE IF NOT EXISTS routes (
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id         UUID        NOT NULL,
  name       TEXT        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  position   INTEGER     NOT NULL,   -- order in the app's array
  doc        JSONB       NOT NULL,
  PRIMARY KEY (user_id, id)
);

-- Which rides are on which route. No foreign key to rides: a route may
-- name rides that were never synced (or not yet). A ride is on at most
-- one route, as on the phone.
CREATE TABLE IF NOT EXISTS route_rides (
  user_id    UUID    NOT NULL,
  route_id   UUID    NOT NULL,
  ride_uuid  UUID    NOT NULL,
  position   INTEGER NOT NULL,   -- order in the route's rideIDs
  PRIMARY KEY (user_id, route_id, ride_uuid),
  UNIQUE (user_id, ride_uuid),
  FOREIGN KEY (user_id, route_id) REFERENCES routes(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS route_rides_ride_idx ON route_rides (ride_uuid);

-- The version a PUT must match (If-Match), bumped on every replace.
-- No row = version 0, nothing ever sent.
CREATE TABLE IF NOT EXISTS route_sets (
  user_id    UUID        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version    BIGINT      NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
