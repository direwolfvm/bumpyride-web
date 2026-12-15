import { Suspense } from 'react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/auth';
import { formatDateTime, formatDistance, formatDuration, formatSpeed } from '@/lib/formatters';
import {
  PROFILE_SAMPLE_RIDES,
  buildAlong,
  findPartner,
  loadPairCore,
  loadRouteCore,
  pairOrder,
  type EventSummary,
  type RouteCore,
  type RouteDirection,
} from '@/lib/route-stats';
import { RouteExplorer } from './RouteExplorer';
import { RouteRideChart } from './RouteRideChart';
import { DIRECTION_COLORS, countOf, howOften, rideWord, shortNames } from './event-style';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Route' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The ride-by-ride chart gets cramped past this many bars; the table
// lists every ride.
const CHART_MAX_RIDES = 60;

const minutes = (sec: number) => `${Math.round(sec / 60)} min`;
const perRide = (v: number) => (v >= 10 ? v.toFixed(0) : v.toFixed(1));
const pct = (v: number) => `${Math.round(v * 100)}%`;

type Dir = { id: string; name: string; short: string };

export default async function RoutePage({
  params,
  searchParams,
}: {
  params: Promise<{ route: string }>;
  searchParams: Promise<{ view?: string }>;
}) {
  const session = await auth();
  const { route: routeId } = await params;
  const { view } = await searchParams;
  if (!session?.user?.id) {
    redirect(`/login?next=${encodeURIComponent(`/routes/${routeId}`)}`);
  }
  if (!UUID_RE.test(routeId)) notFound();
  const userId = session.user.id;

  // A paired route (the same trip the other way) gets a switch: this
  // route, the other, or both together. ?view=both on a route that
  // isn't paired just shows the route.
  const found = await findPartner(userId, routeId);
  let dirs: [Dir, Dir] | null = null;
  if (found) {
    const [a, b] = pairOrder(found.route, found.partner);
    const [sa, sb] = shortNames(a.name, b.name);
    dirs = [
      { id: a.id, name: a.name, short: sa },
      { id: b.id, name: b.name, short: sb },
    ];
  }
  const both = view === 'both' && dirs !== null;

  const core = both ? await loadPairCore(userId, routeId) : await loadRouteCore(userId, routeId);
  if (!core) notFound();
  const { route, typical, totals, events, rides, directions } = core.stats;
  const n = rides.length;
  const notSynced = route.ridesListed - n;
  const chartRides = rides.slice(-CHART_MAX_RIDES);
  const event = (key: string) => events.find((e) => e.key === key);
  const brakes = event('hard-brake');
  const closeCalls = event('close-call');
  const blocked = event('other:blocked-lane');
  const shortOf = new Map(dirs?.map((d) => [d.id, d.short]) ?? []);
  const seriesOf = new Map(dirs?.map((d, i) => [d.id, i]) ?? []);
  const speed = typical.medianSpeedMps ?? typical.speedMps;

  return (
    <div className="mx-auto max-w-5xl">
      <p className="text-sm">
        <Link href="/routes" className="text-accent hover:underline">
          ← Routes
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
        {both && dirs ? (
          <>
            {dirs[0].name} <span className="text-text-muted">⇄</span> {dirs[1].name}
          </>
        ) : (
          route.name
        )}
      </h1>
      <p className="mt-1 text-sm text-text-muted">
        {n === 0
          ? 'No rides on this route have synced yet.'
          : `${rideWord(n)} · ${formatDistance(totals.distanceM)} · ${formatDuration(totals.durationSec)} in the saddle · ${totals.points.toLocaleString()} points`}
        {notSynced > 0 && (
          <>
            {' '}
            · {notSynced} more on your phone that haven&apos;t synced
          </>
        )}
      </p>

      {dirs && (
        <nav aria-label="Direction" className="mt-4 inline-flex overflow-hidden rounded-lg border border-border text-sm">
          {[
            { href: `/routes/${dirs[0].id}`, label: dirs[0].short, on: !both && route.id === dirs[0].id },
            { href: `/routes/${dirs[1].id}`, label: dirs[1].short, on: !both && route.id === dirs[1].id },
            { href: `/routes/${dirs[0].id}?view=both`, label: 'Both', on: both },
          ].map((t) => (
            <Link
              key={t.href}
              href={t.href}
              aria-current={t.on ? 'page' : undefined}
              className={`border-l border-border px-3 py-1.5 first:border-l-0 ${
                t.on ? 'bg-accent-soft font-medium text-text' : 'text-text-muted hover:bg-surface-2 hover:text-text'
              }`}
            >
              {t.label}
            </Link>
          ))}
        </nav>
      )}

      {n > 0 && typical.durationSec && (
        <>
          <section className="mt-6">
            <SectionTitle>A typical ride</SectionTitle>
            {both && dirs && directions ? (
              <DirectionsTable dirs={dirs} directions={directions} events={events} />
            ) : (
              <>
                <p className="mt-2 max-w-3xl text-text">
                  A typical ride takes{' '}
                  <strong>{minutes(typical.durationSec.median)}</strong>
                  {typical.distanceM !== null && (
                    <>
                      {' '}
                      for <strong>{formatDistance(typical.distanceM)}</strong>
                    </>
                  )}
                  {speed !== null && (
                    <>
                      , at about <strong>{formatSpeed(speed)}</strong> with stops
                    </>
                  )}
                  .
                  {n >= 5 && (
                    <>
                      {' '}
                      Your fastest took {minutes(typical.durationSec.fastest)}; most take{' '}
                      {Math.round(typical.durationSec.p10 / 60)} to {minutes(typical.durationSec.p90)}.
                    </>
                  )}
                  {brakes && brakes.perRide !== null && (
                    <>
                      {' '}
                      Expect about <strong>{perRide(brakes.perRide)} hard brakes</strong>.
                    </>
                  )}
                  {blocked && blocked.share !== null && (
                    <>
                      {' '}
                      You report a blocked lane <strong>{howOften(blocked.share)}</strong>
                      {closeCalls && closeCalls.share !== null && closeCalls.total > 0 ? (
                        <>
                          {' '}
                          and a close call <strong>{howOften(closeCalls.share)}</strong>.
                        </>
                      ) : (
                        '.'
                      )}
                    </>
                  )}
                </p>
                <dl className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
                  <Stat
                    label="Usual time"
                    value={minutes(typical.durationSec.median)}
                    hint={`fastest ${minutes(typical.durationSec.fastest)} · most ${Math.round(typical.durationSec.p10 / 60)} to ${minutes(typical.durationSec.p90)}`}
                  />
                  <Stat label="Usual speed" value={speed !== null ? formatSpeed(speed) : '—'} hint="stops included" />
                  <Stat
                    label="Points per ride"
                    value={typical.pointsPerRide !== null ? Math.round(typical.pointsPerRide).toLocaleString() : '—'}
                    hint={typical.pointsPerRide === null ? 'sharing off' : 'cells + reports'}
                  />
                  <Stat
                    label="Bumpiness"
                    value={typical.avgBumpiness !== null ? `${typical.avgBumpiness.toFixed(2)} g` : '—'}
                    hint="average"
                  />
                  <Stat
                    label="Hard brakes"
                    value={brakes && brakes.perRide !== null ? perRide(brakes.perRide) : '—'}
                    hint="per ride"
                  />
                  <Stat
                    label="Close call"
                    value={closeCalls && closeCalls.share !== null ? pct(closeCalls.share) : '—'}
                    hint="of rides"
                  />
                  <Stat
                    label="Blocked lane"
                    value={blocked && blocked.share !== null ? pct(blocked.share) : '—'}
                    hint="of rides"
                  />
                  <Stat label="Distance" value={typical.distanceM !== null ? formatDistance(typical.distanceM) : '—'} hint="per ride" />
                </dl>
              </>
            )}
          </section>

          <section className="mt-8">
            <SectionTitle>What you run into</SectionTitle>
            <EventsTable events={events} dirs={both ? dirs : null} />
          </section>

          <section className="mt-8">
            <SectionTitle>Along the route</SectionTitle>
            <Suspense
              fallback={
                <div className="mt-3 rounded-lg border border-dashed border-border bg-surface p-6 text-sm text-text-muted">
                  Working out where things happen along the route…
                </div>
              }
            >
              <AlongSection userId={userId} core={core} dirs={both ? dirs : null} />
            </Suspense>
          </section>

          <section className="mt-8">
            <SectionTitle>Ride by ride</SectionTitle>
            {n > CHART_MAX_RIDES && (
              <p className="mt-1 text-xs text-text-dim">
                The latest {CHART_MAX_RIDES} of {n} rides. All of them are in the table below.
              </p>
            )}
            <div className="mt-3 rounded-lg border border-border bg-surface p-4">
              <RouteRideChart
                seriesLabels={both && dirs ? dirs.map((d) => d.short) : undefined}
                rides={chartRides.map((r) => ({
                  id: r.id,
                  label: formatDateTime(new Date(r.startedAt)),
                  points: r.points,
                  bump: r.avgBumpiness,
                  minutes: r.durationSec / 60,
                  brakes: r.hardBrakes,
                  reports: r.closeCalls + r.blockedLanes + r.otherReports,
                  series: r.routeId ? seriesOf.get(r.routeId) : undefined,
                }))}
              />
            </div>
            <div className="mt-4 overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-surface-2/50 text-left text-xs uppercase tracking-wide text-text-muted">
                    <th scope="col" className="px-3 py-3 font-medium">Started</th>
                    {both && <th scope="col" className="px-3 py-3 font-medium">Direction</th>}
                    <th scope="col" className="px-3 py-3 text-right font-medium">Points</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Bumpiness</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Time</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Distance</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Hard brakes</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Close calls</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Blocked lanes</th>
                    <th scope="col" className="px-3 py-3 text-right font-medium">Other reports</th>
                  </tr>
                </thead>
                <tbody>
                  {[...rides].reverse().map((r) => (
                    <tr key={r.id} className="border-t border-border first:border-t-0 hover:bg-surface-2/60">
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <Link href={`/rides/${r.id}`} className="text-accent hover:underline">
                          {formatDateTime(new Date(r.startedAt))}
                        </Link>
                      </td>
                      {both && (
                        <td className="px-3 py-2.5 whitespace-nowrap text-text-muted">
                          <span
                            className="mr-1.5 inline-block h-2 w-2 rounded-sm"
                            style={{ background: DIRECTION_COLORS[seriesOf.get(r.routeId ?? '') ?? 0] }}
                          />
                          {shortOf.get(r.routeId ?? '') ?? ''}
                        </td>
                      )}
                      <td className="px-3 py-2.5 text-right tabular-nums">{r.points.toLocaleString()}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{r.avgBumpiness.toFixed(2)} g</td>
                      <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">{formatDuration(r.durationSec)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">{formatDistance(r.distanceM)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{r.hardBrakes}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{r.closeCalls}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{r.blockedLanes}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{r.otherReports}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      <p className="mt-6 text-xs text-text-dim">
        Routes are made{dirs ? ' and paired' : ''} in the BumpyRide app and are private to your account.
      </p>
    </div>
  );
}

// The slow part (it reads every GPS point of the sampled rides the
// first time), streamed in behind a placeholder.
async function AlongSection({
  userId,
  core,
  dirs,
}: {
  userId: string;
  core: RouteCore;
  dirs: [Dir, Dir] | null;
}) {
  const along = await buildAlong(userId, core);
  if (!along) {
    return (
      <p className="mt-3 text-sm text-text-muted">
        There isn&apos;t enough of a track yet to measure along this route.
      </p>
    );
  }
  const labelOf = new Map(core.stats.events.map((e) => [e.key, e.label]));
  const off = dirs
    ? dirs
        .map((d) => ({
          dir: d,
          items: (along.unplaced ?? []).filter((u) => u.routeId === d.id),
        }))
        .filter((x) => x.items.length > 0)
    : [];
  const axis = dirs?.find((d) => d.id === along.axisRouteId) ?? dirs?.[0];

  return (
    <>
      <p className="mt-1 max-w-3xl text-sm text-text-muted">
        {dirs && axis
          ? `Both directions on one line, measured from the start of ${axis.name}. A place where things happen whichever way you ride shows up once, with both directions' rides behind it.`
          : 'Where the rough pavement is and where things happen, measured from the start of the route.'}
        {(dirs !== null || core.stats.rides.length > PROFILE_SAMPLE_RIDES) &&
          ` Bumpiness comes from your latest ${dirs ? `${PROFILE_SAMPLE_RIDES} rides each way` : `${along.sampleRides} rides`}, so it shows the road as it is now; events count every ride.`}
      </p>
      <div className="mt-3">
        <RouteExplorer
          along={along}
          directionNames={dirs ? Object.fromEntries(dirs.map((d) => [d.id, d.short])) : undefined}
        />
      </div>
      {off.length > 0 && (
        <div className="mt-3 rounded-lg border border-border bg-surface px-4 py-3 text-sm text-text-muted">
          <p className="text-text">Not on this line</p>
          <ul className="mt-1 space-y-1">
            {off.map(({ dir, items }) => (
              <li key={dir.id}>
                {items.map((u) => countOf(u.events, u.key, labelOf.get(u.key) ?? u.key)).join(', ')} on{' '}
                <Link href={`/routes/${dir.id}`} className="text-accent hover:underline">
                  {dir.name}
                </Link>{' '}
                happen on streets the shared line doesn&apos;t follow. They are on that
                direction&apos;s own page.
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

// A pair's two directions side by side: times and rates differ by
// direction (hills, lights, which side of the street), so one combined
// figure would describe neither.
function DirectionsTable({
  dirs,
  directions,
  events,
}: {
  dirs: [Dir, Dir];
  directions: RouteDirection[];
  events: EventSummary[];
}) {
  const by = (key: string, i: number) => events.find((e) => e.key === key)?.byRoute?.[i];
  const rate = (key: string, i: number) => {
    const b = by(key, i);
    return b && b.ridesCounted > 0 ? perRide(b.total / b.ridesCounted) : '—';
  };
  const share = (key: string, i: number) => {
    const b = by(key, i);
    return b && b.ridesCounted > 0 ? `${pct(Math.min(1, b.ridesWith / b.ridesCounted))} of rides` : '—';
  };
  const rows: Array<{ label: string; cell: (d: RouteDirection, i: number) => string }> = [
    { label: 'Rides', cell: (d) => d.route.ridesSynced.toLocaleString() },
    { label: 'Usual time', cell: (d) => (d.typical.durationSec ? minutes(d.typical.durationSec.median) : '—') },
    {
      label: 'Most rides take',
      cell: (d) =>
        d.typical.durationSec
          ? `${Math.round(d.typical.durationSec.p10 / 60)} to ${minutes(d.typical.durationSec.p90)}`
          : '—',
    },
    { label: 'Fastest', cell: (d) => (d.typical.durationSec ? minutes(d.typical.durationSec.fastest) : '—') },
    {
      label: 'Usual speed',
      cell: (d) => {
        const v = d.typical.medianSpeedMps ?? d.typical.speedMps;
        return v !== null ? formatSpeed(v) : '—';
      },
    },
    { label: 'Distance', cell: (d) => (d.typical.distanceM !== null ? formatDistance(d.typical.distanceM) : '—') },
    {
      label: 'Points per ride',
      cell: (d) => (d.typical.pointsPerRide !== null ? Math.round(d.typical.pointsPerRide).toLocaleString() : '—'),
    },
    { label: 'Bumpiness', cell: (d) => (d.typical.avgBumpiness !== null ? `${d.typical.avgBumpiness.toFixed(2)} g` : '—') },
    { label: 'Hard brakes per ride', cell: (_d, i) => rate('hard-brake', i) },
    { label: 'Close call', cell: (_d, i) => share('close-call', i) },
    { label: 'Blocked lane', cell: (_d, i) => share('other:blocked-lane', i) },
  ];
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-surface">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border bg-surface-2/50 text-left text-xs uppercase tracking-wide text-text-muted">
            <th scope="col" className="px-4 py-3 font-medium">
              <span className="sr-only">Measure</span>
            </th>
            {dirs.map((d, i) => (
              <th key={d.id} scope="col" className="px-4 py-3 text-right font-medium">
                <span className="mr-1.5 inline-block h-2 w-2 rounded-sm" style={{ background: DIRECTION_COLORS[i] }} />
                <Link href={`/routes/${d.id}`} className="hover:underline">
                  {d.name}
                </Link>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className="border-t border-border first:border-t-0">
              <th scope="row" className="px-4 py-2 text-left font-normal text-text-muted">
                {row.label}
              </th>
              {directions.map((d, i) => (
                <td key={d.route.id} className="px-4 py-2 text-right tabular-nums">
                  {row.cell(d, i)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EventsTable({ events, dirs }: { events: EventSummary[]; dirs: [Dir, Dir] | null }) {
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-surface">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border bg-surface-2/50 text-left text-xs uppercase tracking-wide text-text-muted">
            <th scope="col" className="px-4 py-3 font-medium">Event</th>
            <th scope="col" className="px-4 py-3 text-right font-medium">Total</th>
            <th scope="col" className="px-4 py-3 text-right font-medium">Per ride</th>
            <th scope="col" className="px-4 py-3 font-medium">How often</th>
            {dirs && <th scope="col" className="px-4 py-3 font-medium">By direction</th>}
            <th scope="col" className="px-4 py-3 font-medium">Breakdown</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.key} className="border-t border-border align-baseline first:border-t-0">
              <th scope="row" className="whitespace-nowrap px-4 py-2.5 text-left font-medium">
                {e.label}
                {e.custom && (
                  <span className="ml-2 text-[10px] font-normal uppercase tracking-wide text-text-dim">
                    your label
                  </span>
                )}
              </th>
              <td className="px-4 py-2.5 text-right tabular-nums">{e.total.toLocaleString()}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">
                {e.perRide === null ? '—' : e.perRide.toFixed(e.perRide >= 10 ? 0 : 2)}
              </td>
              <td className="px-4 py-2.5 whitespace-nowrap">
                {howOften(e.share)}
                {e.share !== null && (
                  <span className="text-text-dim">
                    {' '}
                    ({e.ridesWith} of {e.ridesCounted})
                  </span>
                )}
              </td>
              {dirs && (
                <td className="px-4 py-2.5 whitespace-nowrap tabular-nums text-text-muted">
                  {(e.byRoute ?? []).map((b, i) => `${b.total.toLocaleString()} ${dirs[i].short}`).join(' · ')}
                </td>
              )}
              <td className="px-4 py-2.5 text-text-muted">
                {[
                  ...e.breakdown.map((b) => `${b.label} ${b.count}`),
                  ...(e.excluded ? [`${e.excluded} false trigger${e.excluded === 1 ? '' : 's'} left out`] : []),
                ].join(' · ') || '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t border-border px-4 py-2 text-xs text-text-dim">
        &ldquo;How often&rdquo; counts only rides recorded after the app could log that
        kind of event, so older rides don&apos;t drag the numbers down.
      </p>
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-sm font-medium uppercase tracking-wide text-text-muted">{children}</h2>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="bg-surface px-4 py-3">
      <dt className="text-xs uppercase tracking-wide text-text-muted">{label}</dt>
      <dd className="mt-0.5 whitespace-nowrap text-lg font-medium tabular-nums">{value}</dd>
      {hint && <dd className="text-xs text-text-dim">{hint}</dd>}
    </div>
  );
}
