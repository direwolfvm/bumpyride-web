import { pool } from '@/db';

// Per-ride score, in the shape of GET /api/rides/{id}/score (see
// bumpyride/docs/PER_RIDE_SCORE_WEB_HANDOFF.md). Shared by that route
// and the batch POST /api/rides/scores, so the two can't drift.
//
// totalPoints is cell points only; the breakdown sums to it, as
// "count x fixed points" per key. reportPoints / reportCount are the
// ride's scored close calls + logged events. Withdrawn rows (sharing
// off) count for nothing.

export type RideScore = {
  rideId: string;
  totalPoints: number;
  breakdown: {
    firstEver: number;
    firstForYou: number;
    staleRefresh: number;
    homeTurf3: number;
    homeTurf2: number;
    repeat: number;
  };
  reportPoints: number;
  reportCount: number;
  // At least one cell row exists: false for pocket-mode rides and rides
  // synced while sharing was off.
  eligible: boolean;
};

/**
 * Scores for the caller's own rides among `rideIds`, keyed by lowercase
 * ride UUID. Rides that don't exist or belong to someone else are
 * simply absent.
 */
export async function loadRideScores(
  userId: string,
  rideIds: readonly string[],
): Promise<Map<string, RideScore>> {
  const out = new Map<string, RideScore>();
  if (rideIds.length === 0) return out;
  const res = await pool.query<{
    ride_uuid: string;
    total: number;
    first_ever: number;
    first_for_you: number;
    refreshed: number;
    home_turf_3: number;
    home_turf_2: number;
    repeat: number;
    report_points: number;
    report_count: number;
  }>(
    `SELECT r.ride_uuid,
            COALESCE(c.total, 0)::int         AS total,
            COALESCE(c.first_ever, 0)::int    AS first_ever,
            COALESCE(c.first_for_you, 0)::int AS first_for_you,
            COALESCE(c.refreshed, 0)::int     AS refreshed,
            COALESCE(c.home_turf_3, 0)::int   AS home_turf_3,
            COALESCE(c.home_turf_2, 0)::int   AS home_turf_2,
            COALESCE(c.repeat, 0)::int        AS repeat,
            COALESCE(p.points, 0)::int        AS report_points,
            COALESCE(p.n, 0)::int             AS report_count
       FROM rides r
       LEFT JOIN LATERAL (
         SELECT SUM(se.points) AS total,
                COUNT(*) FILTER (WHERE se.tier = 'first_ever')    AS first_ever,
                COUNT(*) FILTER (WHERE se.tier = 'first_for_you') AS first_for_you,
                COUNT(*) FILTER (WHERE se.tier = 'refreshed')     AS refreshed,
                COUNT(*) FILTER (WHERE se.tier = 'home_turf_3')   AS home_turf_3,
                COUNT(*) FILTER (WHERE se.tier = 'home_turf_2')   AS home_turf_2,
                COUNT(*) FILTER (WHERE se.tier = 'repeat')        AS repeat
           FROM score_events se
          WHERE se.ride_uuid = r.ride_uuid AND se.withdrawn_at IS NULL
       ) c ON TRUE
       LEFT JOIN LATERAL (
         SELECT SUM(x.points) AS points, COUNT(*) AS n
           FROM report_score_events x
          WHERE x.ride_uuid = r.ride_uuid AND x.withdrawn_at IS NULL
       ) p ON TRUE
      WHERE r.user_id = $1 AND r.ride_uuid = ANY($2::uuid[])`,
    [userId, rideIds],
  );
  for (const row of res.rows) {
    const total = Number(row.total);
    out.set(row.ride_uuid, {
      rideId: row.ride_uuid,
      totalPoints: total,
      breakdown: {
        firstEver: Number(row.first_ever),
        firstForYou: Number(row.first_for_you),
        staleRefresh: Number(row.refreshed),
        homeTurf3: Number(row.home_turf_3),
        homeTurf2: Number(row.home_turf_2),
        repeat: Number(row.repeat),
      },
      reportPoints: Number(row.report_points),
      reportCount: Number(row.report_count),
      eligible: total > 0,
    });
  }
  return out;
}
