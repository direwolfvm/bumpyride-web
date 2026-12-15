import { pool } from '@/db';
import { loadRideScores } from '@/lib/ride-scores';

// Read-side queries for the website's route pages. Routes are private:
// every query here is scoped to the signed-in user.

export type RouteSummary = {
  id: string;
  name: string;
  listed: number;      // rides the app has on the route
  synced: number;      // of those, rides bumpyride.me has
  lastRiddenAt: Date | null;
  avgDurationSec: number | null;
  avgDistanceM: number | null;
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
  }>(
    `SELECT ro.id, ro.name,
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

export type RouteRide = {
  rideUuid: string;
  title: string;
  startedAt: Date;
  durationSec: number;
  distanceM: number;
  avgBumpiness: number;
  points: number;       // cells + scored reports, what the ride earned
  reports: number;      // close calls + logged events recorded
};

export type RouteDetail = {
  id: string;
  name: string;
  createdAt: string;
  listed: number;
  rides: RouteRide[];   // oldest first
};

/** One route with its synced rides, or null if it isn't the user's. */
export async function loadRouteDetail(
  userId: string,
  routeId: string,
): Promise<RouteDetail | null> {
  const route = await pool.query<{ id: string; name: string; created_at: string; listed: number }>(
    `SELECT id, name, doc->>'createdAt' AS created_at,
            jsonb_array_length(doc->'rideIDs') AS listed
       FROM routes WHERE user_id = $1 AND id = $2`,
    [userId, routeId],
  );
  const r = route.rows[0];
  if (!r) return null;

  const rides = await pool.query<{
    ride_uuid: string;
    title: string;
    started_at: Date;
    duration_sec: number;
    distance_m: number;
    avg_bumpiness: number;
    reports: string;
  }>(
    `SELECT rd.ride_uuid, rd.title, rd.started_at,
            EXTRACT(EPOCH FROM (rd.ended_at - rd.started_at))::float8 AS duration_sec,
            rd.distance_m, rd.avg_bumpiness,
            (SELECT COUNT(*) FROM close_call_events c WHERE c.ride_uuid = rd.ride_uuid)
          + (SELECT COUNT(*) FROM other_events o WHERE o.ride_uuid = rd.ride_uuid) AS reports
       FROM route_rides rr
       JOIN rides rd ON rd.ride_uuid = rr.ride_uuid AND rd.user_id = rr.user_id
      WHERE rr.user_id = $1 AND rr.route_id = $2
      ORDER BY rd.started_at`,
    [userId, routeId],
  );
  const scores = await loadRideScores(
    userId,
    rides.rows.map((x) => x.ride_uuid),
  );
  return {
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    listed: Number(r.listed),
    rides: rides.rows.map((x) => {
      const s = scores.get(x.ride_uuid);
      return {
        rideUuid: x.ride_uuid,
        title: x.title,
        startedAt: x.started_at,
        durationSec: Number(x.duration_sec),
        distanceM: Number(x.distance_m),
        avgBumpiness: Number(x.avg_bumpiness),
        points: s ? s.totalPoints + s.reportPoints : 0,
        reports: Number(x.reports),
      };
    }),
  };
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
