import type { PoolClient } from 'pg';
import { CELL_LAT_DEG, CELL_LON_DEG } from '@/lib/bump-grid';

// Points for reports: close calls and logged events (built-in or
// custom). Reporting is real work — slowing down to log a blocked lane
// is what makes the safety layers worth anything — but a button that
// pays per tap invites tapping. So a report scores only when it looks
// like something a rider saw while riding:
//
//   1. MOVING      the nearest GPS fix to the tap was doing at least
//                  REPORT_MIN_SPEED_MPS. Standing at a corner tapping
//                  earns nothing. CLOSE CALLS ARE EXEMPT: a driver
//                  cutting you off at a red light is a real close call,
//                  and rules 2 and 3 already stop them being farmed
//                  (one per 20 ft, at most 2 per km ridden).
//   2. NEW CELL    it is the first report in its 20 ft cell on this
//                  ride. Five taps on one pothole are one report.
//   3. ALLOWANCE   the ride has an allowance of REPORTS_PER_KM per km
//                  ridden (at least one), used up in tap order. So
//                  nobody can earn more than 50 points per km from
//                  reporting, whatever the label says — which is why
//                  custom kinds can score like built-in ones.
//
// Replayed against a real 358-ride corpus (649 taps), these rules
// score 647. The 2 that miss are Video Sync markers (a custom kind the
// clip tool uses) tapped while standing still.
//
// These rules decide only what SCORES. Every report is stored and
// shown exactly as before.
//
// Report scores depend only on the ride's own content — never on other
// riders — so they are re-derivable at any time. They still follow the
// finality pattern of score_events (a report that scored keeps the
// points it was awarded) and its withdraw / restore lifecycle.
//
// The same SQL, run over every ride at once, is in migration 0025.
// Keep the two in step.

export const REPORT_POINTS = 25;
export const REPORT_MIN_SPEED_MPS = 1;
export const REPORTS_PER_KM = 2;

// Qualifying reports for the rides in $1 (uuid[]). One row per report
// that scores: (ride_uuid, source, event_uuid, user_id, started_at).
const QUALIFYING_REPORTS = `
  WITH taps AS (
    SELECT c.ride_uuid, 'close-call'::text AS source, c.event_uuid,
           c.timestamp, c.latitude, c.longitude
      FROM close_call_events c
     WHERE c.ride_uuid = ANY($1::uuid[])
    UNION ALL
    SELECT o.ride_uuid, 'other'::text, o.event_uuid,
           o.timestamp, o.latitude, o.longitude
      FROM other_events o
     WHERE o.ride_uuid = ANY($1::uuid[])
  ),
  moving AS (
    SELECT t.*,
           floor(t.longitude / ${CELL_LON_DEG}::float8)::int AS ix,
           floor(t.latitude  / ${CELL_LAT_DEG}::float8)::int AS iy
      FROM taps t
     WHERE t.source = 'close-call'
        OR (SELECT rp.speed FROM ride_points rp
             WHERE rp.ride_uuid = t.ride_uuid
             ORDER BY abs(EXTRACT(EPOCH FROM (rp.timestamp - t.timestamp))), rp.idx
             LIMIT 1) >= ${REPORT_MIN_SPEED_MPS}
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
  SELECT n.ride_uuid, n.source, n.event_uuid, r.user_id, r.started_at
    FROM numbered n
    JOIN rides r ON r.ride_uuid = n.ride_uuid
   WHERE n.nth_on_ride <= GREATEST(1, floor(r.distance_m / 1000.0 * ${REPORTS_PER_KM}))
`;

/**
 * Reconcile report scores for the given rides, all owned by `userId`
 * and all eligible (sharing on, not pocket mode — the caller decides).
 *
 *   - reports that no longer qualify (trimmed off, deleted) lose
 *     their row
 *   - reports that already scored keep their points
 *   - newly qualifying reports score REPORT_POINTS
 *
 * Does not refresh the user_scores cache; the caller does.
 */
export async function scoreRideReports(
  client: PoolClient,
  userId: string,
  rideUuids: readonly string[],
): Promise<void> {
  if (rideUuids.length === 0) return;
  const ids = [...rideUuids];
  await client.query(
    `WITH q AS (${QUALIFYING_REPORTS})
     DELETE FROM report_score_events rse
      WHERE rse.ride_uuid = ANY($1::uuid[])
        AND NOT EXISTS (
          SELECT 1 FROM q
           WHERE q.ride_uuid = rse.ride_uuid
             AND q.source = rse.source
             AND q.event_uuid = rse.event_uuid
        )`,
    [ids],
  );
  await client.query(
    `WITH q AS (${QUALIFYING_REPORTS})
     INSERT INTO report_score_events
       (user_id, ride_uuid, source, event_uuid, points, created_at)
     SELECT q.user_id, q.ride_uuid, q.source, q.event_uuid, ${REPORT_POINTS}, q.started_at
       FROM q
      WHERE q.user_id = $2::uuid
     ON CONFLICT (ride_uuid, source, event_uuid) DO NOTHING`,
    [ids, userId],
  );
}

/** Drop every report score on a ride that is no longer eligible. */
export async function clearRideReports(
  client: PoolClient,
  rideUuid: string,
): Promise<void> {
  await client.query('DELETE FROM report_score_events WHERE ride_uuid = $1', [
    rideUuid,
  ]);
}

/** Sharing turned off: withdraw, keeping the rows for a later restore. */
export async function withdrawUserReportScores(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(
    `UPDATE report_score_events SET withdrawn_at = now()
      WHERE user_id = $1 AND withdrawn_at IS NULL`,
    [userId],
  );
}

/** Sharing turned back on: restore exactly what was awarded. */
export async function restoreUserReportScores(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(
    `UPDATE report_score_events SET withdrawn_at = NULL
      WHERE user_id = $1 AND withdrawn_at IS NOT NULL`,
    [userId],
  );
}
