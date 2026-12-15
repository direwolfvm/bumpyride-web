import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from '@/db';

// Routes (iOS 2.4, bumpy-ride/docs/ROUTES.md): named paths a rider takes
// more than once. The phone owns them. It sends its whole routes.json
// array to PUT /api/me/routes after every change and reads it back from
// GET to restore; the website only displays them.
//
// PRIVATE. A route's endpoints are effectively a home and a workplace.
// Never read these tables from a public surface.
//
// Storage (migration 0028): each route object is kept whole in
// routes.doc, so fields a newer app adds round-trip untouched, and
// route_rides indexes which ride is on which route for queries and to
// enforce "a ride is on at most one route".

export const MAX_ROUTES = 500;
export const MAX_RIDES_PER_ROUTE = 10_000;
export const MAX_CELLS_PER_ROUTE = 20_000;
export const MAX_ROUTES_BODY_BYTES = 5 * 1024 * 1024;

// The route's path summary (RouteSignature on iOS). Loose: unknown keys
// a newer app adds are kept.
const referenceSchema = z.looseObject({
  startLatitude: z.number().min(-90).max(90),
  startLongitude: z.number().min(-180).max(180),
  endLatitude: z.number().min(-90).max(90),
  endLongitude: z.number().min(-180).max(180),
  lengthMeters: z.number().min(0),
  // 150 m squares packed as (y << 32) | (x & 0xFFFFFFFF); always within
  // ±2^49, so exact as JSON numbers.
  cells: z.array(z.number().int().refine(Number.isSafeInteger)).max(MAX_CELLS_PER_ROUTE),
});

export const routeSchema = z.looseObject({
  id: z.string().uuid(),
  name: z
    .string()
    .min(1)
    .max(100)
    .refine((s) => s.trim().length > 0, { message: 'name must not be blank' }),
  // Kept as the exact string sent: Foundation's .iso8601 decoder rejects
  // fractional seconds, so re-formatting it could break the app's read.
  createdAt: z.string().datetime({ offset: true }),
  rideIDs: z.array(z.string().uuid()).max(MAX_RIDES_PER_ROUTE),
  // Optional: a route made from a ride too short to have a path (under
  // 800 m or 20 fixes) is saved without one. Requiring it refused that
  // rider's whole routes file, so none of their routes synced. Nothing
  // on the server reads it.
  reference: referenceSchema.nullish(),
  // The same trip the other way (iOS 2.4 T4, ROUTE_PAIRS_WEB_HANDOFF.md).
  // Each route of a pair names the other; routeSetProblems checks that.
  pairedRouteID: z.string().uuid().nullish(),
});

export const routesSchema = z.array(routeSchema).max(MAX_ROUTES);

export type RouteDoc = z.infer<typeof routeSchema>;

/**
 * Rules the schema can't express: route ids unique, every ride on at
 * most one route, and every pair link mutual (ids compared
 * case-insensitively — iOS sends uppercase). Returns human-readable
 * problems; empty means valid.
 *
 * A pair is two routes that each name the other. Whether they really
 * run opposite ways is the app's judgment; only the link is checked.
 */
export function routeSetProblems(routes: readonly RouteDoc[]): string[] {
  const problems: string[] = [];
  const routeIds = new Set<string>();
  const rideOwner = new Map<string, string>();
  const partnerOf = new Map<string, string>();
  for (const r of routes) {
    if (r.pairedRouteID) partnerOf.set(r.id.toLowerCase(), r.pairedRouteID.toLowerCase());
  }
  for (const r of routes) {
    if (!r.pairedRouteID) continue;
    const me = r.id.toLowerCase();
    const partner = r.pairedRouteID.toLowerCase();
    if (partner === me) {
      problems.push(`route ${r.id} is paired with itself`);
    } else if (!routes.some((x) => x.id.toLowerCase() === partner)) {
      problems.push(`route ${r.id} is paired with ${r.pairedRouteID}, which is not in this file`);
    } else if (partnerOf.get(partner) !== me) {
      problems.push(`route ${r.id} is paired with ${r.pairedRouteID}, which does not name it back`);
    }
  }
  for (const r of routes) {
    const rid = r.id.toLowerCase();
    if (routeIds.has(rid)) problems.push(`route ${r.id} appears more than once`);
    routeIds.add(rid);
    for (const ride of r.rideIDs) {
      const key = ride.toLowerCase();
      const other = rideOwner.get(key);
      if (other === undefined) {
        rideOwner.set(key, r.id);
      } else if (other === r.id) {
        problems.push(`ride ${ride} is listed twice on route ${r.id}`);
      } else {
        problems.push(`ride ${ride} is on two routes (${other} and ${r.id})`);
      }
      if (problems.length >= 20) return problems;
    }
  }
  return problems;
}

