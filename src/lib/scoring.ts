import type { PoolClient } from 'pg';
import {
  backfillUserAchievements,
  wipeUserAchievements,
} from '@/lib/achievements';
import { CELL_LAT_DEG, CELL_LON_DEG } from '@/lib/bump-grid';
import {
  restoreUserReportScores,
  scoreRideReports,
  withdrawUserReportScores,
} from '@/lib/report-scoring';

// Cell-discovery scoring primitives. Called from the ride-sync
// transaction (recomputeRideScore) and from the sharing-toggle
// transaction (wipeUserScores / backfillUserScores). All operations
// take an externally-managed PoolClient so they participate in the
// caller's transaction — the sync + toggle handlers already wrap
// everything in BEGIN/COMMIT, and scoring needs to be atomic with
// the rest of those changes.
//
// Tier ladder (also documented in migrations/0014, /0016, /0017 and
// on the /score page):
//
//   10  first user EVER to record bump data in this cell
//    5  first ride by THIS user to a cell other users already had
//    3  repeat visit to a cell whose most recent prior value — from
//       ANY user, not just this one — is more than STALE_REFRESH_DAYS
//       older than this ride. Rewards refreshing stale public data.
//    3  HOME TURF, 50+ days: a repeat visit (not stale) to a cell
//       this rider has recorded on 50 or more earlier days
//    2  HOME TURF, 25+ days: the same, from 25 earlier days
//    1  repeat visit to a cell someone measured within the window
//
// Home turf rewards the commute: the same pavement measured day after
// day is the most valuable data the map gets, and without it a rider's
// points per ride fall by two thirds once their new ground runs out.
// It is paid once per cell per DAY (see score_local_day in migration
// 0025) — a second ride through the same cell that day earns 1 — so
// it rewards showing up, not splitting a ride into ten. It reads only
// the rider's own history, so it is as final as every other tier.
//
// The tier is stored in score_events.tier. Never infer it from the
// point value: 3 points is either a refresh or 50+ day home turf.
//
// Anchoring: every gap comparison uses the RIDE's recorded time
// (rides.started_at), never the sync time, and tier checks only
// consider events from strictly-earlier ride times. So syncing a
// backlog in one batch yields the same tiers as syncing it live.
// score_events.created_at therefore stores the ride's started_at.
//
// FINALITY. Anchoring alone is not enough to make a score stable,
// because the tier ladder depends on OTHER riders' rows and that set
// changes over time. A rider who joins and backfills old rides adds
// events INSIDE the "before your ride" window; a rider who leaves
// removes them. Re-tiering an old ride against the current world
// therefore moved people's scores around for reasons that had
// nothing to do with them.
//
// So a (ride, cell) row is awarded once and never re-tiered. Scoring
// a ride again — re-upload, trim, split — only reconciles WHICH
// cells the ride covers:
//   - cells it no longer covers lose their row
//   - cells it still covers keep the points they already earned
//   - genuinely new cells are tiered against the world as it is now
// The unique index on (ride_uuid, ix, iy) does the work, via
// ON CONFLICT DO NOTHING.
//
// The other recompute path was the sharing toggle, which deleted
// every row on opt-out and re-derived them on opt-in. That is now a
// withdraw/restore pair, so a round trip returns the exact points
// originally awarded. A withdrawn row counts for nothing while it is
// withdrawn — not its owner's total, and not other riders' tier
// checks, since data that is not public should not stop anyone else
// from being the first public measurement of a cell.

// Threshold past which a repeat visit gets the refresh bonus. Keep
// this in sync with the same constant referenced in the migrations
// (0016, 0017) and the /score page copy.
export const STALE_REFRESH_DAYS = 10;

// Earlier days on record (this rider, this cell) needed for each home
// turf rate. Keep in sync with migration 0025 and the /score page.
export const HOME_TURF_DAYS = 25;
export const HOME_TURF_DEEP_DAYS = 50;

export type ScoreTier =
  | 'first_ever'
  | 'first_for_you'
  | 'refreshed'
  | 'home_turf_3'
  | 'home_turf_2'
  | 'repeat';

export const TIER_POINTS: Record<ScoreTier, number> = {
  first_ever: 10,
  first_for_you: 5,
  refreshed: 3,
  home_turf_3: 3,
  home_turf_2: 2,
  repeat: 1,
};

