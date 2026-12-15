import { createHash } from 'node:crypto';
import { pool } from '@/db';
import { CELL_LAT_DEG, CELL_LON_DEG } from '@/lib/bump-grid';
import { loadRideScores } from '@/lib/ride-scores';

// Statistics for one route: what a typical ride on it is like, how
// often each kind of event happens, and WHERE along the route the rough
// pavement and the events are. One computation feeds the route page and
// GET /api/me/routes/{id}/stats (iOS), so the two can't disagree.
//
// PRIVATE. Everything here is the signed-in rider's own data. Every
// query joins rides on user_id: a route's rideIDs are whatever the app
// sent, so a ride id alone must never be enough to read a ride.
//
// Two halves, because one is cheap and one is not:
//   loadRouteCore   rides, scores and events. Small tables, always live.
//   buildAlong      positions along the route. Needs the bumpiness
//                   profile, which reads every GPS point of up to
//                   PROFILE_SAMPLE_RIDES rides and is cached
//                   (route_profile_cache, migration 0029).

export const STATS_VERSION = 1;

// The bumpiness profile uses the latest N rides: it bounds the cost,
// and pavement changes, so recent rides describe the road as it is.
export const PROFILE_SAMPLE_RIDES = 30;
const PROFILE_VERSION = 1;        // bump to invalidate every cached profile
const TRACK_SPACING_M = 8;        // reference track point spacing
const CELL_SNAP_M = 30;           // a 20 ft cell counts if this close to the track
const EVENT_SNAP_M = 60;          // an event counts if this close to the track
const HOTSPOT_WINDOW_M = 100;     // reports this close together are one spot (a short block)
const HOTSPOTS_PER_KIND = 5;
const HOTSPOT_MIN_RIDES = 2;      // one ride's event is not a pattern
const TARGET_BINS = 150;
const MAX_CUSTOM_KINDS_ALONG = 3;

// ---------------------------------------------------------------- types

export type RouteRideStat = {
  id: string;
  title: string;
  startedAt: string;
  durationSec: number;
  distanceM: number;
  avgBumpiness: number;
  points: number;        // cells + scored reports
  hardBrakes: number;    // false triggers left out
  closeCalls: number;
  blockedLanes: number;
  otherReports: number;  // every other logged event
};

export type EventSummary = {
  key: string;           // hard-brake | close-call | other:<kind> | custom:<kind>
  label: string;
  custom: boolean;       // the rider's own label
  total: number;
  ridesWith: number;     // rides with at least one
  ridesCounted: number;  // rides recorded after the feature existed
  perRide: number | null;
  share: number | null;  // ridesWith / ridesCounted
  breakdown: Array<{ label: string; count: number }>;
  excluded?: number;     // hard brakes tagged as false triggers
};

export type AlongBin = {
  atM: number;                // bin start, meters from the route's start
  bumpiness: number | null;   // g; null where no sampled ride has data
  rides: number;              // sampled rides contributing
  lat: number;
  lon: number;
};

export type AlongEvents = {
  key: string;
  label: string;
  custom: boolean;
  ridesPerBin: number[];      // distinct rides with this event in the bin
  eventsPerBin: number[];
};

export type Hotspot = {
  key: string;
  label: string;
  atM: number;
  lat: number;
  lon: number;
  rides: number;
  events: number;
  ridesCounted: number;
};

export type RouteAlong = {
  lengthM: number;
  binM: number;
  sampleRides: number;        // rides behind the bumpiness profile
  bins: AlongBin[];
  events: AlongEvents[];
  hotspots: Hotspot[];
};

