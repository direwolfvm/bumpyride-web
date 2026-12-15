import Link from 'next/link';
import { redirect } from 'next/navigation';
import { auth } from '@/auth';
import { formatDateTime, formatDistance, formatDuration } from '@/lib/formatters';
import { pairOrder } from '@/lib/route-stats';
import { countRidesOffRoute, listRoutes, type RouteSummary } from '@/lib/route-views';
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

  // A pair (the same trip in both directions) is one row, older route
  // first, with both routes' rides counted together. A link only one
  // route holds is not a pair.
  const byId = new Map(routes.map((r) => [r.id, r]));
  const used = new Set<string>();
  const rows: Array<{ key: string; href: string; members: RouteSummary[] }> = [];
  for (const r of routes) {
    if (used.has(r.id)) continue;
    const partner = r.pairedRouteId ? byId.get(r.pairedRouteId) : undefined;
    if (partner && partner.id !== r.id && partner.pairedRouteId === r.id && !used.has(partner.id)) {
      const members = pairOrder(r, partner);
      used.add(r.id).add(partner.id);
      rows.push({ key: members[0].id, href: `/routes/${members[0].id}?view=both`, members });
    } else {
      used.add(r.id);
      rows.push({ key: r.id, href: `/routes/${r.id}`, members: [r] });
    }
  }
  const listed = (m: RouteSummary[]) => m.reduce((s, x) => s + x.listed, 0);
  rows.sort((a, b) => listed(b.members) - listed(a.members));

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
          {rows.map(({ key, href, members }) => {
            const n = listed(members);
            const last = members
              .map((m) => m.lastRiddenAt)
              .filter((d): d is Date => d !== null)
              .sort((a, b) => b.getTime() - a.getTime())[0];
            const only = members.length === 1 ? members[0] : null;
            return (
              <li key={key} className="border-t border-border first:border-t-0">
                <Link
                  href={href}
                  className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 hover:bg-surface-2/60"
                >
                  <span className="font-medium text-accent">
                    {members.map((m, i) => (
                      <span key={m.id}>
                        {i > 0 && (
                          <span className="mx-1.5 text-text-muted" aria-label="and back:">
                            ⇄
                          </span>
                        )}
                        {m.name}
                      </span>
                    ))}
                  </span>
                  <span className="text-sm tabular-nums text-text-muted">
                    {n} ride{n === 1 ? '' : 's'}
                    {only ? (
                      <>
                        {only.avgDistanceM !== null && ` · ${formatDistance(only.avgDistanceM)}`}
                        {only.avgDurationSec !== null && ` · ${formatDuration(only.avgDurationSec)} typical`}
                      </>
                    ) : (
                      ' · both directions'
                    )}
                    {last && ` · last ${formatDateTime(last)}`}
                  </span>
                </Link>
              </li>
            );
          })}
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
