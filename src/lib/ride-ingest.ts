import type { PoolClient } from 'pg';
import type { RidePayload } from '@/lib/ride-schema';
import { CELL_LAT_DEG, CELL_LON_DEG, gridIndex } from '@/lib/bump-grid';
import {
  isPublicEligible,
  OTHER_EVENT_MAX_CUSTOM_KINDS_PER_ACCOUNT,
} from '@/lib/other-events';
import {
  awardMilestones,
  RIDE_CELL_STATS_SQL,
  RIDE_REPORT_STATS_SQL,
  awardRideAchievements,
  HIGH_BUMP_G,
  refreshAchievementPoints,
  type Award,
} from '@/lib/achievements';
import { clearRideReports, scoreRideReports } from '@/lib/report-scoring';
import { recomputeRideScore } from '@/lib/scoring';
import {
  computeRideWeatherStats,
  galeForceMph,
  type RideWeatherStats,
} from '@/lib/weather';

// Shared ride-ingest pipeline. POST /api/sync/ride (iOS uploads) and
// POST /api/me/rides/[ride]/edit (web trim/split) both funnel through
// applyRideUpload so every write path maintains the same invariants:
// bump_cells deltas, bump_cell_contributors, wipe-and-replace event
// arrays, cell-discovery scoring, and per-ride achievements.
//
// The caller owns the transaction (BEGIN/COMMIT/ROLLBACK) — a split
// runs two applies atomically inside one transaction.

const EARTH_RADIUS_M = 6_371_000;

function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

type CellDelta = { ix: number; iy: number; sumDelta: number; countDelta: number };

/**
 * Add or subtract a ride's points to the per-cell delta map.
 * `sign` is +1 to add the points, -1 to subtract. Pocket-mode rides
 * don't contribute to the public aggregate today, so there's no gain
 * multiplier here — the calibration lives in the personal-map SQL
 * (see /api/tiles/user/...) instead.
 */
function accumulateDeltas(
  deltas: Map<string, CellDelta>,
  points: { latitude: number; longitude: number; bumpiness: number }[],
  sign: 1 | -1,
) {
  for (const p of points) {
    const { ix, iy } = gridIndex(p.latitude, p.longitude);
    const key = `${ix}:${iy}`;
    const existing = deltas.get(key);
    const sumStep = sign * p.bumpiness;
    if (existing) {
      existing.sumDelta += sumStep;
      existing.countDelta += sign;
    } else {
      deltas.set(key, {
        ix,
        iy,
        sumDelta: sumStep,
        countDelta: sign,
      });
    }
  }
}

export function summarizeRide(payload: RidePayload) {
  let distanceM = 0;
  let maxBumpiness = 0;
  let sumBumpiness = 0;
  for (let i = 0; i < payload.points.length; i++) {
    const p = payload.points[i];
    if (p.bumpiness > maxBumpiness) maxBumpiness = p.bumpiness;
    sumBumpiness += p.bumpiness;
    if (i > 0) {
      const prev = payload.points[i - 1];
      distanceM += haversineMeters(
        prev.latitude,
        prev.longitude,
        p.latitude,
        p.longitude,
      );
    }
  }
  const avgBumpiness =
    payload.points.length > 0 ? sumBumpiness / payload.points.length : 0;
  return { distanceM, maxBumpiness, avgBumpiness };
}

/**
 * Clamp a payload editedAt to server time — RIDE_EDIT_WEB_HANDOFF.md
 * allows this so a device with a fast clock can't stamp an editedAt
 * that permanently out-ranks legitimate future edits.
 */
export function clampEditedAt(editedAt: string | null | undefined): Date | null {
  if (editedAt === undefined || editedAt === null) return null;
  const parsed = new Date(editedAt);
  const now = new Date();
  return parsed > now ? now : parsed;
}