/**
 * Withdraw the user's score_events and refresh the cache. Used by the
 * sharing toggle when the user opts out.
 *
 * The rows are kept, not deleted, so opting back in restores the exact
 * points originally awarded (see backfillUserScores). While withdrawn
 * they are invisible everywhere: excluded from the owner's total, and
 * excluded from every other rider's tier check.
 */
export async function wipeUserScores(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(
    `UPDATE score_events SET withdrawn_at = now()
      WHERE user_id = $1 AND withdrawn_at IS NULL`,
    [userId],
  );
  await withdrawUserReportScores(client, userId);
  // Achievements share the score lifecycle — opting out resets both.
  // They are derived from score_events, so restoring the rows on
  // opt-in reproduces the same awards.
  await wipeUserAchievements(client, userId);
  await refreshUserScoreCache(client, userId);
}

/**
 * Reconcile score_events for a single ride against the cells it now
 * covers, WITHOUT re-tiering cells it already earned.
 *
 *   - cells the ride no longer covers   -> row removed
 *   - cells it still covers             -> points left exactly as awarded
 *   - cells not scored before           -> tiered against the world now,
 *                                          anchored to startedAt
 *
 * That makes a re-upload, trim or split affect only what actually
 * changed, and makes another rider joining or leaving unable to move
 * this ride's score at all. See the finality note at the top.
 *
 * `cells` is the set of unique 20 ft cells the ride touches.
 * `startedAt` is the ride's recorded start time — all gap math is
 * anchored to it. An ineligible ride (sharing off, pocket-mode, or no
 * cells) keeps no rows: that reflects the ride's own content rather
 * than the state of the world, so it is safe to drop them.
 */
