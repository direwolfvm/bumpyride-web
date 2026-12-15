'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RouteAlong } from '@/lib/route-stats';
import { eventColor, inSentence, miles, rideWord } from './event-style';

// Bumpiness and events along the route, on one shared axis of miles
// from the start. The bumpiness panel and each event strip have their
// own vertical scale (different units never share one), but a single
// crosshair runs through all of them, so "what happens at mile 2.5" is
// one glance. Every value is also in the table under the chart.

const M_PER_MILE = 1609.344;
const LEFT = 40;
const RIGHT = 12;
const BUMP_TOP = 24;
const BUMP_H = 150;
const STRIP_TITLE_H = 26;
const STRIP_H = 30;
const AXIS_H = 34;
const TICK_STEPS_MI = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50];

function stepFor(lengthMi: number, maxCount: number): number {
  return TICK_STEPS_MI.find((s) => lengthMi / s <= maxCount) ?? 100;
}

export function AlongChart({
  along,
  active,
  onActive,
  directionNames,
}: {
  along: RouteAlong;
  active: number | null;
  onActive: (bin: number | null) => void;
  // Pair only: route id -> short name, for each direction's own value.
  directionNames?: Record<string, string>;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  // Pointer height, so the tooltip stays beside it; null for keyboard use.
  const [tipY, setTipY] = useState<number | null>(null);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(240, el.clientWidth)));
    ro.observe(el);
    setWidth(Math.max(240, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const { bins, binM, lengthM } = along;
  const n = bins.length;
  const strips = along.events.filter((e) => e.ridesPerBin.some((v) => v > 0));
  const plotW = width - LEFT - RIGHT;
  const x = (m: number) => LEFT + (Math.min(m, lengthM) / lengthM) * plotW;
  const center = (i: number) => x((i + 0.5) * binM);

  const maxG = Math.max(...bins.map((b) => b.bumpiness ?? 0), 0);
  const yMax = Math.max(0.3, Math.ceil(maxG * 10) / 10);
  const bumpBottom = BUMP_TOP + BUMP_H;
  const y = (g: number) => bumpBottom - (g / yMax) * BUMP_H;

  const stripTop = (k: number) => bumpBottom + k * (STRIP_TITLE_H + STRIP_H) + STRIP_TITLE_H;
  const plotBottom = strips.length > 0 ? stripTop(strips.length - 1) + STRIP_H : bumpBottom;
  const height = plotBottom + AXIS_H;

  // Line + area, broken wherever no sampled ride has data.
  const { line, area } = useMemo(() => {
    let line = '';
    let area = '';
    let run: Array<[number, number]> = [];
    const flush = () => {
      if (run.length === 1) {
        // A lone bin still gets a visible stub.
        const [cx, cy] = run[0];
        line += `M${cx - 2},${cy}L${cx + 2},${cy}`;
      } else if (run.length > 1) {
        const pts = run.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join('L');
        line += `M${pts}`;
        area += `M${run[0][0].toFixed(1)},${bumpBottom}L${pts}L${run[run.length - 1][0].toFixed(1)},${bumpBottom}Z`;
      }
      run = [];
    };
    bins.forEach((b, i) => {
      if (b.bumpiness === null) flush();
      else run.push([center(i), y(b.bumpiness)]);
    });
    flush();
    return { line, area };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bins, width, yMax]);

  const lengthMi = lengthM / M_PER_MILE;
  const tickStep = stepFor(lengthMi, width < 520 ? 6 : 10);
  const ticks: number[] = [];
  for (let t = 0; t <= lengthMi + 1e-9; t += tickStep) ticks.push(Math.round(t * 100) / 100);

  const binAt = (clientX: number): number | null => {
    const el = wrapRef.current;
    if (!el) return null;
    const px = clientX - el.getBoundingClientRect().left - LEFT;
    if (px < -6 || px > plotW + 6) return null;
    return Math.min(n - 1, Math.max(0, Math.floor((px / plotW) * n)));
  };

  const a = active !== null && active >= 0 && active < n ? active : null;
  const tipLeft = a !== null && center(a) > width / 2;

  // Table view: the same data in stretches of a readable size.
  const segStep = stepFor(lengthMi, 14) < 0.25 ? 0.25 : stepFor(lengthMi, 14);
  const segments = useMemo(() => {
    const out: Array<{ from: number; to: number; g: number | null; counts: number[] }> = [];
    for (let from = 0; from < lengthMi - 1e-9; from += segStep) {
      const to = Math.min(lengthMi, from + segStep);
      let sum = 0;
      let w = 0;
      const counts = strips.map(() => 0);
      bins.forEach((b, i) => {
        const mid = ((i + 0.5) * binM) / M_PER_MILE;
        if (mid < from || mid >= to) return;
        if (b.bumpiness !== null) {
          sum += b.bumpiness;
          w += 1;
        }
        strips.forEach((s, k) => {
          counts[k] += s.eventsPerBin[i];
        });
      });
      out.push({ from, to, g: w > 0 ? sum / w : null, counts });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [along, segStep]);

  return (
    <div>
      <div
        ref={wrapRef}
        className="relative outline-none focus-visible:ring-2 focus-visible:ring-accent"
        tabIndex={0}
        role="group"
        aria-label="Bumpiness and events along the route. Use the left and right arrow keys to move along it."
        onPointerMove={(e) => {
          const el = wrapRef.current;
          if (el) setTipY(e.clientY - el.getBoundingClientRect().top);
          onActive(binAt(e.clientX));
        }}
        onPointerLeave={() => {
          setTipY(null);
          onActive(null);
        }}
        onBlur={() => onActive(null)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const d = e.key === 'ArrowRight' ? 1 : -1;
            onActive(Math.min(n - 1, Math.max(0, (a ?? (d > 0 ? -1 : n)) + d)));
          } else if (e.key === 'Home') {
            e.preventDefault();
            onActive(0);
          } else if (e.key === 'End') {
            e.preventDefault();
            onActive(n - 1);
          } else if (e.key === 'Escape') {
            onActive(null);
          }
        }}
      >
        <svg width={width} height={height} role="img" aria-hidden className="block select-none">
          {/* Bumpiness */}
          <text x={LEFT} y={14} className="fill-text text-[12px]">
            Bumpiness
            <tspan className="fill-text-dim">
              {' '}
              ·{' '}
              {directionNames
                ? `${width < 520 ? '' : 'average of '}both directions' latest rides, in g`
                : `${width < 520 ? '' : 'average of your '}latest ${rideWord(along.sampleRides)}, in g`}
            </tspan>
          </text>
          {[0, yMax / 2, yMax].map((g) => (
            <g key={g}>
              <line x1={LEFT} x2={width - RIGHT} y1={y(g)} y2={y(g)} className="stroke-border" strokeWidth={1} />
              <text x={LEFT - 6} y={y(g) + 4} textAnchor="end" className="fill-text-dim text-[11px] tabular-nums">
                {g === 0 ? '0' : g.toFixed(2).replace(/0$/, '')}
              </text>
            </g>
          ))}
          <path d={area} className="fill-accent-strong" opacity={0.12} />
          <path d={line} fill="none" className="stroke-accent-strong" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

          {/* One strip per kind of event */}
          {strips.map((s, k) => {
            const top = stripTop(k);
            const most = Math.max(...s.ridesPerBin);
            const binW = plotW / n;
            return (
              <g key={s.key}>
                <circle cx={LEFT + 5} cy={top - 10} r={4} fill={eventColor(s.key)} />
                <text x={LEFT + 14} y={top - 6} className="fill-text text-[12px]">
                  {s.label}
                  <tspan className="fill-text-dim">
                    {' '}
                    · tallest bar: {rideWord(most)}
                  </tspan>
                </text>
                <line x1={LEFT} x2={width - RIGHT} y1={top + STRIP_H} y2={top + STRIP_H} className="stroke-border" strokeWidth={1} />
                {s.ridesPerBin.map((v, i) => {
                  if (v === 0) return null;
                  const h = Math.max(3, (v / most) * STRIP_H);
                  const w = Math.max(2, binW - 1);
                  const bx = LEFT + i * binW + (binW - w) / 2;
                  return (
                    <path
                      key={i}
                      d={`M${bx},${top + STRIP_H}v${-(h - 1.5)}q0,-1.5 1.5,-1.5h${w - 3 > 0 ? w - 3 : 0}q1.5,0 1.5,1.5v${h - 1.5}z`}
                      fill={eventColor(s.key)}
                      opacity={a === null || a === i ? 1 : 0.55}
                    />
                  );
                })}
              </g>
            );
          })}

          {/* Miles from the start */}
          {ticks.map((t) => (
            <g key={t}>
              <line x1={x(t * M_PER_MILE)} x2={x(t * M_PER_MILE)} y1={plotBottom} y2={plotBottom + 4} className="stroke-border-strong" strokeWidth={1} />
              <text x={x(t * M_PER_MILE)} y={plotBottom + 16} textAnchor="middle" className="fill-text-dim text-[11px] tabular-nums">
                {t}
              </text>
            </g>
          ))}
          <text x={width - RIGHT} y={plotBottom + 30} textAnchor="end" className="fill-text-dim text-[11px]">
            miles from the start
          </text>

          {/* Crosshair */}
          {a !== null && (
            <g pointerEvents="none">
              <line x1={center(a)} x2={center(a)} y1={BUMP_TOP} y2={plotBottom} className="stroke-text-muted" strokeWidth={1} />
              {bins[a].bumpiness !== null && (
                <circle cx={center(a)} cy={y(bins[a].bumpiness!)} r={5} className="fill-accent-strong stroke-surface" strokeWidth={2} />
              )}
            </g>
          )}
        </svg>

        {a !== null && (
          <div
            className="pointer-events-none absolute z-10 min-w-40 rounded-md border border-border-strong bg-surface-2 px-3 py-2 text-xs shadow-lg"
            style={{
              top: tipY === null ? BUMP_TOP : Math.max(0, Math.min(height - 150, tipY - 24)),
              ...(tipLeft ? { right: width - center(a) + 12 } : { left: center(a) + 12 }),
            }}
          >
            <div className="font-medium text-text">Mile {miles(bins[a].atM + binM / 2)}</div>
            <div className="mt-1 text-text-muted">
              <span className="font-medium tabular-nums text-text">
                {bins[a].bumpiness === null ? '—' : `${bins[a].bumpiness!.toFixed(2)} g`}
              </span>{' '}
              bumpiness
            </div>
            {directionNames &&
              bins[a].byRoute?.map((d) => (
                <div key={d.routeId} className="pl-2 text-text-dim">
                  <span className="tabular-nums text-text-muted">
                    {d.bumpiness === null ? '—' : `${d.bumpiness.toFixed(2)} g`}
                  </span>{' '}
                  {directionNames[d.routeId] ?? ''}
                </div>
              ))}
            {strips.map((s) =>
              s.ridesPerBin[a] > 0 ? (
                <div key={s.key} className="mt-0.5 flex items-center gap-1.5 text-text-muted">
                  <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: eventColor(s.key) }} />
                  <span>
                    <span className="font-medium tabular-nums text-text">{rideWord(s.ridesPerBin[a])}</span>{' '}
                    with {inSentence(s.key, s.label)}
                  </span>
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>

      <details className="mt-3 text-xs">
        <summary className="cursor-pointer text-text-muted hover:text-text">Show as a table</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left tabular-nums">
            <thead>
              <tr className="border-b border-border text-text-muted">
                <th scope="col" className="py-1.5 pr-4 font-medium">Stretch</th>
                <th scope="col" className="py-1.5 pr-4 text-right font-medium">Bumpiness</th>
                {strips.map((s) => (
                  <th key={s.key} scope="col" className="py-1.5 pr-4 text-right font-medium">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {segments.map((seg) => (
                <tr key={seg.from} className="border-b border-border last:border-b-0">
                  <th scope="row" className="py-1.5 pr-4 font-normal text-text-muted">
                    Mile {seg.from.toFixed(2).replace(/\.?0+$/, '') || '0'}–{seg.to.toFixed(2).replace(/\.?0+$/, '')}
                  </th>
                  <td className="py-1.5 pr-4 text-right">{seg.g === null ? '—' : `${seg.g.toFixed(2)} g`}</td>
                  {seg.counts.map((c, k) => (
                    <td key={strips[k].key} className="py-1.5 pr-4 text-right">
                      {c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-text-dim">Event columns count every event on every ride.</p>
        </div>
      </details>
    </div>
  );
}