export type RouteStats = {
  statsVersion: number;
  route: {
    id: string;
    name: string;
    ridesListed: number;      // on the route in the app
    ridesSynced: number;      // of those, on bumpyride.me
    firstRideAt: string | null;
    lastRideAt: string | null;
  };
  typical: {
    durationSec: {
      median: number;
      fastest: number;
      slowest: number;
      p10: number;
      p90: number;
    } | null;
    distanceM: number | null;
    speedMps: number | null;        // total distance / total time, stops included
    avgBumpiness: number | null;
    bumpinessRides: number;         // mounted rides behind avgBumpiness
    pointsPerRide: number | null;
    scoredRides: number;
  };
  totals: { distanceM: number; durationSec: number; points: number };
  events: EventSummary[];
  along: RouteAlong | null;
  rides: RouteRideStat[];           // oldest first
};

type RideRow = {
  id: string;
  title: string;
  startedAt: Date;
  updatedAt: Date;
  durationSec: number;
  distanceM: number;
  avgBumpiness: number;
  pocketMode: boolean | null;
  brakesProcessed: boolean;
  closeCallsSupported: boolean;
  otherEventsSupported: boolean;
};

type RawEvent = {
  key: string;
  rideId: string;
  lat: number;
  lon: number;
  tag: string | null;
};

export type RouteCore = {
  stats: Omit<RouteStats, 'along'>;
  // Kept for buildAlong; not part of the public shape.
  rideRows: RideRow[];
  rawEvents: RawEvent[];
};

// ---------------------------------------------------------------- helpers

const RAD = Math.PI / 180;

function metersBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const x = (lon2 - lon1) * RAD * Math.cos(((lat1 + lat2) / 2) * RAD);
  const y = (lat2 - lat1) * RAD;
  return Math.hypot(x, y) * 6371000;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const BUILTIN_LABELS: Record<string, string> = {
  'blocked-lane': 'Blocked lanes',
};

function kindOf(kind: string, isCustom: boolean): { key: string; label: string } {
  return isCustom
    ? { key: `custom:${kind}`, label: kind }
    : { key: `other:${kind}`, label: BUILTIN_LABELS[kind] ?? kind };
}

const CLOSE_CALL_TAGS: Record<string, string> = {
  vehicle: 'Vehicle',
  bike: 'Bike',
  pedestrian: 'Pedestrian',
};
const BRAKE_TAGS: Record<string, string> = {
  safety: 'Safety',
  other: 'Other',
};

/** Points of a track, bucketed on a grid for nearest-point lookups. */
class TrackIndex {
  private readonly grid = new Map<string, number[]>();
  private readonly latStep = 0.0007; // ~78 m
  private readonly lonStep: number;

  constructor(private readonly track: ReadonlyArray<readonly [number, number, number]>) {
    this.lonStep = this.latStep / Math.max(0.2, Math.cos((track[0]?.[0] ?? 0) * RAD));
    track.forEach(([lat, lon], i) => {
      const k = this.key(lat, lon);
      const cell = this.grid.get(k);
      if (cell) cell.push(i);
      else this.grid.set(k, [i]);
    });
  }

  private key(lat: number, lon: number, dy = 0, dx = 0): string {
    return `${Math.floor(lat / this.latStep) + dy}:${Math.floor(lon / this.lonStep) + dx}`;
  }

  /** Distance along the track of the nearest point within maxM, or null. */
  nearest(lat: number, lon: number, maxM: number): number | null {
    let best = -1;
    let bestD = maxM;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const i of this.grid.get(this.key(lat, lon, dy, dx)) ?? []) {
          const d = metersBetween(lat, lon, this.track[i][0], this.track[i][1]);
          if (d <= bestD) {
            bestD = d;
            best = i;
          }
        }
      }
    }
    return best < 0 ? null : this.track[best][2];
  }
}

// ---------------------------------------------------------------- core

/**
 * The cheap half: the route's rides, their scores, and every event on
 * them. Returns null when the route isn't the user's.
 */
