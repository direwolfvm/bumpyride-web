import { createHash } from 'node:crypto';
import { pool } from '@/db';
import { CELL_LAT_DEG, CELL_LON_DEG } from '@/lib/bump-grid';
import { loadRideScores, type RideScore } from '@/lib/ride-scores';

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
//
// PAIRS (iOS 2.4 T4): two routes that are the same trip in opposite
// directions can be worked out as one. loadPairCore covers both routes'
// rides and adds, to the same shape, each direction's own figures
// (`directions`, `byRoute`). Positions are measured along the older
// route's line; what the other direction does on streets that line
// doesn't use is counted in `along.unplaced` rather than dropped.

export const STATS_VERSION = 1;

// The bumpiness profile uses the latest N rides (of each direction, for
// a pair): it bounds the cost, and pavement changes, so recent rides
// describe the road as it is.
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
  routeId?: string;      // pair only: which direction the ride is on
};

/** One direction's share of a pair's figure. */
export type EventByRoute = {
  routeId: string;
  total: number;
  ridesWith: number;
  ridesCounted: number;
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
  byRoute?: EventByRoute[]; // pair only, in `directions` order
};

export type AlongBin = {
  atM: number;                // bin start, meters from the route's start
  bumpiness: number | null;   // g; null where no sampled ride has data
  rides: number;              // sampled rides contributing
  lat: number;
  lon: number;
  // Pair only, in `directions` order: each direction's own value. The
  // two ride opposite sides of the street, which mostly agree and
  // sometimes don't.
  byRoute?: Array<{ routeId: string; bumpiness: number | null; rides: number }>;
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
  byRoute?: Array<{ routeId: string; rides: number; events: number }>; // pair only
};

export type RouteAlong = {
  lengthM: number;
  binM: number;
  sampleRides: number;        // rides behind the bumpiness profile
  bins: AlongBin[];
  events: AlongEvents[];
  hotspots: Hotspot[];
  // Pair only.
  axisRouteId?: string;       // the route distance is measured along
  // Events too far from that line to place on it: streets only one
  // direction uses.
  unplaced?: Array<{ key: string; routeId: string; events: number }>;
};

export type RouteTypical = {
  durationSec: {
    median: number;
    fastest: number;
    slowest: number;
    p10: number;
    p90: number;
  } | null;
  distanceM: number | null;
  speedMps: number | null;        // total distance / total time, stops included
  // The middle ride's own average speed. Unlike speedMps it isn't
  // dragged down by the odd ride with a long stop, so it agrees with
  // durationSec.median.
  medianSpeedMps: number | null;
  avgBumpiness: number | null;
  bumpinessRides: number;         // mounted rides behind avgBumpiness
  pointsPerRide: number | null;
  scoredRides: number;
};

export type RouteDirection = {
  route: { id: string; name: string; ridesListed: number; ridesSynced: number };
  typical: RouteTypical;
};

export type RouteStats = {
  statsVersion: number;
  // Pair only: `scope` is absent for a single route.
  scope?: 'pair';
  directions?: RouteDirection[]; // older route first; [0] is the axis
  route: {
    id: string;
    name: string;
    ridesListed: number;      // on the route in the app
    ridesSynced: number;      // of those, on bumpyride.me
    firstRideAt: string | null;
    lastRideAt: string | null;
  };
  typical: RouteTypical;
  totals: { distanceM: number; durationSec: number; points: number };
  events: EventSummary[];
  along: RouteAlong | null;
  rides: RouteRideStat[];           // oldest first
};

