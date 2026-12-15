// Colours and wording shared by the route page's chart, map and lists.
//
// The three event colours pass the data-viz palette checks (lightness
// band, colour-blind separation, 3:1 contrast) on both the light and
// the dark chart surface, and follow the ride map's markers: red hard
// brakes, purple close calls, cyan logged events. Every other kind (the
// rider's own labels) shares one neutral, and is told apart by its
// label, which is always shown beside it.
const COLORS: Record<string, string> = {
  'hard-brake': '#dd2222',
  'close-call': '#8c40d9',
  'other:blocked-lane': '#0891b2',
};
const NEUTRAL = '#64748b';

export function eventColor(key: string): string {
  return COLORS[key] ?? NEUTRAL;
}

/** Kinds drawn on the map before the rider touches a toggle. */
export function shownByDefault(key: string): boolean {
  return key in COLORS;
}

const M_PER_MILE = 1609.344;

export function miles(m: number, digits = 1): string {
  return (m / M_PER_MILE).toFixed(digits);
}

/** "on 44% of rides", "about 1 ride in 9", "on every ride". */
export function howOften(share: number | null): string {
  if (share === null) return 'not enough rides yet';
  if (share <= 0) return 'not yet';
  if (share >= 0.995) return 'on every ride';
  if (share >= 0.2) return `on ${Math.round(share * 100)}% of rides`;
  return `about 1 ride in ${Math.round(1 / share)}`;
}

export function rideWord(n: number): string {
  return `${n} ride${n === 1 ? '' : 's'}`;
}