export async function loadRouteCore(
  userId: string,
  routeId: string,
): Promise<RouteCore | null> {
  const route = await pool.query<{ id: string; name: string; listed: number }>(
    `SELECT id, name, jsonb_array_length(doc->'rideIDs') AS listed
       FROM routes WHERE user_id = $1 AND id = $2`,
    [userId, routeId],
  );
  const r = route.rows[0];
  if (!r) return null;

  const [rideRes, eventRes] = await Promise.all([
    pool.query<{
      ride_uuid: string;
      title: string;
      started_at: Date;
      updated_at: Date;
      duration_sec: number;
      distance_m: number;
      avg_bumpiness: number;
      pocket_mode: boolean | null;
      brake_events_processed: boolean;
      close_calls_supported: boolean;
      other_events_supported: boolean;
    }>(
      `SELECT rd.ride_uuid, rd.title, rd.started_at, rd.updated_at,
              EXTRACT(EPOCH FROM (rd.ended_at - rd.started_at))::float8 AS duration_sec,
              rd.distance_m, rd.avg_bumpiness, rd.pocket_mode,
              rd.brake_events_processed, rd.close_calls_supported, rd.other_events_supported
         FROM route_rides rr
         JOIN rides rd ON rd.ride_uuid = rr.ride_uuid AND rd.user_id = rr.user_id
        WHERE rr.user_id = $1 AND rr.route_id = $2
        ORDER BY rd.started_at, rd.ride_uuid`,
      [userId, routeId],
    ),
    // One pass over the three event tables. The join to rides on
    // user_id is the privacy boundary (see the note at the top).
    pool.query<{
      src: string;
      ride_uuid: string;
      latitude: number;
      longitude: number;
      tag: string | null;
      kind: string | null;
      is_custom: boolean | null;
    }>(
      `WITH mine AS (
         SELECT rd.ride_uuid
           FROM route_rides rr
           JOIN rides rd ON rd.ride_uuid = rr.ride_uuid AND rd.user_id = rr.user_id
          WHERE rr.user_id = $1 AND rr.route_id = $2
       )
       SELECT 'brake' AS src, b.ride_uuid, b.latitude, b.longitude,
              b.category AS tag, NULL::text AS kind, NULL::boolean AS is_custom
         FROM brake_events b JOIN mine USING (ride_uuid)
       UNION ALL
       SELECT 'close-call', c.ride_uuid, c.latitude, c.longitude,
              c.category, NULL, NULL
         FROM close_call_events c JOIN mine USING (ride_uuid)
       UNION ALL
       SELECT 'other', o.ride_uuid, o.latitude, o.longitude,
              NULL, o.kind, o.is_custom
         FROM other_events o JOIN mine USING (ride_uuid)`,
      [userId, routeId],
    ),
  ]);

  const rideRows: RideRow[] = rideRes.rows.map((x) => ({
    id: x.ride_uuid,
    title: x.title,
    startedAt: x.started_at,
    updatedAt: x.updated_at,
    durationSec: Number(x.duration_sec),
    distanceM: Number(x.distance_m),
    avgBumpiness: Number(x.avg_bumpiness),
    pocketMode: x.pocket_mode,
    brakesProcessed: x.brake_events_processed,
    closeCallsSupported: x.close_calls_supported,
    otherEventsSupported: x.other_events_supported,
  }));
  const scores = await loadRideScores(userId, rideRows.map((x) => x.id));

  // ---- events: summaries per kind, and the raw positions for buildAlong
  type Acc = {
    key: string;
    label: string;
    custom: boolean;
    total: number;
    rides: Set<string>;
    tags: Map<string, number>;
    excluded: number;
  };
  const acc = new Map<string, Acc>();
  const get = (key: string, label: string, custom = false): Acc => {
    let a = acc.get(key);
    if (!a) {
      a = { key, label, custom, total: 0, rides: new Set(), tags: new Map(), excluded: 0 };
      acc.set(key, a);
    }
    return a;
  };
  // Always present, so a route with none says "0", not nothing.
  get('hard-brake', 'Hard brakes');
  get('close-call', 'Close calls');

  const rawEvents: RawEvent[] = [];
  const perRide = new Map<string, { brakes: number; closeCalls: number; blocked: number; other: number }>();
  const rideCount = (id: string) => {
    let c = perRide.get(id);
    if (!c) {
      c = { brakes: 0, closeCalls: 0, blocked: 0, other: 0 };
      perRide.set(id, c);
    }
    return c;
  };

  for (const e of eventRes.rows) {
    let a: Acc;
    let tagLabel: string | null = null;
    if (e.src === 'brake') {
      a = get('hard-brake', 'Hard brakes');
      // The rider tagged it a false trigger: not a hard brake.
      if (e.tag === 'error') {
        a.excluded += 1;
        continue;
      }
      tagLabel = (e.tag && BRAKE_TAGS[e.tag]) || 'Not tagged';
      rideCount(e.ride_uuid).brakes += 1;
    } else if (e.src === 'close-call') {
      a = get('close-call', 'Close calls');
      tagLabel = e.tag ? (CLOSE_CALL_TAGS[e.tag] ?? e.tag) : 'Not tagged';
      rideCount(e.ride_uuid).closeCalls += 1;
    } else {
      const k = kindOf(e.kind ?? '', e.is_custom === true);
      a = get(k.key, k.label, e.is_custom === true);
      if (k.key === 'other:blocked-lane') rideCount(e.ride_uuid).blocked += 1;
      else rideCount(e.ride_uuid).other += 1;
    }
    a.total += 1;
    a.rides.add(e.ride_uuid);
    if (tagLabel) a.tags.set(tagLabel, (a.tags.get(tagLabel) ?? 0) + 1);
    rawEvents.push({
      key: a.key,
      rideId: e.ride_uuid,
      lat: Number(e.latitude),
      lon: Number(e.longitude),
      tag: e.tag,
    });
  }

  // A rate is only fair over rides recorded after the feature existed.
  // (A custom kind is counted over every ride that could log events,
  // including ones from before the rider invented the label, so a new
  // label's rate starts out understated.)
  const counted = {
    brake: rideRows.filter((x) => x.brakesProcessed).length,
    closeCall: rideRows.filter((x) => x.closeCallsSupported).length,
    other: rideRows.filter((x) => x.otherEventsSupported).length,
  };
  const order = (a: Acc) =>
    a.key === 'hard-brake' ? 0 : a.key === 'close-call' ? 1 : a.custom ? 3 : 2;
  const events: EventSummary[] = [...acc.values()]
    .sort((a, b) => order(a) - order(b) || b.total - a.total || a.label.localeCompare(b.label))
    .map((a) => {
      const ridesCounted =
        a.key === 'hard-brake' ? counted.brake : a.key === 'close-call' ? counted.closeCall : counted.other;
      return {
        key: a.key,
        label: a.label,
        custom: a.custom,
        total: a.total,
        ridesWith: a.rides.size,
        ridesCounted,
        perRide: ridesCounted > 0 ? a.total / ridesCounted : null,
        share: ridesCounted > 0 ? Math.min(1, a.rides.size / ridesCounted) : null,
        breakdown: [...a.tags.entries()]
          .sort((x, y) => y[1] - x[1])
          .map(([label, count]) => ({ label, count })),
        ...(a.excluded > 0 ? { excluded: a.excluded } : {}),
      };
    });

  // ---- per ride + typical
  const rides: RouteRideStat[] = rideRows.map((x) => {
    const s = scores.get(x.id);
    const c = perRide.get(x.id);
    return {
      id: x.id,
      title: x.title,
      startedAt: x.startedAt.toISOString(),
      durationSec: x.durationSec,
      distanceM: x.distanceM,
      avgBumpiness: x.avgBumpiness,
      points: s ? s.totalPoints + s.reportPoints : 0,
      hardBrakes: c?.brakes ?? 0,
      closeCalls: c?.closeCalls ?? 0,
      blockedLanes: c?.blocked ?? 0,
      otherReports: c?.other ?? 0,
    };
  });

  const n = rideRows.length;
  const totalM = rideRows.reduce((s, x) => s + x.distanceM, 0);
  const totalSec = rideRows.reduce((s, x) => s + x.durationSec, 0);
  const totalPoints = rides.reduce((s, x) => s + x.points, 0);
  const scoredRides = rideRows.filter((x) => scores.get(x.id)?.eligible).length;
  const durations = rideRows.map((x) => x.durationSec).sort((a, b) => a - b);
  // Pocket-mode bumpiness is filtered, so it isn't comparable; use
  // mounted rides when there are any.
  const mounted = rideRows.filter((x) => x.pocketMode !== true);
  const bumpRides = mounted.length > 0 ? mounted : rideRows;

  return {
    rideRows,
    rawEvents,
    stats: {
      statsVersion: STATS_VERSION,
      route: {
        id: r.id,
        name: r.name,
        ridesListed: Number(r.listed),
        ridesSynced: n,
        firstRideAt: n > 0 ? rideRows[0].startedAt.toISOString() : null,
        lastRideAt: n > 0 ? rideRows[n - 1].startedAt.toISOString() : null,
      },
      typical: {
        durationSec:
          n > 0
            ? {
                median: quantile(durations, 0.5),
                fastest: durations[0],
                slowest: durations[n - 1],
                p10: quantile(durations, 0.1),
                p90: quantile(durations, 0.9),
              }
            : null,
        distanceM: n > 0 ? totalM / n : null,
        speedMps: totalSec > 0 ? totalM / totalSec : null,
        avgBumpiness:
          bumpRides.length > 0
            ? bumpRides.reduce((s, x) => s + x.avgBumpiness, 0) / bumpRides.length
            : null,
        bumpinessRides: bumpRides.length,
        pointsPerRide: scoredRides > 0 ? totalPoints / scoredRides : null,
        scoredRides,
      },
      totals: { distanceM: totalM, durationSec: totalSec, points: totalPoints },
      events,
      rides,
    },
  };
}

