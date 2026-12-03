-- Commuter scoring: the "home turf" rate for cells you ride day after
-- day, and points for reports (close calls + logged events).
--
-- Until now a repeat visit paid 1 point no matter how often you rode a
-- cell, so a rider who settles into a daily commute watched their
-- points per ride fall by two thirds once the new ground ran out. The
-- commute is the most valuable data we get — dozens of measurements of
-- the same pavement — so it should not be the least rewarded.
--
-- HOME TURF. A repeat visit to a cell you have recorded on 25 or more
-- earlier days pays 2 points; from 50 days it pays 3. It is paid once
-- per cell per day: a second ride through the same cell that day earns
-- the usual 1. It depends only on the rider's own history, so — like
-- every other tier since 0022 — nothing another rider does can move
-- it. A stale cell (3-point refresh) never drops to a lower home-turf
-- rate; the refresh check runs first.
--
-- REPORTS. A close call or logged event (built-in or custom) earns 25
-- points when the rider was moving (>= 1 m/s at the nearest GPS fix),
-- it is the first report in its 20 ft cell on that ride, and the ride
-- has not already used up its allowance of 2 reports per km ridden.
-- These rules decide only what scores. Every report is still stored.
--
-- Both apply retroactively, once, below. See src/lib/scoring.ts and
-- src/lib/report-scoring.ts for the live versions of the same rules;
-- keep the constants in sync.

------------------------------------------------------------------------
-- 1. Explicit tier on score_events.
--
-- Readers used to infer the tier from the point value. That stops
-- working once 3 points can mean "refreshed" or "home turf at 50+
-- days", so the tier is stored.
------------------------------------------------------------------------
ALTER TABLE score_events ADD COLUMN IF NOT EXISTS tier TEXT;

UPDATE score_events
   SET tier = CASE points
                WHEN 10 THEN 'first_ever'
                WHEN 5  THEN 'first_for_you'
                WHEN 3  THEN 'refreshed'
                WHEN 1  THEN 'repeat'
              END
 WHERE tier IS NULL;

-- The revision that was serving before this deploy keeps running for a
-- minute or two after the migration and inserts rows without a tier.
-- Fill it from the points it wrote, which only ever use the old tiers.
CREATE OR REPLACE FUNCTION score_events_default_tier() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tier IS NULL THEN
    NEW.tier := CASE NEW.points
                  WHEN 10 THEN 'first_ever'
                  WHEN 5  THEN 'first_for_you'
                  WHEN 3  THEN 'refreshed'
                  WHEN 1  THEN 'repeat'
                END;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS score_events_default_tier ON score_events;
CREATE TRIGGER score_events_default_tier
  BEFORE INSERT ON score_events
  FOR EACH ROW EXECUTE FUNCTION score_events_default_tier();

ALTER TABLE score_events ALTER COLUMN tier SET NOT NULL;

ALTER TABLE score_events DROP CONSTRAINT IF EXISTS score_events_points_check;
ALTER TABLE score_events DROP CONSTRAINT IF EXISTS score_events_tier_points_check;
ALTER TABLE score_events
  ADD CONSTRAINT score_events_tier_points_check
  CHECK ((tier, points) IN (
    ('first_ever',    10),
    ('first_for_you',  5),
    ('refreshed',      3),
    ('home_turf_3',    3),
    ('home_turf_2',    2),
    ('repeat',         1)
  ));

------------------------------------------------------------------------
-- 2. What counts as "a day".
--
-- Local mean solar date at the cell's longitude: the ride's start time
-- shifted by 4 minutes per degree. We don't know riders' time zones,
-- and a UTC date would split a US evening commute onto the next day
-- (8 pm Eastern is already tomorrow in UTC), letting the evening ride
-- and the next morning's count as one day. Solar midnight lands within
-- an hour or so of local midnight almost everywhere, when nobody is
-- commuting.
--
-- ix * CELL_LON_DEG is the cell's longitude (src/lib/bump-grid.ts).
------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION score_local_day(ts TIMESTAMPTZ, ix INTEGER)
RETURNS DATE
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ((ts AT TIME ZONE 'UTC')
          + make_interval(secs => ix * 0.0000703649615562551::float8 * 240))::date
$$;