type RideRow = {
  id: string;
  routeId: string;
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

type EventRow = {
  src: string;
  ride_uuid: string;
  latitude: number;
  longitude: number;
  tag: string | null;
  kind: string | null;
  is_custom: boolean | null;
};

type RouteInfo = {
  id: string;
  name: string;
  listed: number;
  createdAt: string;
  pairedRouteId: string | null;
};

export type RouteCore = {
  stats: Omit<RouteStats, 'along'>;
  // Kept for buildAlong; not part of the public shape.
  rideRows: RideRow[];
  rawEvents: RawEvent[];
  // The routes covered: one, or a pair's two with the axis first.
  routeIds: string[];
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

async function findRoute(userId: string, routeId: string): Promise<RouteInfo | null> {
  const res = await pool.query<{
    id: string;
    name: string;
    listed: number;
    created_at: string | null;
    paired: string | null;
  }>(
    `SELECT id, name, jsonb_array_length(doc->'rideIDs') AS listed,
            doc->>'createdAt' AS created_at, doc->>'pairedRouteID' AS paired
       FROM routes WHERE user_id = $1 AND id = $2`,
    [userId, routeId],
  );
  const r = res.rows[0];
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    listed: Number(r.listed),
    createdAt: r.created_at ?? '',
    pairedRouteId: r.paired && UUID_RE.test(r.paired) ? r.paired.toLowerCase() : null,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A route's partner, when the two name each other. The link is checked
 * on every sync, but a one-sided link stored before that check existed
 * is not a pair.
 */
export async function findPartner(
  userId: string,
  routeId: string,
): Promise<{ route: RouteInfo; partner: RouteInfo } | null> {
  const route = await findRoute(userId, routeId);
  if (!route?.pairedRouteId || route.pairedRouteId === route.id) return null;
  const partner = await findRoute(userId, route.pairedRouteId);
  if (!partner || partner.pairedRouteId !== route.id) return null;
  return { route, partner };
}

/**
 * Where a pair is shown, the older route comes first (createdAt, then
 * id as an uppercase string), the same order the app uses.
 */
export function pairOrder<T extends { id: string; createdAt: string }>(a: T, b: T): [T, T] {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (ta !== tb && Number.isFinite(ta) && Number.isFinite(tb)) return ta < tb ? [a, b] : [b, a];
  return a.id.toUpperCase() <= b.id.toUpperCase() ? [a, b] : [b, a];
}

/** Rides and events of the given routes. Scoped to the owner. */
async function loadRidesAndEvents(
  userId: string,
  routeIds: readonly string[],
): Promise<{ rideRows: RideRow[]; eventRows: EventRow[] }> {
  const [rideRes, eventRes] = await Promise.all([
    pool.query<{
      route_id: string;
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
      `SELECT rr.route_id, rd.ride_uuid, rd.title, rd.started_at, rd.updated_at,
              EXTRACT(EPOCH FROM (rd.ended_at - rd.started_at))::float8 AS duration_sec,
              rd.distance_m, rd.avg_bumpiness, rd.pocket_mode,
              rd.brake_events_processed, rd.close_calls_supported, rd.other_events_supported
         FROM route_rides rr
         JOIN rides rd ON rd.ride_uuid = rr.ride_uuid AND rd.user_id = rr.user_id
        WHERE rr.user_id = $1 AND rr.route_id = ANY($2::uuid[])
        ORDER BY rd.started_at, rd.ride_uuid`,
      [userId, routeIds],
    ),
    // One pass over the three event tables. The join to rides on
    // user_id is the privacy boundary (see the note at the top).
    pool.query<EventRow>(
      `WITH mine AS (
         SELECT rd.ride_uuid
           FROM route_rides rr
           JOIN rides rd ON rd.ride_uuid = rr.ride_uuid AND rd.user_id = rr.user_id
          WHERE rr.user_id = $1 AND rr.route_id = ANY($2::uuid[])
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
      [userId, routeIds],
    ),
  ]);
  return {
    rideRows: rideRes.rows.map((x) => ({
      id: x.ride_uuid,
      routeId: x.route_id,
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
    })),
    eventRows: eventRes.rows,
  };
}

type Summary = {
  typical: RouteTypical;
  totals: { distanceM: number; durationSec: number; points: number };
  events: EventSummary[];
  rides: RouteRideStat[];
  rawEvents: RawEvent[];
  first: string | null;
  last: string | null;
};

/**
 * Everything that can be said about a set of rides (oldest first) from
 * the rides, their scores and their events. Used for a route, for a
 * pair's two routes together, and for each direction of a pair.
 */
function summarize(
  rideRows: readonly RideRow[],
  allEvents: readonly EventRow[],
  scores: ReadonlyMap<string, RideScore>,
): Summary {
  const mine = new Set(rideRows.map((x) => x.id));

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

  for (const e of allEvents) {
    if (!mine.has(e.ride_uuid)) continue;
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
  const speeds = rideRows
    .filter((x) => x.durationSec > 0)
    .map((x) => x.distanceM / x.durationSec)
    .sort((a, b) => a - b);
  // Pocket-mode bumpiness is filtered, so it isn't comparable; use
  // mounted rides when there are any.
  const mounted = rideRows.filter((x) => x.pocketMode !== true);
  const bumpRides = mounted.length > 0 ? mounted : rideRows;

  return {
    rawEvents,
    events,
    rides,
    first: n > 0 ? rideRows[0].startedAt.toISOString() : null,
    last: n > 0 ? rideRows[n - 1].startedAt.toISOString() : null,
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
      medianSpeedMps: speeds.length > 0 ? quantile(speeds, 0.5) : null,
      avgBumpiness:
        bumpRides.length > 0
          ? bumpRides.reduce((s, x) => s + x.avgBumpiness, 0) / bumpRides.length
          : null,
      bumpinessRides: bumpRides.length,
      pointsPerRide: scoredRides > 0 ? totalPoints / scoredRides : null,
      scoredRides,
    },
    totals: { distanceM: totalM, durationSec: totalSec, points: totalPoints },
  };
}

/**
 * The cheap half for one route: its rides, their scores, and every
 * event on them. Returns null when the route isn't the user's.
 */
export async function loadRouteCore(
  userId: string,
  routeId: string,
): Promise<RouteCore | null> {
  const r = await findRoute(userId, routeId);
  if (!r) return null;
  const { rideRows, eventRows } = await loadRidesAndEvents(userId, [r.id]);
  const scores = await loadRideScores(userId, rideRows.map((x) => x.id));
  const s = summarize(rideRows, eventRows, scores);
  return {
    rideRows,
    rawEvents: s.rawEvents,
    routeIds: [r.id],
    stats: {
      statsVersion: STATS_VERSION,
      route: {
        id: r.id,
        name: r.name,
        ridesListed: r.listed,
        ridesSynced: rideRows.length,
        firstRideAt: s.first,
        lastRideAt: s.last,
      },
      typical: s.typical,
      totals: s.totals,
      events: s.events,
      rides: s.rides,
    },
  };
}

/**
 * The cheap half for a pair: both routes' rides as one, plus each
 * direction's own figures. `routeId` is either route of the pair; the
 * answer is the same for both. Null when the route isn't the user's or
 * isn't paired.
 */
export async function loadPairCore(
  userId: string,
  routeId: string,
): Promise<RouteCore | null> {
  const found = await findPartner(userId, routeId);
  if (!found) return null;
  const dirs = pairOrder(found.route, found.partner);
  const ids = dirs.map((d) => d.id);
  const { rideRows, eventRows } = await loadRidesAndEvents(userId, ids);
  const scores = await loadRideScores(userId, rideRows.map((x) => x.id));

  const all = summarize(rideRows, eventRows, scores);
  const each = dirs.map((d) => {
    const rows = rideRows.filter((x) => x.routeId === d.id);
    return { info: d, rows, summary: summarize(rows, eventRows, scores) };
  });
  const routeOf = new Map(rideRows.map((x) => [x.id, x.routeId]));

  return {
    rideRows,
    rawEvents: all.rawEvents,
    routeIds: ids,
    stats: {
      statsVersion: STATS_VERSION,
      scope: 'pair',
      directions: each.map((e) => ({
        route: {
          id: e.info.id,
          name: e.info.name,
          ridesListed: e.info.listed,
          ridesSynced: e.rows.length,
        },
        typical: e.summary.typical,
      })),
      route: {
        id: dirs[0].id,
        name: dirs[0].name,
        ridesListed: dirs[0].listed + dirs[1].listed,
        ridesSynced: rideRows.length,
        firstRideAt: all.first,
        lastRideAt: all.last,
      },
      typical: all.typical,
      totals: all.totals,
      events: all.events.map((ev) => ({
        ...ev,
        byRoute: each.map((e) => {
          const own = e.summary.events.find((x) => x.key === ev.key);
          // A kind one direction never logged still has a denominator.
          const ridesCounted =
            own?.ridesCounted ??
            (ev.key === 'hard-brake'
              ? e.rows.filter((x) => x.brakesProcessed).length
              : ev.key === 'close-call'
                ? e.rows.filter((x) => x.closeCallsSupported).length
                : e.rows.filter((x) => x.otherEventsSupported).length);
          return {
            routeId: e.info.id,
            total: own?.total ?? 0,
            ridesWith: own?.ridesWith ?? 0,
            ridesCounted,
          };
        }),
      })),
      rides: all.rides.map((x) => ({ ...x, routeId: routeOf.get(x.id) })),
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
  // `by` (pair only): each direction's own value, in routeIds order.
  bins: Array<{ g: number | null; n: number; by?: Array<{ g: number | null; n: number }> }>;
};

/**
 * The bumpiness profile for a route or a pair, from cache when its
 * inputs are unchanged. Null when there is nothing to build one from.
 */
async function loadProfile(userId: string, core: RouteCore): Promise<Profile | null> {
  const pair = core.routeIds.length > 1;
  // The latest rides of each direction, so one can't crowd out the other.
  const samples = core.routeIds.map((routeId) => {
    const rows = core.rideRows.filter((x) => x.routeId === routeId);
    const mounted = rows.filter((x) => x.pocketMode !== true);
    return (mounted.length > 0 ? mounted : rows).slice(-PROFILE_SAMPLE_RIDES);
  });
  // The line to measure along: the first route's rides (the older route
  // of a pair), unless it has none synced.
  const pool0 = samples.find((s) => s.length > 0);
  if (!pool0) return null;

  // "Miles from the start" needs one concrete track. Take the sampled
  // ride of the most typical length, so a detour day or a ride cut
  // short doesn't define the route.
  const byLen = [...pool0].sort((a, b) => a.distanceM - b.distanceM);
  const medianLen = byLen[Math.floor(byLen.length / 2)].distanceM;
  const ref = pool0.reduce((best, x) =>
    Math.abs(x.distanceM - medianLen) < Math.abs(best.distanceM - medianLen) ? x : best,
  );

  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        PROFILE_VERSION,
        pair ? 'pair' : 'route',
        ref.id,
        samples.map((s) => s.map((x) => [x.id, x.updatedAt.toISOString()])),
      ]),
    )
    .digest('hex');

  // Table names are fixed strings, never input.
  const table = pair ? 'route_pair_profile_cache' : 'route_profile_cache';
  const axisId = core.routeIds[0];
  const cached = await pool.query<{ profile: Profile }>(
    `SELECT profile FROM ${table}
      WHERE user_id = $1 AND route_id = $2 AND fingerprint = $3`,
    [userId, axisId, fingerprint],
  );
  if (cached.rows[0]) return cached.rows[0].profile;

  const profile = await computeProfile(ref.id, samples.map((s) => s.map((x) => x.id)));
  if (profile) {
    await pool.query(
      `INSERT INTO ${table} (user_id, route_id, fingerprint, profile, computed_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (user_id, route_id) DO UPDATE
         SET fingerprint = EXCLUDED.fingerprint,
             profile = EXCLUDED.profile,
             computed_at = EXCLUDED.computed_at`,
      [userId, axisId, fingerprint, JSON.stringify(profile)],
    );
  }
  return profile;
}

/**
 * `samples` holds one list of ride ids per direction; every id is
 * already known to be the caller's own ride.
 */
async function computeProfile(
  refRideId: string,
  samples: ReadonlyArray<readonly string[]>,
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
  const nDirs = samples.length;

  // Mean bumpiness per 20 ft cell: each ride's own mean first, then the
  // mean across rides, so a ride that sat at a light doesn't outweigh
  // the others there. Moving samples only. Kept apart by direction.
  const ids: string[] = [];
  const dirOf: number[] = [];
  samples.forEach((s, d) => {
    for (const id of s) {
      ids.push(id);
      dirOf.push(d);
    }
  });
  const cells = await pool.query<{ dir: number; ix: number; iy: number; g: number; n: number }>(
    `WITH sample AS (
       SELECT * FROM unnest($1::uuid[], $2::int[]) AS s(ride_uuid, dir)
     ),
     per_ride_cell AS (
       SELECT s.dir, rp.ride_uuid,
              floor(rp.longitude / ${CELL_LON_DEG}::float8)::int AS ix,
              floor(rp.latitude  / ${CELL_LAT_DEG}::float8)::int AS iy,
              avg(rp.bumpiness) AS g
         FROM sample s
         JOIN ride_points rp ON rp.ride_uuid = s.ride_uuid
        WHERE rp.speed >= 1
        GROUP BY 1, 2, 3, 4
     )
     SELECT dir, ix, iy, avg(g)::float8 AS g, count(*)::int AS n
       FROM per_ride_cell GROUP BY dir, ix, iy`,
    [ids, dirOf],
  );

  const index = new TrackIndex(track);
  const grid = () => Array.from({ length: nDirs }, () => new Array<number>(nBins).fill(0));
  const sum = grid();
  const weight = grid();
  const most = grid();
  for (const c of cells.rows) {
    const lat = (Number(c.iy) + 0.5) * CELL_LAT_DEG;
    const lon = (Number(c.ix) + 0.5) * CELL_LON_DEG;
    const at = index.nearest(lat, lon, CELL_SNAP_M);
    if (at === null) continue;
    const b = Math.min(nBins - 1, Math.floor(at / binM));
    const d = Number(c.dir);
    const n = Number(c.n);
    sum[d][b] += Number(c.g) * n;
    weight[d][b] += n;
    if (n > most[d][b]) most[d][b] = n;
  }

  const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  const dirs = Array.from({ length: nDirs }, (_, d) => d);
  return {
    v: PROFILE_VERSION,
    refRideId,
    sampleRides: ids.length,
    lengthM: round(lengthM, 1),
    binM: round(binM, 2),
    track: track.map(([lat, lon, m]) => [round(lat, 6), round(lon, 6), round(m, 1)]),
    bins: Array.from({ length: nBins }, (_, i) => {
      const s = dirs.reduce((t, d) => t + sum[d][i], 0);
      const w = dirs.reduce((t, d) => t + weight[d][i], 0);
      return {
        g: w > 0 ? round(s / w, 4) : null,
        n: dirs.reduce((t, d) => t + most[d][i], 0),
        ...(nDirs > 1
          ? {
              by: dirs.map((d) => ({
                g: weight[d][i] > 0 ? round(sum[d][i] / weight[d][i], 4) : null,
                n: most[d][i],
              })),
            }
          : {}),
      };
    }),
  };
}

// ---------------------------------------------------------------- along

/**
 * The expensive half: where along the route the rough pavement and the
 * events are. Null when no profile can be built (no synced rides, or a
 * track too short to measure). For a pair, everything is laid along the
 * first route's line.
 */
export async function buildAlong(
  userId: string,
  core: RouteCore,
): Promise<RouteAlong | null> {
  const profile = await loadProfile(userId, core);
  if (!profile) return null;
  const pair = core.routeIds.length > 1;
  const { track, binM } = profile;
  const nBins = profile.bins.length;
  const index = new TrackIndex(track);
  const routeOf = new Map(core.rideRows.map((x) => [x.id, x.routeId]));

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
    return {
      atM: i * binM,
      bumpiness: b.g,
      rides: b.n,
      lat,
      lon,
      ...(pair && b.by
        ? {
            byRoute: b.by.map((v, d) => ({
              routeId: core.routeIds[d],
              bumpiness: v.g,
              rides: v.n,
            })),
          }
        : {}),
    };
  });

  // Which kinds get a strip and hotspots: hard brakes, close calls,
  // built-in kinds, then the rider's most-used custom kinds.
  const summaries = core.stats.events;
  const customs = summaries.filter((s) => s.custom && s.total > 0).slice(0, MAX_CUSTOM_KINDS_ALONG);
  const shown = [
    ...summaries.filter((s) => !s.custom && (s.total > 0 || s.key === 'hard-brake' || s.key === 'close-call')),
    ...customs,
  ];
  const shownKeys = new Set(shown.map((s) => s.key));

  type Placed = { m: number; lat: number; lon: number; rideId: string };
  const placed = new Map<string, Placed[]>();
  const off = new Map<string, number>(); // "key|routeId" -> events off the line
  for (const e of core.rawEvents) {
    const m = index.nearest(e.lat, e.lon, EVENT_SNAP_M);
    if (m === null) {
      if (pair && shownKeys.has(e.key)) {
        const k = `${e.key}|${routeOf.get(e.rideId) ?? ''}`;
        off.set(k, (off.get(k) ?? 0) + 1);
      }
      continue;
    }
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
        ...(pair
          ? {
              byRoute: core.routeIds.map((routeId) => {
                const own = group.filter((p) => routeOf.get(p.rideId) === routeId);
                return {
                  routeId,
                  rides: new Set(own.map((p) => p.rideId)).size,
                  events: own.length,
                };
              }),
            }
          : {}),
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
    ...(pair
      ? {
          axisRouteId: core.routeIds[0],
          unplaced: shown.flatMap((s) =>
            core.routeIds
              .map((routeId) => ({ key: s.key, routeId, events: off.get(`${s.key}|${routeId}`) ?? 0 }))
              .filter((u) => u.events > 0),
          ),
        }
      : {}),
  };
}

/** Everything for one route, for the API. Null when it isn't the user's. */
export async function computeRouteStats(
  userId: string,
  routeId: string,
): Promise<RouteStats | null> {
  const core = await loadRouteCore(userId, routeId);
  if (!core) return null;
  return { ...core.stats, along: await buildAlong(userId, core) };
}

/** Everything for a pair, for the API. Null when the route isn't paired. */
export async function computePairStats(
  userId: string,
  routeId: string,
): Promise<RouteStats | null> {
  const core = await loadPairCore(userId, routeId);
  if (!core) return null;
  return { ...core.stats, along: await buildAlong(userId, core) };
}