// ---------------------------------------------------------------- profile

type Profile = {
  v: number;
  refRideId: string;
  sampleRides: number;
  lengthM: number;
  binM: number;
  track: Array<[number, number, number]>; // lat, lon, meters from start
  bins: Array<{ g: number | null; n: number }>;
};

/**
 * The bumpiness profile for a route, from cache when its inputs are
 * unchanged. Null when there is nothing to build one from.
 */
async function loadProfile(
  userId: string,
  routeId: string,
  rideRows: readonly RideRow[],
): Promise<Profile | null> {
  const mounted = rideRows.filter((x) => x.pocketMode !== true);
  const sample = (mounted.length > 0 ? mounted : [...rideRows]).slice(-PROFILE_SAMPLE_RIDES);
  if (sample.length === 0) return null;

  // "Miles from the start" needs one concrete track. Take the sampled
  // ride of the most typical length, so a detour day or a ride cut
  // short doesn't define the route.
  const byLen = [...sample].sort((a, b) => a.distanceM - b.distanceM);
  const medianLen = byLen[Math.floor(byLen.length / 2)].distanceM;
  const ref = sample.reduce((best, x) =>
    Math.abs(x.distanceM - medianLen) < Math.abs(best.distanceM - medianLen) ? x : best,
  );

  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        PROFILE_VERSION,
        ref.id,
        sample.map((x) => [x.id, x.updatedAt.toISOString()]),
      ]),
    )
    .digest('hex');

  const cached = await pool.query<{ profile: Profile }>(
    `SELECT profile FROM route_profile_cache
      WHERE user_id = $1 AND route_id = $2 AND fingerprint = $3`,
    [userId, routeId, fingerprint],
  );
  if (cached.rows[0]) return cached.rows[0].profile;

  const profile = await computeProfile(ref.id, sample.map((x) => x.id));
  if (profile) {
    await pool.query(
      `INSERT INTO route_profile_cache (user_id, route_id, fingerprint, profile, computed_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (user_id, route_id) DO UPDATE
         SET fingerprint = EXCLUDED.fingerprint,
             profile = EXCLUDED.profile,
             computed_at = EXCLUDED.computed_at`,
      [userId, routeId, fingerprint, JSON.stringify(profile)],
    );
  }
  return profile;
}

