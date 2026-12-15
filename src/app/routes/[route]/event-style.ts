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

// A pair's two directions, in `directions` order. Validated as a
// two-colour palette on both chart surfaces; the first is the accent
// the single-route charts already use.
export const DIRECTION_COLORS = ['var(--color-accent-strong)', '#d97706'] as const;

/**
 * Names for a pair's two routes with the words they share dropped, as
 * the app does: "Trail north" and "Trail south" become "north" and
 * "south". Falls back to the full names when that would leave nothing.
 */
export function shortNames(a: string, b: string): [string, string] {
  const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);
  const wa = words(a);
  const wb = words(b);
  const lower = (w: string) => w.toLowerCase();
  const inB = new Set(wb.map(lower));
  const inA = new Set(wa.map(lower));
  const ra = wa.filter((w) => !inB.has(lower(w))).join(' ');
  const rb = wb.filter((w) => !inA.has(lower(w))).join(' ');
  return ra && rb ? [ra, rb] : [a, b];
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

/**
 * An event label inside a sentence: built-in kinds in lower case ("hard
 * brakes"), the rider's own labels exactly as they wrote them.
 */
export function inSentence(key: string, label: string): string {
  return key.startsWith('custom:') ? label : label.toLowerCase();
}

/** "1 blocked lane", "9 blocked lanes", "14 Video Sync". */
export function countOf(n: number, key: string, label: string): string {
  const text = inSentence(key, label);
  const one = n === 1 && !key.startsWith('custom:') && text.endsWith('s');
  return `${n} ${one ? text.slice(0, -1) : text}`;
}

export function rideWord(n: number): string {
  return `${n} ride${n === 1 ? '' : 's'}`;
}
