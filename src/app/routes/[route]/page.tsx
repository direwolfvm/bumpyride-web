import { Suspense } from 'react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/auth';
import { formatDateTime, formatDistance, formatDuration, formatSpeed } from '@/lib/formatters';
import {
  PROFILE_SAMPLE_RIDES,
  buildAlong,
  loadRouteCore,
  type EventSummary,
  type RouteCore,
} from '@/lib/route-stats';
import { RouteExplorer } from './RouteExplorer';
import { RouteRideChart } from './RouteRideChart';
import { howOften, rideWord } from './event-style';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Route' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The ride-by-ride chart gets cramped past this many bars; the table
// lists every ride.
const CHART_MAX_RIDES = 60;

const minutes = (sec: number) => `${Math.round(sec / 60)} min`;
const perRide = (v: number) => (v >= 10 ? v.toFixed(0) : v.toFixed(1));

export default async function RoutePage({
  params,
}: {
  params: Promise<{ route: string }>;
}) {
  const session = await auth();
  const { route: routeId } = await params;
  if (!session?.user?.id) {
    redirect(`/login?next=${encodeURIComponent(`/routes/${routeId}`)}`);
  }
  if (!UUID_RE.test(routeId)) notFound();
  const userId = session.user.id;

  const core = await loadRouteCore(userId, routeId);
  if (!core) notFound();
  const { route, typical, totals, events, rides } = core.stats;
  const n = rides.length;
  const notSynced = route.ridesListed - n;
  const chartRides = rides.slice(-CHART_MAX_RIDES);
  const event = (key: string) => events.find((e) => e.key === key);
  const brakes = event('hard-brake');
  const closeCalls = event('close-call');
  const blocked = event('other:blocked-lane');

  return (
    <div className="mx-auto max-w-5xl">
      <p className="text-sm">
        <Link href="/routes" className="text-accent hover:underline">
          ← Routes
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
        {route.name}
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

      {n > 0 && typical.durationSec && (
        <>
          <section className="mt-6">
            <SectionTitle>A typical ride</SectionTitle>
            <p className="mt-2 max-w-3xl text-text">
              A typical ride takes{' '}
              <strong>{minutes(typical.durationSec.median)}</strong>
              {typical.distanceM !== null && (
                <>
                  {' '}
                  for <strong>{formatDistance(typical.distanceM)}</strong>
                </>
              )}
              {typical.speedMps !== null && (
                <>
                  , averaging <strong>{formatSpeed(typical.speedMps)}</strong> with stops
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
                hint={`fastest ${minutes(typical.durationSec.fastest)} · slowest ${minutes(typical.durationSec.slowest)}`}
              />
              <Stat
                label="Average speed"
                value={typical.speedMps !== null ? formatSpeed(typical.speedMps) : '—'}
                hint="stops included"
              />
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
                value={closeCalls && closeCalls.share !== null ? `${Math.round(closeCalls.share * 100)}%` : '—'}
                hint="of rides"
              />
              <Stat
                label="Blocked lane"
                value={blocked && blocked.share !== null ? `${Math.round(blocked.share * 100)}%` : '—'}
                hint="of rides"
              />
              <Stat label="Distance" value={typical.distanceM !== null ? formatDistance(typical.distanceM) : '—'} hint="per ride" />
            </dl>
          </section>

          <section className="mt-8">
            <SectionTitle>What you run into</SectionTitle>
            <EventsTable events={events} />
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
              <AlongSection userId={userId} core={core} />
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
                rides={chartRides.map((r) => ({
                  id: r.id,
                  label: formatDateTime(new Date(r.startedAt)),
                  points: r.points,
                  bump: r.avgBumpiness,
                  minutes: r.durationSec / 60,
                  brakes: r.hardBrakes,
                  reports: r.closeCalls + r.blockedLanes + r.otherReports,
                }))}
              />
            </div>
            <div className="mt-4 overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-surface-2/50 text-left text-xs uppercase tracking-wide text-text-muted">
                    <th scope="col" className="px-3 py-3 font-medium">Started</th>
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
        Routes are made in the BumpyRide app and are private to your account.
      </p>
    </div>
  );
}

// The slow part (it reads every GPS point of the sampled rides the
// first time), streamed in behind a placeholder.
async function AlongSection({ userId, core }: { userId: string; core: RouteCore }) {
  const along = await buildAlong(userId, core);
  if (!along) {
    return (
      <p className="mt-3 text-sm text-text-muted">
        There isn&apos;t enough of a track yet to measure along this route.
      </p>
    );
  }
  return (
    <>
      <p className="mt-1 max-w-3xl text-sm text-text-muted">
        Where the rough pavement is and where things happen, measured from the
        start of the route.
        {core.stats.rides.length > PROFILE_SAMPLE_RIDES &&
          ` Bumpiness comes from your latest ${along.sampleRides} rides, so it shows the road as it is now; events count every ride.`}
      </p>
      <div className="mt-3">
        <RouteExplorer along={along} />
      </div>
    </>
  );
}

function EventsTable({ events }: { events: EventSummary[] }) {
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-surface">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border bg-surface-2/50 text-left text-xs uppercase tracking-wide text-text-muted">
            <th scope="col" className="px-4 py-3 font-medium">Event</th>
            <th scope="col" className="px-4 py-3 text-right font-medium">Total</th>
            <th scope="col" className="px-4 py-3 text-right font-medium">Per ride</th>
            <th scope="col" className="px-4 py-3 font-medium">How often</th>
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
