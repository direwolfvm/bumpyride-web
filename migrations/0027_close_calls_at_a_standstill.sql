-- Close calls score even when the rider was stopped.
--
-- 0025 scored a report only if the rider was moving (>= 1 m/s at the
-- nearest GPS fix). For close calls that was wrong: a driver cutting
-- you off at a red light is a real close call. The other two rules
-- (first report in its 20 ft cell on the ride, at most 2 reports per km
-- ridden) already stop them being farmed, so close calls are now exempt
-- from the moving rule. Logged events still need it.
--
-- This re-derives every report score under the new rule, so it is
-- correct whether or not 0025 has already run here. Report scores
-- depend only on each ride's own content, so re-deriving them can't be
-- moved by other riders; a report that still qualifies keeps its row.
-- The live rule is in src/lib/report-scoring.ts.
--
-- Scope: riders who share publicly, rides not in pocket mode — the
-- same as 0025. Opted-out riders are re-derived when they opt back in
-- (backfillUserScores).

CREATE TEMP TABLE qualifying_reports AS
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
   WHERE e.source = 'close-call'
      OR (SELECT rp.speed FROM ride_points rp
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
SELECT user_id, ride_uuid, source, event_uuid, started_at
  FROM numbered
 WHERE nth_on_ride <= GREATEST(1, floor(distance_m / 1000.0 * 2));

-- Reports on eligible rides that no longer qualify (a stationary close
-- call can use up allowance a later report had).
DELETE FROM report_score_events rse
 USING rides r, users u
 WHERE r.ride_uuid = rse.ride_uuid
   AND u.id = r.user_id
   AND u.share_to_public_map
   AND r.pocket_mode IS DISTINCT FROM TRUE
   AND NOT EXISTS (
     SELECT 1 FROM qualifying_reports q
      WHERE q.ride_uuid = rse.ride_uuid
        AND q.source = rse.source
        AND q.event_uuid = rse.event_uuid
   );

INSERT INTO report_score_events
  (user_id, ride_uuid, source, event_uuid, points, created_at)
SELECT user_id, ride_uuid, source, event_uuid, 25, started_at
  FROM qualifying_reports
ON CONFLICT (ride_uuid, source, event_uuid) DO NOTHING;

-- Report cache, for every rider with a score row.
UPDATE user_scores us
   SET report_points = COALESCE(r.points, 0),
       report_count  = COALESCE(r.n, 0),
       updated_at    = now()
  FROM (SELECT u.user_id, SUM(rse.points) AS points, COUNT(rse.event_uuid) AS n
          FROM user_scores u
          LEFT JOIN report_score_events rse
            ON rse.user_id = u.user_id AND rse.withdrawn_at IS NULL
         GROUP BY u.user_id) r
 WHERE r.user_id = us.user_id;

-- Survivor and Lane Scout follow the scored reports (same tiers as
-- src/lib/achievements.ts and migration 0025).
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

DROP TABLE qualifying_reports;