------------------------------------------------------------------------
-- 3. Backfill home turf.
--
-- Upgrade every existing 1-point repeat that would have earned the
-- home-turf rate: the first visit of its (rider, cell, day), with at
-- least 25 earlier days on record for that rider and cell.
--
-- Computed over all of a rider's rows, withdrawn or not. Opting out
-- withdraws every row a rider has, so a rider's rows are all active or
-- all withdrawn, and a rider who is away comes back to the same
-- upgrade everyone else got.
--
-- prior_days = distinct earlier days = dense rank of this day - 1.
------------------------------------------------------------------------
WITH visits AS (
  SELECT id, user_id, ix, iy, ride_uuid, created_at, tier,
         score_local_day(created_at, ix) AS day
    FROM score_events
),
ranked AS (
  SELECT id, tier,
         row_number() OVER (PARTITION BY user_id, ix, iy, day
                            ORDER BY created_at, ride_uuid) AS nth_that_day,
         dense_rank() OVER (PARTITION BY user_id, ix, iy
                            ORDER BY day) - 1 AS prior_days
    FROM visits
)
UPDATE score_events se
   SET tier   = CASE WHEN r.prior_days >= 50 THEN 'home_turf_3' ELSE 'home_turf_2' END,
       points = CASE WHEN r.prior_days >= 50 THEN 3 ELSE 2 END
  FROM ranked r
 WHERE se.id = r.id
   AND r.tier = 'repeat'
   AND r.nth_that_day = 1
   AND r.prior_days >= 25;

------------------------------------------------------------------------
-- 4. Report points.
------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS report_score_events (
  user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ride_uuid    UUID        NOT NULL REFERENCES rides(ride_uuid) ON DELETE CASCADE,
  -- Which table the report lives in. Event UUIDs are generated on the
  -- device per event, so (ride, source, event) is unique. No foreign
  -- key to the event row: events are wiped and re-inserted on every
  -- re-upload, and the score row must survive that untouched.
  source       TEXT        NOT NULL CHECK (source IN ('close-call', 'other')),
  event_uuid   UUID        NOT NULL,
  points       SMALLINT    NOT NULL CHECK (points > 0),
  -- The ride's started_at, like score_events.created_at.
  created_at   TIMESTAMPTZ NOT NULL,
  -- Same withdraw / restore lifecycle as score_events (0022).
  withdrawn_at TIMESTAMPTZ,
  PRIMARY KEY (ride_uuid, source, event_uuid)
);

CREATE INDEX IF NOT EXISTS report_score_events_active_user_idx
  ON report_score_events (user_id) WHERE withdrawn_at IS NULL;

-- Score every report on every eligible ride: rider sharing publicly,
-- ride not in pocket mode — the same rule as cell scoring. Riders who
-- are opted out get theirs when they opt back in (backfillUserScores).
WITH taps AS (
  SELECT c.ride_uuid, 'close-call'::text AS source, c.event_uuid,
         c.timestamp, c.latitude, c.longitude
    FROM close_call_events c
  UNION ALL
  SELECT o.ride_uuid, 'other'::text, o.event_uuid,
         o.timestamp, o.latitude, o.longitude
    FROM other_events o
),
eligible AS (
  SELECT t.*, r.user_id, r.started_at, r.distance_m
    FROM taps t
    JOIN rides r ON r.ride_uuid = t.ride_uuid
    JOIN users u ON u.id = r.user_id
   WHERE u.share_to_public_map
     AND r.pocket_mode IS DISTINCT FROM TRUE
),
moving AS (
  SELECT e.*,
         floor(e.longitude / 0.0000703649615562551::float8)::int AS ix,
         floor(e.latitude  / 0.00005476104922745239::float8)::int AS iy
    FROM eligible e
   WHERE (SELECT rp.speed FROM ride_points rp
           WHERE rp.ride_uuid = e.ride_uuid
           ORDER BY abs(EXTRACT(EPOCH FROM (rp.timestamp - e.timestamp))), rp.idx
           LIMIT 1) >= 1
),
first_in_cell AS (
  SELECT m.*,
         row_number() OVER (PARTITION BY ride_uuid, ix, iy
                            ORDER BY timestamp, source, event_uuid) AS nth_in_cell
    FROM moving m
),
numbered AS (
  SELECT f.*,
         row_number() OVER (PARTITION BY ride_uuid
                            ORDER BY timestamp, source, event_uuid) AS nth_on_ride
    FROM first_in_cell f
   WHERE nth_in_cell = 1
)
INSERT INTO report_score_events
  (user_id, ride_uuid, source, event_uuid, points, created_at)
SELECT user_id, ride_uuid, source, event_uuid, 25, started_at
  FROM numbered
 WHERE nth_on_ride <= GREATEST(1, floor(distance_m / 1000.0 * 2))