/** The routes array as the app sent it, in its order, and its version. */
export async function loadRoutes(
  userId: string,
): Promise<{ routes: RouteDoc[]; version: number }> {
  const [docs, set] = await Promise.all([
    pool.query<{ doc: RouteDoc }>(
      'SELECT doc FROM routes WHERE user_id = $1 ORDER BY position',
      [userId],
    ),
    pool.query<{ version: string }>(
      'SELECT version FROM route_sets WHERE user_id = $1',
      [userId],
    ),
  ]);
  return {
    routes: docs.rows.map((r) => r.doc),
    version: Number(set.rows[0]?.version ?? 0),
  };
}

export type ReplaceResult =
  | { ok: true; version: number }
  | { ok: false; conflict: true; version: number };

/**
 * Replace the user's whole route set. `ifMatch` is the version the
 * caller last saw (null = unconditional). Runs in one transaction, with
 * the user's route_sets row locked so two devices can't interleave.
 */
export async function replaceRoutes(
  userId: string,
  routes: readonly RouteDoc[],
  ifMatch: number | null,
): Promise<ReplaceResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO route_sets (user_id, version) VALUES ($1, 0)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
    const cur = await client.query<{ version: string }>(
      'SELECT version FROM route_sets WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    const current = Number(cur.rows[0].version);
    if (ifMatch !== null && ifMatch !== current) {
      await client.query('ROLLBACK');
      return { ok: false, conflict: true, version: current };
    }

    await deleteRoutesIn(client, userId);
    if (routes.length > 0) {
      await client.query(
        `INSERT INTO routes (user_id, id, name, position, doc)
         SELECT $1, r.id, r.name, (r.n - 1)::int, r.doc
           FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) WITH ORDINALITY AS r(id, name, doc, n)`,
        [
          userId,
          routes.map((r) => r.id),
          routes.map((r) => r.name),
          routes.map((r) => JSON.stringify(r)),
        ],
      );
      const routeIds: string[] = [];
      const rideIds: string[] = [];
      const positions: number[] = [];
      for (const r of routes) {
        r.rideIDs.forEach((ride, i) => {
          routeIds.push(r.id);
          rideIds.push(ride);
          positions.push(i);
        });
      }
      if (rideIds.length > 0) {
        await client.query(
          `INSERT INTO route_rides (user_id, route_id, ride_uuid, position)
           SELECT $1, x.route_id, x.ride_uuid, x.pos
             FROM unnest($2::uuid[], $3::uuid[], $4::int[]) AS x(route_id, ride_uuid, pos)`,
          [userId, routeIds, rideIds, positions],
        );
      }
    }
    // Drop cached profiles of routes that no longer exist, and pair
    // profiles of routes that are no longer paired.
    await client.query(
      `DELETE FROM route_profile_cache
        WHERE user_id = $1 AND NOT (route_id = ANY($2::uuid[]))`,
      [userId, routes.map((r) => r.id)],
    );
    await client.query(
      `DELETE FROM route_pair_profile_cache
        WHERE user_id = $1 AND NOT (route_id = ANY($2::uuid[]))`,
      [userId, routes.filter((r) => r.pairedRouteID).map((r) => r.id)],
    );
    const next = await client.query<{ version: string }>(
      `UPDATE route_sets SET version = version + 1, updated_at = now()
        WHERE user_id = $1 RETURNING version`,
      [userId],
    );
    await client.query('COMMIT');
    return { ok: true, version: Number(next.rows[0].version) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Remove every route the user has (route_rides cascade). */
async function deleteRoutesIn(client: PoolClient, userId: string): Promise<void> {
  await client.query('DELETE FROM routes WHERE user_id = $1', [userId]);
}

/**
 * Clear-data / delete-account: routes are server data like rides, and
 * must never follow rides to an anonymized owner. The version resets
 * too, so a device's next PUT with its old version gets a 412 and reads
 * the now-empty set before writing.
 */
export async function clearUserRoutes(client: PoolClient, userId: string): Promise<void> {
  await deleteRoutesIn(client, userId);
  await client.query('DELETE FROM route_sets WHERE user_id = $1', [userId]);
  // The cached profiles hold the route's track.
  await client.query('DELETE FROM route_profile_cache WHERE user_id = $1', [userId]);
  await client.query('DELETE FROM route_pair_profile_cache WHERE user_id = $1', [userId]);
}

/** Parse an If-Match / If-None-Match value into a version, if it is one. */
export function parseVersionTag(header: string | null): number | 'any' | null {
  if (header === null) return null;
  const v = header.trim();
  if (v === '*') return 'any';
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(v);
  return m ? Number(m[1]) : NaN;
}

export const versionTag = (version: number) => `"${version}"`;