/** rideIds are already known to be the caller's own rides. */
async function computeProfile(
  refRideId: string,
  sampleIds: readonly string[],
): Promise<Profile | null> {
  const pts = await pool.query<{ latitude: number; longitude: number }>(
    'SELECT latitude, longitude FROM ride_points WHERE ride_uuid = $1 ORDER BY idx',
    [refRideId],
  );
  // Thin to one point per TRACK_SPACING_M. GPS jitter at a red light
  // would otherwise add distance that was never ridden.
  const track: Array<[number, number, number]> = [];
  for (const p of pts.rows) {
    const lat = Number(p.latitude);
    const lon = Number(p.longitude);
    const last = track[track.length - 1];
    if (!last) {
      track.push([lat, lon, 0]);
      continue;
    }
    const d = metersBetween(last[0], last[1], lat, lon);
    if (d >= TRACK_SPACING_M) track.push([lat, lon, last[2] + d]);
  }
  if (track.length < 2) return null;
  const lengthM = track[track.length - 1][2];
  if (lengthM < 100) return null;

  const binM = Math.min(500, Math.max(20, lengthM / TARGET_BINS));
  const nBins = Math.max(1, Math.ceil(lengthM / binM));

  // Mean bumpiness per 20 ft cell: each ride's own mean first, then the
  // mean across rides, so a ride that sat at a light doesn't outweigh
  // the others there. Moving samples only.
  const cells = await pool.query<{ ix: number; iy: number; g: number; n: number }>(
    `WITH per_ride_cell AS (
       SELECT rp.ride_uuid,
              floor(rp.longitude / ${CELL_LON_DEG}::float8)::int AS ix,
              floor(rp.latitude  / ${CELL_LAT_DEG}::float8)::int AS iy,
              avg(rp.bumpiness) AS g
         FROM ride_points rp
        WHERE rp.ride_uuid = ANY($1::uuid[]) AND rp.speed >= 1
        GROUP BY 1, 2, 3
     )
     SELECT ix, iy, avg(g)::float8 AS g, count(*)::int AS n
       FROM per_ride_cell GROUP BY ix, iy`,
    [sampleIds],
  );

  const index = new TrackIndex(track);
  const sum = new Array<number>(nBins).fill(0);
  const weight = new Array<number>(nBins).fill(0);
  const most = new Array<number>(nBins).fill(0);
  for (const c of cells.rows) {
    const lat = (Number(c.iy) + 0.5) * CELL_LAT_DEG;
    const lon = (Number(c.ix) + 0.5) * CELL_LON_DEG;
    const at = index.nearest(lat, lon, CELL_SNAP_M);
    if (at === null) continue;
    const b = Math.min(nBins - 1, Math.floor(at / binM));
    const n = Number(c.n);
    sum[b] += Number(c.g) * n;
    weight[b] += n;
    if (n > most[b]) most[b] = n;
  }

  const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  return {
    v: PROFILE_VERSION,
    refRideId,
    sampleRides: sampleIds.length,
    lengthM: round(lengthM, 1),
    binM: round(binM, 2),
    track: track.map(([lat, lon, m]) => [round(lat, 6), round(lon, 6), round(m, 1)]),
    bins: sum.map((s, i) => ({
      g: weight[i] > 0 ? round(s / weight[i], 4) : null,
      n: most[i],
    })),
  };
}

