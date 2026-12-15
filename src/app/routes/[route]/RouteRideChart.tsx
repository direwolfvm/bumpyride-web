'use client';

import Link from 'next/link';
import { useState } from 'react';

// Ride-by-ride comparison for a route: five small multiples sharing one
// x order (rides, oldest first), each on its own axis from zero. The
// measures have different units, so they never share a scale. Hovering
// or focusing a ride highlights it in all five and fills the readout;
// every value is also in the table below the chart.

export type ChartRide = {
  id: string;
  label: string;   // date + time, already formatted
  points: number;
  bump: number;    // g
  minutes: number;
  brakes: number;
  reports: number;
};

type Metric = {
  key: 'points' | 'bump' | 'minutes' | 'brakes' | 'reports';
  title: string;
  note?: string;
  fmt: (v: number) => string;
};

const METRICS: Metric[] = [
  { key: 'points', title: 'Points', fmt: (v) => `${v.toLocaleString()} pts` },
  { key: 'bump', title: 'Average bumpiness', note: 'lower is smoother', fmt: (v) => `${v.toFixed(2)} g` },
  { key: 'minutes', title: 'Time', fmt: (v) => `${Math.round(v)} min` },
  { key: 'brakes', title: 'Hard brakes', fmt: (v) => `${v} hard brake${v === 1 ? '' : 's'}` },
  { key: 'reports', title: 'Reports', note: 'close calls and logged events', fmt: (v) => `${v} report${v === 1 ? '' : 's'}` },
];

export function RouteRideChart({ rides }: { rides: ChartRide[] }) {
  const [active, setActive] = useState<number | null>(null);
  const shown = active ?? rides.length - 1;
  const r = rides[shown];

  return (
    <div onMouseLeave={() => setActive(null)}>
      <p className="min-h-5 text-xs text-text-muted" aria-live="polite">
        {r && (
          <>
            <span className="font-medium text-text">{r.label}</span>
            {active === null && <span className="text-text-dim"> (latest)</span>}
            {' · '}
            {METRICS.map((m) => m.fmt(r[m.key])).join(' · ')}
          </>
        )}
      </p>
      <div className="mt-3 space-y-5">
        {METRICS.map((m) => {
          const max = Math.max(...rides.map((x) => x[m.key]), 0);
          const top = max > 0 ? max : 1;
          return (
            <div key={m.key}>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="text-text">
                  {m.title}
                  {m.note && <span className="text-text-dim"> · {m.note}</span>}
                </span>
                <span className="tabular-nums text-text-dim">max {m.fmt(max)}</span>
              </div>
              <div className="mt-1.5 flex h-16 items-end gap-[2px] border-b border-t border-border">
                {rides.map((x, i) => {
                  const h = (x[m.key] / top) * 100;
                  const dim = active !== null && active !== i;
                  return (
                    <Link
                      key={x.id}
                      href={`/rides/${x.id}`}
                      aria-label={`${x.label}: ${m.fmt(x[m.key])}`}
                      onMouseEnter={() => setActive(i)}
                      onFocus={() => setActive(i)}
                      onBlur={() => setActive(null)}
                      className="flex h-full min-w-[2px] max-w-[24px] flex-1 items-end outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <span
                        className={`block w-full rounded-t-[4px] bg-accent-strong transition-opacity ${dim ? 'opacity-40' : ''}`}
                        style={{ height: `${h}%` }}
                      />
                    </Link>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
