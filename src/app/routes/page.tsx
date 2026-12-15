import Link from 'next/link';
import { redirect } from 'next/navigation';
import { auth } from '@/auth';
import { formatDateTime, formatDistance, formatDuration } from '@/lib/formatters';
import { countRidesOffRoute, listRoutes } from '@/lib/route-views';
import { RidesTabs } from '../rides/RidesTabs';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Routes' };

export default async function RoutesPage() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login?next=%2Froutes');
  const userId = session.user.id;

  const [routes, offRoute] = await Promise.all([
    listRoutes(userId),
    countRidesOffRoute(userId),
  ]);

  return (
    <div className="mx-auto max-w-5xl">
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Your rides</h1>
      <RidesTabs active="routes" />

      {routes.length === 0 ? (
        <div className="mt-6 rounded-lg border border-dashed border-border bg-surface p-6 text-text-muted">
          <p>No routes yet.</p>
          <p className="mt-2 text-sm">
            A route is a path you ride more than once, like your commute.
            Make one in the BumpyRide app from any ride (version 2.4 or
            later); once it syncs, it shows up here with every ride on it
            side by side.
          </p>
        </div>
      ) : (
        <ul className="mt-6 overflow-hidden rounded-lg border border-border bg-surface">
          {routes.map((r) => (
            <li key={r.id} className="border-t border-border first:border-t-0">
              <Link
                href={`/routes/${r.id}`}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 hover:bg-surface-2/60"
              >
                <span className="font-medium text-accent">{r.name}</span>
                <span className="text-sm tabular-nums text-text-muted">
                  {r.listed} ride{r.listed === 1 ? '' : 's'}
                  {r.avgDistanceM !== null && ` · ${formatDistance(r.avgDistanceM)}`}
                  {r.avgDurationSec !== null && ` · ${formatDuration(r.avgDurationSec)} typical`}
                  {r.lastRiddenAt && ` · last ${formatDateTime(r.lastRiddenAt)}`}
                </span>
              </Link>
            </li>
          ))}
          <li className="border-t border-border">
            <Link
              href="/rides?route=none"
              className="flex items-baseline justify-between gap-4 px-4 py-3 hover:bg-surface-2/60"
            >
              <span className="text-text">Not on a route</span>
              <span className="text-sm tabular-nums text-text-muted">
                {offRoute} ride{offRoute === 1 ? '' : 's'}
              </span>
            </Link>
          </li>
        </ul>
      )}

      <p className="mt-6 text-xs text-text-dim">
        Routes are made and edited in the BumpyRide app and are private to
        your account. They never appear on the public map.
      </p>
    </div>
  );
}
