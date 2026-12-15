import { pool } from '@/db';

// Read-side queries for the website's route list. Routes are private:
// every query here is scoped to the signed-in user. The route page's
// statistics are in route-stats.ts.

export type RouteSummary = {
  id: string;
  name: string;
  listed: number;      // rides the app has on the route
  synced: number;      // of those, rides bumpyride.me has
  lastRiddenAt: Date | null;
  avgDurationSec: number | null;
  avgDistanceM: number | null;
  createdAt: string;
  pairedRouteId: string | null; // as sent; the caller checks it is mutual
};

/** The user's routes, busiest first (as the app lists them). */
export async function listRoutes(userId: string): Promise<RouteSummary[]> {
  const res = await pool.query<{
    id: string;
    name: string;
    listed: number;
    synced: string;
    last_ridden_at: Date | null;
    avg_sec: number | null;
    avg_m: number | null;
    created_at: string | null;
    paired: string | null;
  }>(
    `SELECT ro.id, ro.name,
            ro.doc->>'createdAt' AS created_at,
            ro.doc->>'pairedRouteID' AS paired,
            jsonb_array_length(ro.doc->'rideIDs') AS listed,
            COUNT(r.ride_uuid) AS synced,
            MAX(r.started_at) AS last_ridden_at,
            AVG(EXTRACT(EPOCH FROM (r.ended_at - r.started_at)))::float8 AS avg_sec,
            AVG(r.distance_m)::float8 AS avg_m
       FROM routes ro
       LEFT JOIN route_rides rr ON rr.user_id = ro.user_id AND rr.route_id = ro.id
       LEFT JOIN rides r ON r.ride_uuid = rr.ride_uuid AND r.user_id = ro.user_id
      WHERE ro.user_id = $1
      GROUP BY ro.id, ro.name, ro.doc, ro.position
      ORDER BY jsonb_array_length(ro.doc->'rideIDs') DESC, ro.position`,
    [userId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    name: r.name,
    listed: Number(r.listed),
    synced: Number(r.synced),
    lastRiddenAt: r.last_ridden_at,
    avgDurationSec: r.avg_sec,
    avgDistanceM: r.avg_m,
    createdAt: r.created_at ?? '',
    pairedRouteId: r.paired ? r.paired.toLowerCase() : null,
  }));
}

/** How many of the user's rides are on no route. */
export async function countRidesOffRoute(userId: string): Promise<number> {
  const res = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM rides r
      WHERE r.user_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM route_rides rr
           WHERE rr.user_id = r.user_id AND rr.ride_uuid = r.ride_uuid
        )`,
    [userId],
  );
  return Number(res.rows[0]?.n ?? 0);
}

/** The route a ride is on, if any. */
export async function routeOfRide(
  userId: string,
  rideUuid: string,
): Promise<{ id: string; name: string } | null> {
  const res = await pool.query<{ id: string; name: string }>(
    `SELECT ro.id, ro.name
       FROM route_rides rr
       JOIN routes ro ON ro.user_id = rr.user_id AND ro.id = rr.route_id
      WHERE rr.user_id = $1 AND rr.ride_uuid = $2`,
    [userId, rideUuid],
  );
  return res.rows[0] ?? null;
}
