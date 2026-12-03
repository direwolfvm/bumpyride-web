// Ride weather: the readings iOS saves while recording
// (weatherSamples, see bumpy-ride/docs/WEATHER_IOS_HANDOFF.md), and the
// per-ride stats the weather achievements are built on.
//
// OLDER APPS. Weather is additive and optional end to end. A ride from
// an app that doesn't save weather simply has no readings, so it earns
// no weather achievements and nothing else changes. When an older app
// re-uploads a ride that a newer app recorded (a second device, a
// rename, an on-device trim), the field is omitted and the stored
// readings are kept — the same "omitted = leave alone" rule as the
// event arrays.
//
// Thresholds were calibrated against 353 real rides (Apr–Dec 2026, DC)
// matched to hourly reanalysis weather, plus last winter's weather run
// through the same commute pattern. Wind in particular is light: only
// 0.6% of miles saw a 10+ mph head-on component.

export const MPS_TO_MPH = 2.2369362920544;
export const METERS_PER_MILE = 1609.344;

// A reading applies to riding within this long of its timestamp. iOS
// refreshes every 15 min or 2 mi, so a ride with working weather
// always has a reading well inside this.
export const WEATHER_SAMPLE_MAX_GAP_MS = 45 * 60 * 1000;

// Riding stretches that count: both fixes moving, fixes close together.
const MIN_SPEED_MPS = 1;
const MAX_FIX_GAP_S = 30;

// Bands. Feels-like temperature, in °F.
export const COLD_MAX_F = 40;
export const HEAT_MIN_F = 86;
export const HEAT_MAX_F = 100; // above this nothing counts: no reward for danger
// Head-on wind component, in mph.
export const HEADWIND_MPH = 8; // lifetime ladders (head and tail)
export const GALE_FORCE_MPH = [6, 8, 10] as const; // per-ride tiers
export const GALE_FORCE_MIN_M = 2 * METERS_PER_MILE;

// WeatherKit WeatherCondition raw values in which riding COUNTS toward
// weather achievements. Deliberately an allow-list: rain, snow, ice,
// hail, storms, smoke and dust are excluded, and so is any condition we
// don't know yet (an open set — newer iOS may send new cases), so a
// new value can only ever fail closed. Drizzle counts.
export const RIDEABLE_CONDITIONS: ReadonlySet<string> = new Set([
  'clear',
  'mostlyClear',
  'partlyCloudy',
  'mostlyCloudy',
  'cloudy',
  'foggy',
  'haze',
  'breezy',
  'windy',
  'hot',
  'frigid',
  'drizzle',
]);

export type WeatherSample = {
  timestamp: Date;
  apparentTemperatureC: number;
  windSpeedMps: number;
  windDirectionDeg: number; // compass degrees the wind comes FROM
  condition: string;
};

export type RideWeatherStats = {
  coldM: number;   // feels-like <= COLD_MAX_F
  heatM: number;   // feels-like in [HEAT_MIN_F, HEAT_MAX_F]
  head6M: number;  // head-on wind >= 6 mph
  head8M: number;  // >= 8 mph
  head10M: number; // >= 10 mph
  tail8M: number;  // tailwind >= 8 mph
  coveredM: number; // moving distance that had a usable reading
};

type Fix = {
  timestamp: string;
  latitude: number;
  longitude: number;
  speed: number;
};

/**
 * Weather stats for one ride: how far it went in each band. Returns
 * null when no moving stretch had a reading within
 * WEATHER_SAMPLE_MAX_GAP_MS — the caller stores nothing for the ride.
 *
 * Each stretch between two consecutive moving fixes takes the nearest
 * reading in time. Head-on wind is windSpeed * cos(windFrom - heading):
 * positive into the wind, negative with it behind, near zero for a
 * crosswind.
 */
export function computeRideWeatherStats(
  points: readonly Fix[],
  samples: readonly WeatherSample[],
): RideWeatherStats | null {
  if (samples.length === 0 || points.length < 2) return null;
  const sorted = [...samples].sort(
    (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
  );
  const times = sorted.map((s) => s.timestamp.getTime());

  const nearest = (t: number): WeatherSample | null => {
    // Binary search for the first reading at or after t.
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    let best = -1;
    let bestGap = Infinity;
    for (const i of [lo - 1, lo]) {
      if (i < 0 || i >= times.length) continue;
      const gap = Math.abs(times[i] - t);
      if (gap < bestGap) {
        best = i;
        bestGap = gap;
      }
    }
    return best >= 0 && bestGap <= WEATHER_SAMPLE_MAX_GAP_MS ? sorted[best] : null;
  };

  const stats: RideWeatherStats = {
    coldM: 0,
    heatM: 0,
    head6M: 0,
    head8M: 0,
    head10M: 0,
    tail8M: 0,
    coveredM: 0,
  };
  const R = 6371000;
  const rad = Math.PI / 180;

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a.speed < MIN_SPEED_MPS || b.speed < MIN_SPEED_MPS) continue;
    const ta = Date.parse(a.timestamp);
    const tb = Date.parse(b.timestamp);
    const dtS = (tb - ta) / 1000;
    if (!(dtS > 0 && dtS <= MAX_FIX_GAP_S)) continue;

    const midLat = ((a.latitude + b.latitude) / 2) * rad;
    const dx = (b.longitude - a.longitude) * rad * Math.cos(midLat) * R;
    const dy = (b.latitude - a.latitude) * rad * R;
    const m = Math.hypot(dx, dy);
    // Ignore GPS jumps faster than 60 m/s.
    if (m < 0.5 || m > 60 * dtS) continue;

    const w = nearest((ta + tb) / 2);
    if (!w) continue;
    stats.coveredM += m;
    if (!RIDEABLE_CONDITIONS.has(w.condition)) continue;

    const feelsF = (w.apparentTemperatureC * 9) / 5 + 32;
    if (feelsF <= COLD_MAX_F) stats.coldM += m;
    if (feelsF >= HEAT_MIN_F && feelsF <= HEAT_MAX_F) stats.heatM += m;

    const heading = Math.atan2(dx, dy) / rad; // compass degrees
    const headMph =
      w.windSpeedMps * MPS_TO_MPH * Math.cos((w.windDirectionDeg - heading) * rad);
    if (headMph >= 6) stats.head6M += m;
    if (headMph >= 8) stats.head8M += m;
    if (headMph >= 10) stats.head10M += m;
    if (headMph <= -HEADWIND_MPH) stats.tail8M += m;
  }

  return stats.coveredM > 0 ? stats : null;
}

/**
 * Gale Force tier for a ride: the strongest head-on wind (6, 8 or 10
 * mph) the rider rode into for at least 2 miles, or 0.
 */
export function galeForceMph(s: RideWeatherStats | null): number {
  if (!s) return 0;
  if (s.head10M >= GALE_FORCE_MIN_M) return 10;
  if (s.head8M >= GALE_FORCE_MIN_M) return 8;
  if (s.head6M >= GALE_FORCE_MIN_M) return 6;
  return 0;
}

// The same, as SQL over `ride_weather_stats ws` (NULL ws -> 0). Used by
// the opt-in achievements backfill.
export const GALE_FORCE_MPH_SQL = `
  CASE
    WHEN ws.head10_m >= ${GALE_FORCE_MIN_M} THEN 10
    WHEN ws.head8_m  >= ${GALE_FORCE_MIN_M} THEN 8
    WHEN ws.head6_m  >= ${GALE_FORCE_MIN_M} THEN 6
    ELSE 0
  END
`;