export type ApplyRideResult =
  | {
      ok: true;
      isUpdate: boolean;
      distanceM: number;
      avgBumpiness: number;
      maxBumpiness: number;
      achievementsAwarded: Award[];
    }
  | {
      ok: false;
      status: number;
      body: Record<string, unknown>;
    };

/**
 * Insert or replace one ride and every derived structure. Runs inside
 * the caller's open transaction; on `ok: false` the caller must ROLLBACK
 * (nothing before the failure point is meant to survive).
 *
 * `editedAt` is the (already clamped) content-edit stamp to store —
 * pass `new Date()` for server-side web edits, `clampEditedAt(...)`
 * of the wire value for client uploads.
 */
export async function applyRideUpload(
  client: PoolClient,
  args: {
    payload: RidePayload;
    userId: string;
    shareToPublicMap: boolean;
    contentHash: string;
    editedAt: Date | null;
  },
): Promise<ApplyRideResult> {
  const { payload, userId, shareToPublicMap, contentHash, editedAt } = args;
  const { distanceM, maxBumpiness, avgBumpiness } = summarizeRide(payload);

  const existing = await client.query<{
    ride_uuid: string;
    user_id: string;
    pocket_mode: boolean | null;
    edited_at: Date | null;
  }>(
    'SELECT ride_uuid, user_id, pocket_mode, edited_at FROM rides WHERE ride_uuid = $1 FOR UPDATE',
    [payload.id],
  );
  const isUpdate = existing.rows.length > 0;
  if (isUpdate && existing.rows[0].user_id !== userId) {
    // ride_uuid is universally unique by construction (UUID v4 in the iOS
    // app), so this collision implies a replay attempt; deny rather than
    // overwrite the legitimate owner's ride.
    return {
      ok: false,
      status: 409,
      body: { error: 'ride owned by another user' },
    };
  }

  // Edit-conflict rule (RIDE_EDIT_WEB_HANDOFF.md): if the stored copy
  // has a NEWER editedAt than the incoming payload (null = older than
  // any timestamp), the uploader is holding a stale copy — reject and
  // hand back the stored stamp so the client re-fetches instead of
  // clobbering. Equal stamps are accepted (same-edit re-upload).
  const storedEditedAt = isUpdate ? existing.rows[0].edited_at : null;
  if (
    storedEditedAt !== null &&
    (editedAt === null || storedEditedAt > editedAt)
  ) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'edit conflict',
        serverEditedAt: storedEditedAt.toISOString(),
      },
    };
  }

  // Public aggregate eligibility — a ride contributes to bump_cells if:
  //   - the user is opted in (shareToPublicMap), AND
  //   - the ride's pocket_mode is NOT TRUE (i.e. mounted OR legacy null).
  // This mirrors the iOS Bump Map's default "Mounted" filter, which
  // also buckets null with mounted (early users predating the field
  // overwhelmingly had handlebar mounts).
  //
  // Pocket-mode rides never contribute to the public aggregate today —
  // even calibrated ones. The per-rider calibration gain still applies
  // on the personal map, but the public map is calibrated-mounted-only
  // until we ship the "include calibrated pocket data" public toggle.
  // See bumpyride/docs/SCHEMA.md (legacy-null handling) and the
  // /docs/CALIBRATION.md / future-toggle notes.
  const oldPocketMode = isUpdate ? existing.rows[0].pocket_mode : null;
  const newPocketMode = payload.pocketMode ?? null;
  const oldRideEligible = shareToPublicMap && oldPocketMode !== true;
  const newRideEligible = shareToPublicMap && newPocketMode !== true;
  const wasInPublic = isUpdate && oldRideEligible;
  const willBeInPublic = newRideEligible;

  const deltas = new Map<string, CellDelta>();

  if (isUpdate) {
    const oldPoints = await client.query<{
      latitude: number;
      longitude: number;
      bumpiness: number;
    }>(
      'SELECT latitude, longitude, bumpiness FROM ride_points WHERE ride_uuid = $1',
      [payload.id],
    );
    if (wasInPublic) accumulateDeltas(deltas, oldPoints.rows, -1);
    await client.query('DELETE FROM ride_points WHERE ride_uuid = $1', [
      payload.id,
    ]);
  }

  if (willBeInPublic) accumulateDeltas(deltas, payload.points, +1);

  if (isUpdate) {
    await client.query(
      `UPDATE rides SET
         title = $2,
         started_at = $3,
         ended_at = $4,
         pocket_mode = $5,
         schema_version = $6,
         point_count = $7,
         distance_m = $8,
         max_bumpiness = $9,
         avg_bumpiness = $10,
         content_hash = $11,
         healthkit_workout_uuid = $12,
         edited_at = $13,
         updated_at = now()
       WHERE ride_uuid = $1`,
      [
        payload.id,
        payload.title,
        payload.startedAt,
        payload.endedAt,
        payload.pocketMode ?? null,
        payload.schemaVersion,
        payload.points.length,
        distanceM,
        maxBumpiness,
        avgBumpiness,
        contentHash,
        payload.healthKitWorkoutUUID ?? null,
        editedAt,
      ],
    );
  } else {
    await client.query(
      `INSERT INTO rides (
         ride_uuid, user_id, title, started_at, ended_at, pocket_mode,
         schema_version, point_count, distance_m, max_bumpiness, avg_bumpiness,
         content_hash, healthkit_workout_uuid, edited_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        payload.id,
        userId,
        payload.title,
        payload.startedAt,
        payload.endedAt,
        payload.pocketMode ?? null,
        payload.schemaVersion,
        payload.points.length,
        distanceM,
        maxBumpiness,
        avgBumpiness,
        contentHash,
        payload.healthKitWorkoutUUID ?? null,
        editedAt,
      ],
    );
  }

  for (let i = 0; i < payload.points.length; i++) {
    const p = payload.points[i];
    await client.query(
      `INSERT INTO ride_points (
         ride_uuid, idx, point_uuid, timestamp,
         latitude, longitude, speed, bumpiness, accel_window,
         horizontal_accel
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        payload.id,
        i,
        p.id,
        p.timestamp,
        p.latitude,
        p.longitude,
        p.speed,
        p.bumpiness,
        p.accelWindow,
        p.horizontalAccel ?? null,
      ],
    );
  }

  // Brake events (v3). Three states on the payload:
  //   undefined / null  -> iOS hasn't run the detector for this ride
  //                        yet. Leave whatever rows already exist
  //                        alone; flip processed only when iOS
  //                        confirms.
  //   []                -> ran, no events. Wipe any prior rows and
  //                        mark processed=true.
  //   [ ... ]           -> wipe + replace; mark processed=true.
  // The wipe is unconditional on a non-null array so a re-upload
  // that drops a previously-detected event (e.g. iOS detector tuning)
  // can shrink the set.
  if (payload.brakeEvents !== undefined && payload.brakeEvents !== null) {
    await client.query(
      'DELETE FROM brake_events WHERE ride_uuid = $1',
      [payload.id],
    );
    for (const e of payload.brakeEvents) {
      await client.query(
        `INSERT INTO brake_events (
           ride_uuid, event_uuid, timestamp,
           latitude, longitude,
           peak_deceleration_mps2, duration_seconds, category
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          payload.id,
          e.id,
          e.timestamp,
          e.latitude,
          e.longitude,
          e.peakDecelerationMPS2,
          e.durationSeconds,
          e.category ?? null,
        ],
      );
    }
    await client.query(
      'UPDATE rides SET brake_events_processed = TRUE WHERE ride_uuid = $1',
      [payload.id],
    );
  }

  // Close-call events (v3). Same wipe-and-replace pattern as brakes:
  //   undefined / null  -> ride predates the feature (or a v1.2
  //                        device is re-syncing). Leave prior rows
  //                        and the supported flag alone.
  //   []                -> feature available, user didn't tap. Wipe
  //                        any prior rows and flip supported=true.
  //   [ ... ]           -> wipe + replace; supported=true.
  // Note: unlike brakes there's no iOS-side backfill for legacy
  // rides, so the supported=false state is sticky for pre-v1.3
  // rides forever.
  if (
    payload.closeCallEvents !== undefined &&
    payload.closeCallEvents !== null
  ) {
    await client.query(
      'DELETE FROM close_call_events WHERE ride_uuid = $1',
      [payload.id],
    );
    for (const e of payload.closeCallEvents) {
      await client.query(
        `INSERT INTO close_call_events (
           ride_uuid, event_uuid, timestamp, latitude, longitude, category
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          payload.id,
          e.id,
          e.timestamp,
          e.latitude,
          e.longitude,
          e.category ?? null,
        ],
      );
    }
    await client.query(
      'UPDATE rides SET close_calls_supported = TRUE WHERE ride_uuid = $1',
      [payload.id],
    );
  }

  // Other events (iOS v2.0). Same wipe-and-replace + three-state
  // pattern as close calls. Privacy handling:
  //   - is_custom stores the CLIENT's wire value verbatim so the
  //     ride round-trips untouched on restore.
  //   - is_public_eligible is computed here (registry membership ∧
  //     NOT isCustom) and is the ONLY flag public surfaces may
  //     filter on. Registry skew (client knows a newer built-in
  //     kind than us) degrades toward privacy.
  if (payload.otherEvents !== undefined && payload.otherEvents !== null) {
    await client.query('DELETE FROM other_events WHERE ride_uuid = $1', [
      payload.id,
    ]);

    // Server-side mirror of the iOS 20-distinct-custom-kinds cap.
    // Counted over the account's wire-custom kinds (registry-skew
    // events don't count against the rider's label budget). This
    // ride's rows were just wiped, so the union below can't
    // double-count a re-upload.
    const incomingCustomKinds = new Set(
      payload.otherEvents.filter((e) => e.isCustom).map((e) => e.kind),
    );
    if (incomingCustomKinds.size > 0) {
      const existingKinds = await client.query<{ kind: string }>(
        'SELECT DISTINCT kind FROM other_events WHERE user_id = $1 AND is_custom',
        [userId],
      );
      const union = new Set(existingKinds.rows.map((r) => r.kind));
      for (const k of incomingCustomKinds) union.add(k);
      if (union.size > OTHER_EVENT_MAX_CUSTOM_KINDS_PER_ACCOUNT) {
        return {
          ok: false,
          status: 400,
          body: {
            error: `too many distinct custom event kinds; account limit is ${OTHER_EVENT_MAX_CUSTOM_KINDS_PER_ACCOUNT}`,
          },
        };
      }
    }

    for (const e of payload.otherEvents) {
      await client.query(
        `INSERT INTO other_events (
           ride_uuid, event_uuid, user_id, timestamp,
           latitude, longitude, kind, is_custom, is_public_eligible
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          payload.id,
          e.id,
          userId,
          e.timestamp,
          e.latitude,
          e.longitude,
          e.kind,
          e.isCustom,
          isPublicEligible(e.kind, e.isCustom),
        ],
      );
    }
    await client.query(
      'UPDATE rides SET other_events_supported = TRUE WHERE ride_uuid = $1',
      [payload.id],
    );
  }

  // Weather readings (WEATHER_IOS_HANDOFF.md). Same three states as
  // the event arrays. Omitted / null is what every app that predates
  // the feature sends, including on re-uploads of rides a newer app
  // recorded, so it must leave stored readings untouched.
  if (payload.weatherSamples !== undefined && payload.weatherSamples !== null) {
    await client.query('DELETE FROM ride_weather_samples WHERE ride_uuid = $1', [
      payload.id,
    ]);
    const ws = payload.weatherSamples;
    if (ws.length > 0) {
      await client.query(
        `INSERT INTO ride_weather_samples (
           ride_uuid, idx, timestamp, temperature_c, apparent_temperature_c,
           wind_speed_mps, wind_direction_deg, wind_gust_mps, condition
         )
         SELECT $1, (s.n - 1)::int, s.ts, s.t, s.at, s.wsp, s.wd, s.wg, s.cond
           FROM unnest($2::timestamptz[], $3::float8[], $4::float8[],
                       $5::float8[], $6::float8[], $7::float8[], $8::text[])
                WITH ORDINALITY AS s(ts, t, at, wsp, wd, wg, cond, n)`,
        [
          payload.id,
          ws.map((w) => w.timestamp),
          ws.map((w) => w.temperatureC),
          ws.map((w) => w.apparentTemperatureC),
          ws.map((w) => w.windSpeedMps),
          ws.map((w) => w.windDirectionDeg),
          ws.map((w) => w.windGustMps ?? null),
          ws.map((w) => w.condition),
        ],
      );
    }
    await client.query(
      'UPDATE rides SET weather_samples_supported = TRUE WHERE ride_uuid = $1',
      [payload.id],
    );
  }

  // Weather stats, from the readings now stored and this upload's
  // points. Recomputed on every upload so a trim (on any app version)
  // re-measures against the readings the ride already has.
  let weatherStats: RideWeatherStats | null = null;
  {
    const stored = await client.query<{
      timestamp: Date;
      apparent_temperature_c: number;
      wind_speed_mps: number;
      wind_direction_deg: number;
      condition: string;
    }>(
      `SELECT timestamp, apparent_temperature_c, wind_speed_mps,
              wind_direction_deg, condition
         FROM ride_weather_samples WHERE ride_uuid = $1`,
      [payload.id],
    );
    weatherStats = computeRideWeatherStats(
      payload.points,
      stored.rows.map((r) => ({
        timestamp: r.timestamp,
        apparentTemperatureC: r.apparent_temperature_c,
        windSpeedMps: r.wind_speed_mps,
        windDirectionDeg: r.wind_direction_deg,
        condition: r.condition,
      })),
    );
    if (weatherStats) {
      await client.query(
        `INSERT INTO ride_weather_stats
           (ride_uuid, cold_m, heat_m, head6_m, head8_m, head10_m, tail8_m, covered_m, computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (ride_uuid) DO UPDATE SET
           cold_m = EXCLUDED.cold_m, heat_m = EXCLUDED.heat_m,
           head6_m = EXCLUDED.head6_m, head8_m = EXCLUDED.head8_m,
           head10_m = EXCLUDED.head10_m, tail8_m = EXCLUDED.tail8_m,
           covered_m = EXCLUDED.covered_m, computed_at = EXCLUDED.computed_at`,
        [
          payload.id,
          weatherStats.coldM,
          weatherStats.heatM,
          weatherStats.head6M,
          weatherStats.head8M,
          weatherStats.head10M,
          weatherStats.tail8M,
          weatherStats.coveredM,
        ],
      );
    } else {
      await client.query('DELETE FROM ride_weather_stats WHERE ride_uuid = $1', [
        payload.id,
      ]);
    }
  }

  // Apply bump_cells deltas. The map was built above from the
  // (wasInPublic, willBeInPublic) cases:
  //   was=T, will=T → net (new - old)         (re-sync, still eligible)
  //   was=T, will=F → -old                    (mounted → pocket, or opted out)
  //   was=F, will=T → +new                    (pocket → mounted, or opted in)
  //   was=F, will=F → empty                   (no-op)
  // so the loop below trivially handles every combination.
  //
  // The invariant we maintain:
  //   bump_cells.sum   = SUM of raw bumpiness over (ride, point) s.t.
  //                        user.share_to_public_map = TRUE
  //                        AND ride.pocket_mode IS DISTINCT FROM TRUE
  //                              (i.e. false or null)
  //   bump_cells.count = number of those points
  // Pocket-mode rides never contribute (calibration scaling is only
  // applied to the rider's personal map — see /api/tiles/user/...).
  for (const d of deltas.values()) {
    if (d.sumDelta === 0 && d.countDelta === 0) continue;
    await client.query(
      `INSERT INTO bump_cells (ix, iy, sum, count) VALUES ($1, $2, $3, $4)
       ON CONFLICT (ix, iy) DO UPDATE
         SET sum = bump_cells.sum + EXCLUDED.sum,
             count = bump_cells.count + EXCLUDED.count`,
      [d.ix, d.iy, d.sumDelta, d.countDelta],
    );
  }
  if (deltas.size > 0) {
    // A re-upload whose new points avoid a previously-touched cell can
    // drive that cell's running count to zero; drop those rows so the
    // public map doesn't keep emitting empty cells.
    await client.query('DELETE FROM bump_cells WHERE count <= 0');
  }

  // Maintain bump_cell_contributors — the distinct (cell, user) set
  // that drives the "3+ users have contributed" public-visibility
  // predicate. Two operations:
  //   (a) Add this user for every cell the new ride touches (if the
  //       new ride is eligible).
  //   (b) For every cell the old ride touched but the new one
  //       doesn't, remove this user IFF no other eligible ride of
  //       theirs still covers that cell.
  // Pocket-mode or sharing-off rides never appear in the deltas map
  // (accumulateDeltas is only called when eligible), so the set of
  // cells we care about is exactly what's in deltas.
  if (willBeInPublic) {
    const newCells = new Set<string>();
    for (const p of payload.points) {
      const { ix, iy } = gridIndex(p.latitude, p.longitude);
      newCells.add(`${ix}:${iy}`);
    }
    for (const key of newCells) {
      const [ix, iy] = key.split(':').map(Number);
      await client.query(
        `INSERT INTO bump_cell_contributors (ix, iy, user_id)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [ix, iy, userId],
      );
    }
  }

  if (wasInPublic) {
    // Collect cells the old ride used to touch. We don't have the old
    // points anymore (deleted above), so reconstruct from the deltas
    // map: any cell with a negative countDelta is one the old ride
    // contributed to. Anything with a non-negative net countDelta
    // that the new ride also touches stays; anything where the new
    // ride doesn't touch (i.e. NOT in newCells when willBeInPublic,
    // or simply every cell with negative countDelta when !will) may
    // need cleanup.
    const oldCellKeys: { ix: number; iy: number }[] = [];
    if (willBeInPublic) {
      const newKeys = new Set<string>();
      for (const p of payload.points) {
        const { ix, iy } = gridIndex(p.latitude, p.longitude);
        newKeys.add(`${ix}:${iy}`);
      }
      for (const d of deltas.values()) {
        if (!newKeys.has(`${d.ix}:${d.iy}`)) {
          oldCellKeys.push({ ix: d.ix, iy: d.iy });
        }
      }
    } else {
      // Ride went from public-eligible to not: every cell it used to
      // touch is a candidate for removal.
      for (const d of deltas.values()) {
        oldCellKeys.push({ ix: d.ix, iy: d.iy });
      }
    }
    for (const { ix, iy } of oldCellKeys) {
      // Only drop this user's contributor row if no other eligible
      // ride of theirs covers the same cell. Embed CELL_*_DEG as
      // literals — matches the sharing-toggle CTE and the
      // bump-grid.ts JS-side floor math.
      await client.query(
        `DELETE FROM bump_cell_contributors
           WHERE ix = $1 AND iy = $2 AND user_id = $3
             AND NOT EXISTS (
               SELECT 1 FROM ride_points rp
               JOIN rides r ON r.ride_uuid = rp.ride_uuid
               WHERE r.user_id = $3
                 AND r.pocket_mode IS DISTINCT FROM TRUE
                 AND floor(rp.longitude / ${CELL_LON_DEG}::float8)::int = $1
                 AND floor(rp.latitude  / ${CELL_LAT_DEG}::float8)::int = $2
             )`,
        [ix, iy, userId],
      );
    }
  }

  // Report scoring (close calls + logged events). Runs before cell
  // scoring so the user_scores refresh at the end of
  // recomputeRideScore picks up both. Same eligibility rule.
  if (willBeInPublic) {
    await scoreRideReports(client, userId, [payload.id]);
  } else {
    await clearRideReports(client, payload.id);
  }

  // Cell-discovery scoring. Re-upload keeps the tiers cells already
  // earned and scores only cells the ride did not cover before (see
  // the finality note in scoring.ts). Eligibility matches the
  // public-aggregate rule.
  {
    const cellsForScoring: { ix: number; iy: number }[] = [];
    if (willBeInPublic) {
      const seen = new Set<string>();
      for (const p of payload.points) {
        const { ix, iy } = gridIndex(p.latitude, p.longitude);
        const key = `${ix}:${iy}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cellsForScoring.push({ ix, iy });
      }
    }
    await recomputeRideScore(
      client,
      payload.id,
      userId,
      cellsForScoring,
      willBeInPublic,
      new Date(payload.startedAt),
    );
  }

  // Achievements. Per-ride awards are wiped + re-evaluated with
  // the ride (idempotent, ride-stat-driven); milestone rungs are
  // checked against the account's cumulative aggregates. Newly
  // earned awards ride back on the response so iOS can toast them.
  let achievementsAwarded: Award[] = [];
  {
    const startedAt = new Date(payload.startedAt);
    let stats = null;
    if (willBeInPublic) {
      // Event counts come from the DB (not the payload) so null
      // arrays — "leave prior rows alone" — count what's stored.
      const [scoreAgg, counts] = await Promise.all([
        client.query<{ new_cells: string; revisits: string; ride_points: string }>(
          `SELECT ${RIDE_CELL_STATS_SQL}
             FROM score_events se
            WHERE se.ride_uuid = $1 AND se.withdrawn_at IS NULL`,
          [payload.id],
        ),
        // Survivor and Lane Scout count only reports that scored (see
        // report-scoring.ts), so standing still and tapping can't farm
        // them.
        client.query<{ close_calls: string; blocked_lanes: string }>(
          `SELECT ${RIDE_REPORT_STATS_SQL}
             FROM report_score_events rse
             LEFT JOIN other_events o
               ON rse.source = 'other'
              AND o.ride_uuid = rse.ride_uuid
              AND o.event_uuid = rse.event_uuid
            WHERE rse.ride_uuid = $1 AND rse.withdrawn_at IS NULL`,
          [payload.id],
        ),
      ]);
      const durationMin =
        (new Date(payload.endedAt).getTime() - startedAt.getTime()) / 60000;
      stats = {
        distanceMi: distanceM / 1609.344,
        durationMin,
        newCells: Number(scoreAgg.rows[0]?.new_cells ?? 0),
        revisits: Number(scoreAgg.rows[0]?.revisits ?? 0),
        ridePoints: Number(scoreAgg.rows[0]?.ride_points ?? 0),
        highBumpSamples: payload.points.filter((p) => p.bumpiness >= HIGH_BUMP_G).length,
        maxBump: maxBumpiness,
        avgBump: avgBumpiness,
        closeCalls: Number(counts.rows[0]?.close_calls ?? 0),
        blockedLanes: Number(counts.rows[0]?.blocked_lanes ?? 0),
        galeForceMph: galeForceMph(weatherStats),
      };
    }
    const rideAwards = await awardRideAchievements(
      client,
      userId,
      payload.id,
      startedAt,
      stats,
    );
    const milestoneAwards = willBeInPublic
      ? await awardMilestones(client, userId, startedAt)
      : [];
    achievementsAwarded = [...rideAwards, ...milestoneAwards];
    await refreshAchievementPoints(client, userId);
  }

  return {
    ok: true,
    isUpdate,
    distanceM,
    avgBumpiness,
    maxBumpiness,
    achievementsAwarded,
  };
}