export async function recomputeRideScore(
  client: PoolClient,
  rideUuid: string,
  userId: string,
  cells: ReadonlyArray<{ ix: number; iy: number }>,
  isEligible: boolean,
  startedAt: Date,
): Promise<void> {
  const ixs = cells.map((c) => c.ix);
  const iys = cells.map((c) => c.iy);

  if (!isEligible || cells.length === 0) {
    await client.query('DELETE FROM score_events WHERE ride_uuid = $1', [
      rideUuid,
    ]);
    await refreshUserScoreCache(client, userId);
    return;
  }

  // Drop rows for cells this ride no longer covers (a trim or a
  // re-upload with a different track). Everything else survives with
  // the points it already has.
  await client.query(
    `DELETE FROM score_events se
      WHERE se.ride_uuid = $1
        AND NOT EXISTS (
          SELECT 1 FROM unnest($2::int[], $3::int[]) AS nc(ix, iy)
           WHERE nc.ix = se.ix AND nc.iy = se.iy
        )`,
    [rideUuid, ixs, iys],
  );

  // Tier only the cells that have no row yet. ON CONFLICT DO NOTHING
  // is what makes an already-awarded cell final: the CASE below never
  // gets a chance to re-decide it.
  //
  // The subqueries see the table state BEFORE this INSERT applies
  // (standard SQL), so the tier checks ignore rows being added by this
  // same statement. Within one ride no two rows share a cell anyway
  // (cells is deduped upstream).
  //
  // `mine` summarises this rider's own history in the cell in one pass:
  //   before       rows from rides that started earlier
  //   days_before  distinct days among those (home turf)
  //   ridden_today another ride of theirs already covers this cell on
  //                the same day. Deliberately not limited to EARLIER
  //                rides: if a backlog syncs out of order, whichever
  //                ride of the day arrives first takes the home-turf
  //                rate and the rest get 1, so a day is still paid once.
  //
  // Cell coordinates are flattened into parallel int arrays so a
  // single UNNEST() drives the whole insert — the plan stays small
  // even when a ride touches thousands of cells.
  await client.query(
    `INSERT INTO score_events (user_id, ride_uuid, ix, iy, tier, points, created_at)
     SELECT $1::uuid, $2::uuid, t.ix, t.iy, t.tier,
            CASE t.tier
              WHEN 'first_ever'    THEN ${TIER_POINTS.first_ever}
              WHEN 'first_for_you' THEN ${TIER_POINTS.first_for_you}
              WHEN 'refreshed'     THEN ${TIER_POINTS.refreshed}
              WHEN 'home_turf_3'   THEN ${TIER_POINTS.home_turf_3}
              WHEN 'home_turf_2'   THEN ${TIER_POINTS.home_turf_2}
              ELSE ${TIER_POINTS.repeat}
            END,
            $5
       FROM (
         SELECT nc.ix, nc.iy,
           CASE
             -- Nobody (any rider) had recorded this cell before this
             -- ride's recorded time.
             WHEN NOT EXISTS (
               SELECT 1 FROM score_events se
                WHERE se.ix = nc.ix AND se.iy = nc.iy
                  AND se.withdrawn_at IS NULL
                  AND se.created_at < $5
             ) THEN 'first_ever'
             -- Others had it, but this rider hadn't been there yet.
             WHEN mine.before = 0 THEN 'first_for_you'
             -- Repeat visit, and NO public value (from any rider)
             -- exists within the STALE_REFRESH_DAYS window before this
             -- ride: the cell's data was stale and this ride refreshed
             -- it. Checked before home turf, so a stale cell never
             -- drops to a lower home-turf rate.
             WHEN NOT EXISTS (
               SELECT 1 FROM score_events se
                WHERE se.ix = nc.ix
                  AND se.iy = nc.iy
                  AND se.withdrawn_at IS NULL
                  AND se.created_at < $5
                  AND se.created_at > $5 - interval '${STALE_REFRESH_DAYS} days'
             ) THEN 'refreshed'
             -- Home turf is paid once per cell per day.
             WHEN mine.ridden_today THEN 'repeat'
             WHEN mine.days_before >= ${HOME_TURF_DEEP_DAYS} THEN 'home_turf_3'
             WHEN mine.days_before >= ${HOME_TURF_DAYS} THEN 'home_turf_2'
             ELSE 'repeat'
           END AS tier
         FROM unnest($3::int[], $4::int[]) AS nc(ix, iy)
         CROSS JOIN LATERAL (
           SELECT
             COUNT(*) FILTER (WHERE se.created_at < $5) AS before,
             COUNT(DISTINCT score_local_day(se.created_at, se.ix))
               FILTER (WHERE se.created_at < $5) AS days_before,
             COALESCE(bool_or(
               se.ride_uuid <> $2::uuid
               AND score_local_day(se.created_at, se.ix)
                   = score_local_day($5::timestamptz, nc.ix)
             ), FALSE) AS ridden_today
           FROM score_events se
          WHERE se.user_id = $1::uuid
            AND se.ix = nc.ix AND se.iy = nc.iy
            AND se.withdrawn_at IS NULL
         ) mine
       ) t
     ON CONFLICT (ride_uuid, ix, iy) DO NOTHING`,
    [userId, rideUuid, ixs, iys, startedAt],
  );

  await refreshUserScoreCache(client, userId);
}

/**
 * Bring a user's scores back when the sharing toggle flips ON.
 *
 * Two distinct groups of rides, handled differently on purpose:
 *
 *  1. Rides scored before (they opted out and back in). Their rows
 *     are RESTORED verbatim — same tiers, same points as originally
 *     awarded. Re-deriving them would re-decide old rides against
 *     today's world, which is exactly the instability finality is
 *     meant to remove.
 *  2. Rides never scored at all — recorded while sharing was off, or
 *     predating the first opt-in. These have no awarded points to
 *     preserve, so they are tiered now, oldest first, so each ride
 *     sees the ones before it.
 *
 * Idempotent: safe to call when the user is already fully scored.
 */
