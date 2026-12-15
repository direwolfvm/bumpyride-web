import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/auth';
import { formatDateTime, formatDistance, formatDuration } from '@/lib/formatters';
import { loadRouteDetail } from '@/lib/route-views';
import { RouteRideChart } from './RouteRideChart';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Route' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The chart gets cramped past this many bars; the table lists every ride.
const CHART_MAX_RIDES = 60;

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

  const route = await loadRouteDetail(session.user.id, routeId);
  if (!route) notFound();

  const rides = route.rides;
  const n = rides.length;
  const totalM = rides.reduce((s, r) => s + r.distanceM, 0);
  const totalSec = rides.reduce((s, r) => s + r.durationSec, 0);
  const totalPoints = rides.reduce((s, r) => s + r.points, 0);
  const totalReports = rides.reduce((s, r) => s + r.reports, 0);
  const notSynced = route.listed - n;
  const chartRides = rides.slice(-CHART_MAX_RIDES);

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
          : `${n} ride${n === 1 ? '' : 's'}, ${formatDateTime(rides[0].startedAt)} to ${formatDateTime(rides[n - 1].startedAt)}`}
        {notSynced > 0 && (
          <>
            {' '}
            · {notSynced} more on your phone that haven&apos;t synced
          </>
        )}
      </p>

      {n > 0 && (
        <>
          <dl className="mt-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
            <Stat label="Points" value={totalPoints.toLocaleString()} hint={`${Math.round(totalPoints / n).toLocaleString()} per ride`} />
            <Stat label="Distance" value={formatDistance(totalM)} hint={`${formatDistance(totalM / n)} per ride`} />
            <Stat label="Time" value={formatDuration(totalSec)} hint={`${formatDuration(totalSec / n)} per ride`} />
            <Stat label="Reports" value={totalReports.toLocaleString()} hint="close calls + logged events" />
          </dl>

          <section className="mt-8">
            <h2 className="text-sm font-medium uppercase tracking-wide text-text-muted">
              Ride by ride
            </h2>
            {n > CHART_MAX_RIDES && (
              <p className="mt-1 text-xs text-text-dim">
                The latest {CHART_MAX_RIDES} of {n} rides. All of them are in the table below.
              </p>
            )}
            <div className="mt-3 rounded-lg border border-border bg-surface p-4">
              <RouteRideChart
                rides={chartRides.map((r) => ({
                  id: r.rideUuid,
                  label: formatDateTime(r.startedAt),
                  points: r.points,
                  bump: r.avgBumpiness,
                  minutes: r.durationSec / 60,
                  reports: r.reports,
                }))}
              />
            </div>
          </section>

          <section className="mt-8">
            <h2 className="text-sm font-medium uppercase tracking-wide text-text-muted">
              Rides
            </h2>
            <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-surface-2/50 text-left text-xs uppercase tracking-wide text-text-muted">
                    <th scope="col" className="px-4 py-3 font-medium">Started</th>
                    <th scope="col" className="px-4 py-3 text-right font-medium">Points</th>
                    <th scope="col" className="px-4 py-3 text-right font-medium">Avg bumpiness</th>
                    <th scope="col" className="px-4 py-3 text-right font-medium">Time</th>
                    <th scope="col" className="px-4 py-3 text-right font-medium">Distance</th>
                    <th scope="col" className="px-4 py-3 text-right font-medium">Reports</th>
                  </tr>
                </thead>
                <tbody>
                  {[...rides].reverse().map((r) => (
                    <tr key={r.rideUuid} className="border-t border-border first:border-t-0 hover:bg-surface-2/60">
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <Link href={`/rides/${r.rideUuid}`} className="text-accent hover:underline">
                          {formatDateTime(r.startedAt)}
                        </Link>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{r.points.toLocaleString()}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{r.avgBumpiness.toFixed(2)} g</td>
                      <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{formatDuration(r.durationSec)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{formatDistance(r.distanceM)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{r.reports}</td>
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

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="bg-surface px-4 py-3">
      <dt className="text-xs uppercase tracking-wide text-text-muted">{label}</dt>
      <dd className="mt-0.5 whitespace-nowrap text-lg font-medium tabular-nums">{value}</dd>
      {hint && <dd className="text-xs text-text-dim">{hint}</dd>}
    </div>
  );
}