// ---------------------------------------------------------------- along

/**
 * The expensive half: where along the route the rough pavement and the
 * events are. Null when no profile can be built (no synced rides, or a
 * track too short to measure).
 */
export async function buildAlong(
  userId: string,
  core: RouteCore,
): Promise<RouteAlong | null> {
  const profile = await loadProfile(userId, core.stats.route.id, core.rideRows);
  if (!profile) return null;
  const { track, binM } = profile;
  const nBins = profile.bins.length;
  const index = new TrackIndex(track);

  // Position on the track at a distance from the start.
  const at = (m: number): [number, number] => {
    let lo = 0;
    let hi = track.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (track[mid][2] < m) lo = mid + 1;
      else hi = mid;
    }
    return [track[lo][0], track[lo][1]];
  };

  const bins: AlongBin[] = profile.bins.map((b, i) => {
    const [lat, lon] = at(Math.min(profile.lengthM, (i + 0.5) * binM));
    return { atM: i * binM, bumpiness: b.g, rides: b.n, lat, lon };
  });

  // Which kinds get a strip and hotspots: hard brakes, close calls,
  // built-in kinds, then the rider's most-used custom kinds.
  const summaries = core.stats.events;
  const customs = summaries.filter((s) => s.custom && s.total > 0).slice(0, MAX_CUSTOM_KINDS_ALONG);
  const shown = [
    ...summaries.filter((s) => !s.custom && (s.total > 0 || s.key === 'hard-brake' || s.key === 'close-call')),
    ...customs,
  ];

  type Placed = { m: number; lat: number; lon: number; rideId: string };
  const placed = new Map<string, Placed[]>();
  for (const e of core.rawEvents) {
    const m = index.nearest(e.lat, e.lon, EVENT_SNAP_M);
    if (m === null) continue;
    const list = placed.get(e.key);
    const p = { m, lat: e.lat, lon: e.lon, rideId: e.rideId };
    if (list) list.push(p);
    else placed.set(e.key, [p]);
  }

  const events: AlongEvents[] = [];
  const hotspots: Hotspot[] = [];
  for (const s of shown) {
    const list = (placed.get(s.key) ?? []).sort((a, b) => a.m - b.m);
    const eventsPerBin = new Array<number>(nBins).fill(0);
    const rideSets: Array<Set<string> | undefined> = new Array(nBins);
    for (const p of list) {
      const b = Math.min(nBins - 1, Math.floor(p.m / binM));
      eventsPerBin[b] += 1;
      (rideSets[b] ??= new Set()).add(p.rideId);
    }
    events.push({
      key: s.key,
      label: s.label,
      custom: s.custom,
      ridesPerBin: Array.from(rideSets, (x) => x?.size ?? 0),
      eventsPerBin,
    });

    // Greedy: take the HOTSPOT_WINDOW_M stretch seen on the most rides,
    // set those events aside, repeat.
    let rest = list;
    for (let k = 0; k < HOTSPOTS_PER_KIND && rest.length > 0; k++) {
      let best: { from: number; to: number; rides: number } | null = null;
      for (let i = 0; i < rest.length; i++) {
        let j = i;
        const seen = new Set<string>();
        while (j < rest.length && rest[j].m - rest[i].m <= HOTSPOT_WINDOW_M) {
          seen.add(rest[j].rideId);
          j++;
        }
        if (!best || seen.size > best.rides || (seen.size === best.rides && j - i > best.to - best.from)) {
          best = { from: i, to: j, rides: seen.size };
        }
      }
      if (!best || best.rides < HOTSPOT_MIN_RIDES) break;
      const group = rest.slice(best.from, best.to);
      const mean = (f: (p: Placed) => number) => group.reduce((t, p) => t + f(p), 0) / group.length;
      hotspots.push({
        key: s.key,
        label: s.label,
        atM: mean((p) => p.m),
        lat: mean((p) => p.lat),
        lon: mean((p) => p.lon),
        rides: best.rides,
        events: group.length,
        ridesCounted: s.ridesCounted,
      });
      rest = [...rest.slice(0, best.from), ...rest.slice(best.to)];
    }
  }

  return {
    lengthM: profile.lengthM,
    binM,
    sampleRides: profile.sampleRides,
    bins,
    events,
    hotspots,
  };
}

/** Everything, for the API. Null when the route isn't the user's. */
export async function computeRouteStats(
  userId: string,
  routeId: string,
): Promise<RouteStats | null> {
  const core = await loadRouteCore(userId, routeId);
  if (!core) return null;
  return { ...core.stats, along: await buildAlong(userId, core) };
}