export async function backfillUserScores(
  client: PoolClient,
  userId: string,
): Promise<void> {
  // 1. Restore.
  await client.query(
    `UPDATE score_events SET withdrawn_at = NULL
      WHERE user_id = $1 AND withdrawn_at IS NOT NULL`,
    [userId],
  );
  await restoreUserReportScores(client, userId);

  // 2. Score anything that never had rows. Chronological by recorded
  // ride time so the tiers match what a live in-order sync would have
  // produced. One statement per ride rather than a single window
  // query: each ride must see the rows written by the ride before it,
  // and opting in is rare enough that the extra round trips are a
  // fair trade for sharing one code path with live scoring.
  const unscored = await client.query<{ ride_uuid: string; started_at: Date }>(
    `SELECT r.ride_uuid, r.started_at
       FROM rides r
      WHERE r.user_id = $1
        AND r.pocket_mode IS DISTINCT FROM TRUE
        AND NOT EXISTS (
          SELECT 1 FROM score_events se WHERE se.ride_uuid = r.ride_uuid
        )
      ORDER BY r.started_at, r.ride_uuid`,
    [userId],
  );

  for (const row of unscored.rows) {
    const cells = await client.query<{ ix: number; iy: number }>(
      `SELECT DISTINCT
         floor(rp.longitude / ${CELL_LON_DEG}::float8)::int AS ix,
         floor(rp.latitude  / ${CELL_LAT_DEG}::float8)::int AS iy
       FROM ride_points rp
      WHERE rp.ride_uuid = $1`,
      [row.ride_uuid],
    );
    if (cells.rows.length === 0) continue;
    await recomputeRideScore(
      client,
      row.ride_uuid,
      userId,
      cells.rows.map((c) => ({ ix: Number(c.ix), iy: Number(c.iy) })),
      true,
      row.started_at,
    );
  }

  // 3. Reports. Restored rows keep their points; this adds rows for
  // reports on rides that were synced while sharing was off. Report
  // scoring reads only the ride's own content, so re-running it over
  // every eligible ride is safe.
  const eligible = await client.query<{ ride_uuid: string }>(
    `SELECT ride_uuid FROM rides
      WHERE user_id = $1 AND pocket_mode IS DISTINCT FROM TRUE`,
    [userId],
  );
  await scoreRideReports(
    client,
    userId,
    eligible.rows.map((r) => r.ride_uuid),
  );

  // Achievements read score_events (new-cell / revisit / ride-point
  // stats) and report_score_events (Survivor, Lane Scout), so they
  // backfill AFTER the score rows are in place.
  await backfillUserAchievements(client, userId);
  await refreshUserScoreCache(client, userId);
}

/**
 * Recompute the cached user_scores row from score_events and
 * report_score_events. Cheap — two aggregates over the user's rows.
 */
export async function refreshUserScoreCache(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO user_scores (
       user_id, total_points,
       first_ever_count, first_user_count, stale_refresh_count, repeat_count,
       home_turf_2_count, home_turf_3_count,
       report_points, report_count,
       updated_at
     )
     SELECT
       $1::uuid,
       c.total, c.first_ever, c.first_for_you, c.refreshed, c.repeat,
       c.home_turf_2, c.home_turf_3,
       r.points, r.n,
       now()
     FROM (
       SELECT
         COALESCE(SUM(points), 0)::bigint                          AS total,
         COUNT(*) FILTER (WHERE tier = 'first_ever')::int    AS first_ever,
         COUNT(*) FILTER (WHERE tier = 'first_for_you')::int AS first_for_you,
         COUNT(*) FILTER (WHERE tier = 'refreshed')::int     AS refreshed,
         COUNT(*) FILTER (WHERE tier = 'repeat')::int        AS repeat,
         COUNT(*) FILTER (WHERE tier = 'home_turf_2')::int   AS home_turf_2,
         COUNT(*) FILTER (WHERE tier = 'home_turf_3')::int   AS home_turf_3
       FROM score_events
       WHERE user_id = $1::uuid AND withdrawn_at IS NULL
     ) c
     CROSS JOIN (
       SELECT COALESCE(SUM(points), 0)::bigint AS points, COUNT(*)::int AS n
         FROM report_score_events
        WHERE user_id = $1::uuid AND withdrawn_at IS NULL
     ) r
     ON CONFLICT (user_id) DO UPDATE
       SET total_points        = EXCLUDED.total_points,
           first_ever_count    = EXCLUDED.first_ever_count,
           first_user_count    = EXCLUDED.first_user_count,
           stale_refresh_count = EXCLUDED.stale_refresh_count,
           repeat_count        = EXCLUDED.repeat_count,
           home_turf_2_count   = EXCLUDED.home_turf_2_count,
           home_turf_3_count   = EXCLUDED.home_turf_3_count,
           report_points       = EXCLUDED.report_points,
           report_count        = EXCLUDED.report_count,
           updated_at          = EXCLUDED.updated_at`,
    [userId],
  );
}
