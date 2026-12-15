'use client';

import { useMemo, useState } from 'react';
import type { RouteAlong } from '@/lib/route-stats';
import { AlongChart } from './AlongChart';
import { AlongMap, type MapFocus } from './AlongMap';
import { eventColor, inSentence, miles, rideWord, shownByDefault } from './event-style';

// "Where on the route": the chart, the map and the hotspot list, kept
// in step. Moving along the chart moves a dot on the map; picking a
// hotspot flies the map there and puts the chart's crosshair on it.

export function RouteExplorer({
  along,
  directionNames,
}: {
  along: RouteAlong;
  // Pair only: route id -> short name of that direction.
  directionNames?: Record<string, string>;
}) {
  const [active, setActive] = useState<number | null>(null);
  const [focus, setFocus] = useState<MapFocus | null>(null);
  const kinds = useMemo(
    () => along.events.filter((e) => e.ridesPerBin.some((v) => v > 0)),
    [along],
  );
  const [visible, setVisible] = useState<ReadonlySet<string>>(
    () => new Set(kinds.filter((k) => shownByDefault(k.key)).map((k) => k.key)),
  );

  const toggle = (key: string) =>
    setVisible((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const groups = kinds
    .map((k) => ({ kind: k, spots: along.hotspots.filter((h) => h.key === k.key) }))
    .filter((g) => g.spots.length > 0);

  return (
    <div>
      <div className="rounded-lg border border-border bg-surface p-4">
        <AlongChart along={along} active={active} onActive={setActive} directionNames={directionNames} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div>
          {kinds.length > 0 && (
            <fieldset className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
              <legend className="sr-only">Events shown on the map</legend>
              {kinds.map((k) => (
                <label key={k.key} className="inline-flex cursor-pointer items-center gap-1.5 text-text-muted">
                  <input
                    type="checkbox"
                    checked={visible.has(k.key)}
                    onChange={() => toggle(k.key)}
                    className="accent-[var(--color-accent-strong)]"
                  />
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: eventColor(k.key) }} />
                  {k.label}
                </label>
              ))}
            </fieldset>
          )}
          <AlongMap along={along} visible={visible} activeBin={active} focus={focus} />
          <p className="mt-1.5 text-xs text-text-dim">
            The line is green where the route is smooth, through yellow and orange
            to red where it is rough. A bigger circle means more rides.
          </p>
        </div>

        <div>
          <h3 className="text-xs font-medium uppercase tracking-wide text-text-muted">
            Where it happens most
          </h3>
          {groups.length === 0 ? (
            <p className="mt-2 text-sm text-text-muted">
              Nothing has happened in the same place on two rides yet.
            </p>
          ) : (
            groups.map(({ kind, spots }) => (
              <div key={kind.key} className="mt-3">
                <div className="flex items-center gap-1.5 text-sm text-text">
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: eventColor(kind.key) }} />
                  {kind.label}
                </div>
                <ul className="mt-1">
                  {spots.map((h) => (
                    <li key={`${h.key}-${h.atM}`}>
                      <button
                        type="button"
                        onClick={() => {
                          setVisible((cur) => new Set(cur).add(h.key));
                          setActive(Math.min(along.bins.length - 1, Math.floor(h.atM / along.binM)));
                          setFocus({
                            lat: h.lat,
                            lon: h.lon,
                            text: `Mile ${miles(h.atM)}: ${inSentence(h.key, h.label)} on ${h.rides} of ${rideWord(h.ridesCounted)}`,
                          });
                        }}
                        className="block w-full rounded px-1.5 py-1 text-left text-sm hover:bg-surface-2"
                      >
                        <span className="flex items-baseline justify-between gap-3">
                          <span className="text-accent">Mile {miles(h.atM)}</span>
                          <span className="tabular-nums text-text-muted">
                            {h.rides} of {rideWord(h.ridesCounted)}
                          </span>
                        </span>
                        {directionNames && h.byRoute && (
                          <span className="block text-right text-xs tabular-nums text-text-dim">
                            {h.byRoute
                              .map((d) => `${d.rides} ${directionNames[d.routeId] ?? ''}`)
                              .join(' · ')}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