ON CONFLICT DO NOTHING;

------------------------------------------------------------------------
-- 5. Score cache.
------------------------------------------------------------------------
ALTER TABLE user_scores
  ADD COLUMN IF NOT EXISTS home_turf_2_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS home_turf_3_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS report_points     BIGINT  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS report_count      INTEGER NOT NULL DEFAULT 0;

INSERT INTO user_scores (
  user_id, total_points,
  first_ever_count, first_user_count, stale_refresh_count, repeat_count,
  home_turf_2_count, home_turf_3_count,
  updated_at
)
SELECT user_id,
       SUM(points),
       COUNT(*) FILTER (WHERE tier = 'first_ever'),
       COUNT(*) FILTER (WHERE tier = 'first_for_you'),
       COUNT(*) FILTER (WHERE tier = 'refreshed'),
       COUNT(*) FILTER (WHERE tier = 'repeat'),
       COUNT(*) FILTER (WHERE tier = 'home_turf_2'),
       COUNT(*) FILTER (WHERE tier = 'home_turf_3'),
       now()
  FROM score_events
 WHERE withdrawn_at IS NULL
 GROUP BY user_id
ON CONFLICT (user_id) DO UPDATE
  SET total_points        = EXCLUDED.total_points,
      first_ever_count    = EXCLUDED.first_ever_count,
      first_user_count    = EXCLUDED.first_user_count,
      stale_refresh_count = EXCLUDED.stale_refresh_count,
      repeat_count        = EXCLUDED.repeat_count,
      home_turf_2_count   = EXCLUDED.home_turf_2_count,
      home_turf_3_count   = EXCLUDED.home_turf_3_count,
      updated_at          = EXCLUDED.updated_at;

INSERT INTO user_scores (user_id, report_points, report_count, updated_at)
SELECT user_id, SUM(points), COUNT(*), now()
  FROM report_score_events
 WHERE withdrawn_at IS NULL
 GROUP BY user_id
ON CONFLICT (user_id) DO UPDATE
  SET report_points = EXCLUDED.report_points,
      report_count  = EXCLUDED.report_count,
      updated_at    = EXCLUDED.updated_at;

------------------------------------------------------------------------
-- 6. Survivor and Lane Scout count only reports that score.
--
-- They used to count every tap, so a rider standing at a corner could
-- tap their way to 400 points per ride. Re-derive both from the scored
-- reports, using the same tiers as src/lib/achievements.ts.
------------------------------------------------------------------------
DELETE FROM achievement_events
 WHERE ride_uuid IS NOT NULL
   AND achievement_id IN ('survivor', 'lane-scout');

WITH counts AS (
  SELECT rse.ride_uuid, rse.user_id, rse.created_at AS started_at,
         COUNT(*) FILTER (WHERE rse.source = 'close-call') AS close_calls,
         COUNT(*) FILTER (WHERE o.is_public_eligible AND o.kind = 'blocked-lane') AS blocked_lanes
    FROM report_score_events rse
    LEFT JOIN other_events o
      ON rse.source = 'other'
     AND o.ride_uuid = rse.ride_uuid
     AND o.event_uuid = rse.event_uuid
   WHERE rse.withdrawn_at IS NULL
   GROUP BY rse.ride_uuid, rse.user_id, rse.created_at
)
INSERT INTO achievement_events
  (user_id, ride_uuid, achievement_id, points, threshold, created_at)
SELECT user_id, ride_uuid, 'survivor',
       CASE WHEN close_calls >= 4 THEN 400 WHEN close_calls >= 2 THEN 200 ELSE 100 END,
       CASE WHEN close_calls >= 4 THEN 4   WHEN close_calls >= 2 THEN 2   ELSE 1   END,
       started_at
  FROM counts WHERE close_calls >= 1
UNION ALL
SELECT user_id, ride_uuid, 'lane-scout',
       CASE WHEN blocked_lanes >= 5 THEN 400 WHEN blocked_lanes >= 3 THEN 200 ELSE 100 END,
       CASE WHEN blocked_lanes >= 5 THEN 5   WHEN blocked_lanes >= 3 THEN 3   ELSE 1   END,
       started_at
  FROM counts WHERE blocked_lanes >= 1;

UPDATE user_scores us
   SET achievement_points = COALESCE(
         (SELECT SUM(points) FROM achievement_events ae WHERE ae.user_id = us.user_id), 0),
       updated_at = now();
