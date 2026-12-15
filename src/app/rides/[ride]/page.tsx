import { notFound, redirect } from 'next/navigation';
import { and, asc, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import Link from 'next/link';
import { auth } from '@/auth';
import { db } from '@/db';
import {
  brakeEvents,
  closeCallEvents,
  otherEvents,
  reportScoreEvents,
  ridePoints,
  rides,
  scoreEvents,
} from '@/db/schema';
import {
  formatDateTime,
  formatDistance,
  formatDuration,
  formatSpeed,
} from '@/lib/formatters';
import { BrakeEventsSection } from './BrakeEventsSection';
import { CloseCallsSection } from './CloseCallsSection';
import { OtherEventsSection } from './OtherEventsSection';
import { RouteMap } from './RouteMap';
import { BumpinessChart } from './BumpinessChart';
import { RenameForm } from './RenameForm';
import { routeOfRide } from '@/lib/route-views';
import { RideEditor } from './RideEditor';

const G_MPS2 = 9.80665;

export const dynamic = 'force-dynamic';

export default async function RideDetailPage({
  params,
}: {
  params: Promise<{ ride: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  const { ride: rideUuid } = await params;

  const ride = await db.query.rides.findFirst({
    where: and(eq(rides.rideUuid, rideUuid), eq(rides.userId, session.user.id)),
  });
  if (!ride) notFound();

  // Neighbour rides for the prev / next nav strip. "Previous" matches
  // the rides-list ordering (desc by startedAt): the previous item in
  // the list is the *newer* ride. "Next" is the older ride. Same
  // mental model as paginating a list — Next goes to the next page,
  // which is further into the past.
  const [
    points,
    brakeRows,
    closeCallRows,
    otherEventRows,
    scoreAgg,
    reportAgg,
    prevRide,
    nextRide,
    route,
  ] = await Promise.all([
    db
      .select({
        latitude: ridePoints.latitude,
        longitude: ridePoints.longitude,
        bumpiness: ridePoints.bumpiness,
        speed: ridePoints.speed,
        timestamp: ridePoints.timestamp,
      })
      .from(ridePoints)
      .where(eq(ridePoints.rideUuid, rideUuid))
      .orderBy(asc(ridePoints.idx)),
    db
      .select({
        eventUuid: brakeEvents.eventUuid,
        timestamp: brakeEvents.timestamp,
        latitude: brakeEvents.latitude,
        longitude: brakeEvents.longitude,
        peakDecelerationMps2: brakeEvents.peakDecelerationMps2,
        durationSeconds: brakeEvents.durationSeconds,
      })
      .from(brakeEvents)
      .where(eq(brakeEvents.rideUuid, rideUuid))
      .orderBy(asc(brakeEvents.timestamp)),
    db
      .select({
        eventUuid: closeCallEvents.eventUuid,
        timestamp: closeCallEvents.timestamp,
        latitude: closeCallEvents.latitude,
        longitude: closeCallEvents.longitude,
      })
      .from(closeCallEvents)
      .where(eq(closeCallEvents.rideUuid, rideUuid))
      .orderBy(asc(closeCallEvents.timestamp)),
    db
      .select({
        eventUuid: otherEvents.eventUuid,
        timestamp: otherEvents.timestamp,
        latitude: otherEvents.latitude,
        longitude: otherEvents.longitude,
        kind: otherEvents.kind,
        isCustom: otherEvents.isCustom,
        isPublicEligible: otherEvents.isPublicEligible,
      })
      .from(otherEvents)
      .where(eq(otherEvents.rideUuid, rideUuid))
      .orderBy(asc(otherEvents.timestamp)),
    db
      .select({
        total: sql<number>`COALESCE(SUM(${scoreEvents.points}), 0)::int`,
        firstEver: sql<number>`COUNT(*) FILTER (WHERE ${scoreEvents.tier} = 'first_ever')::int`,
        firstForYou: sql<number>`COUNT(*) FILTER (WHERE ${scoreEvents.tier} = 'first_for_you')::int`,
        staleRefresh: sql<number>`COUNT(*) FILTER (WHERE ${scoreEvents.tier} = 'refreshed')::int`,
        homeTurf3: sql<number>`COUNT(*) FILTER (WHERE ${scoreEvents.tier} = 'home_turf_3')::int`,
        homeTurf2: sql<number>`COUNT(*) FILTER (WHERE ${scoreEvents.tier} = 'home_turf_2')::int`,
        repeat: sql<number>`COUNT(*) FILTER (WHERE ${scoreEvents.tier} = 'repeat')::int`,
      })
      .from(scoreEvents)
      // Withdrawn rows (sharing turned off) count for nothing.
      .where(
        and(
          eq(scoreEvents.rideUuid, rideUuid),
          isNull(scoreEvents.withdrawnAt),
        ),
      ),
    db
      .select({
        points: sql<number>`COALESCE(SUM(${reportScoreEvents.points}), 0)::int`,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(reportScoreEvents)
      .where(
        and(
          eq(reportScoreEvents.rideUuid, rideUuid),
          isNull(reportScoreEvents.withdrawnAt),
        ),
      ),
    // Newer ride (previous in the rides list = closer to "now").
    db
      .select({
        rideUuid: rides.rideUuid,
        title: rides.title,
        startedAt: rides.startedAt,
      })
      .from(rides)
      .where(
        and(
          eq(rides.userId, session.user.id),
          gt(rides.startedAt, ride.startedAt),
        ),
      )
      .orderBy(asc(rides.startedAt))
      .limit(1),
    // Older ride (next in the rides list = further into the past).
    db
      .select({
        rideUuid: rides.rideUuid,
        title: rides.title,
        startedAt: rides.startedAt,
      })
      .from(rides)
      .where(
        and(
          eq(rides.userId, session.user.id),
          lt(rides.startedAt, ride.startedAt),
        ),
      )
      .orderBy(desc(rides.startedAt))
      .limit(1),
    routeOfRide(session.user.id, rideUuid),
  ]);
  const prev = prevRide[0];
  const next = nextRide[0];
  const reportPointsEarned = Number(reportAgg[0]?.points ?? 0);
  const ridePointsEarned = Number(scoreAgg[0]?.total ?? 0) + reportPointsEarned;
  const rideScoreBreakdown = {
    firstEver: Number(scoreAgg[0]?.firstEver ?? 0),
    firstForYou: Number(scoreAgg[0]?.firstForYou ?? 0),
    staleRefresh: Number(scoreAgg[0]?.staleRefresh ?? 0),
    homeTurf3: Number(scoreAgg[0]?.homeTurf3 ?? 0),
    homeTurf2: Number(scoreAgg[0]?.homeTurf2 ?? 0),
    repeat: Number(scoreAgg[0]?.repeat ?? 0),
    reports: Number(reportAgg[0]?.count ?? 0),
  };

  const startMs = ride.startedAt.getTime();
  const samples = points.map((p) => ({
    lat: p.latitude,
    lon: p.longitude,
    bumpiness: p.bumpiness,
    tSec: (p.timestamp.getTime() - startMs) / 1000,
  }));
  const brakes = brakeRows.map((b) => ({
    id: b.eventUuid,
    tSec: (b.timestamp.getTime() - startMs) / 1000,
    lat: b.latitude,
    lon: b.longitude,
    peakMps2: b.peakDecelerationMps2,
    peakG: b.peakDecelerationMps2 / G_MPS2,
    durationSeconds: b.durationSeconds,
  }));
  const closeCalls = closeCallRows.map((c) => ({
    id: c.eventUuid,
    tSec: (c.timestamp.getTime() - startMs) / 1000,
    lat: c.latitude,
    lon: c.longitude,
  }));
  const loggedEvents = otherEventRows.map((o) => ({
    id: o.eventUuid,
    tSec: (o.timestamp.getTime() - startMs) / 1000,
    lat: o.latitude,
    lon: o.longitude,
    kind: o.kind,
    isCustom: o.isCustom,
    isPublicEligible: o.isPublicEligible,
  }));

  // Derived stats for the header grid. Avg speed is wall-clock
  // (distance / duration) — same as Strava et al. and includes time
  // stopped at lights. Max speed is the largest single-point speed
  // sample, which matches the iOS "Max speed" stat on the saved-ride
  // view exactly. Durations < 1s clamp to avoid divide-by-zero on
  // pathologically short rides.
  const durationSec = Math.max(
    1,
    (ride.endedAt.getTime() - ride.startedAt.getTime()) / 1000,
  );
  const avgSpeedMps = ride.distanceM / durationSec;
  const maxSpeedMps = points.reduce(
    (best, p) => (p.speed > best ? p.speed : best),
    0,
  );

  // Three-state display for incident counts:
  //   brakeEventsProcessed=false → "—" (detector hasn't run yet)
  //   closeCallsSupported=false  → "—" (ride predates the feature)
  // The dedicated sections below still spell out the full explanation;
  // the stat cell just shows a count or em-dash.
  const brakeStat = ride.brakeEventsProcessed
    ? brakes.length.toLocaleString()
    : '—';
  const closeCallStat = ride.closeCallsSupported
    ? closeCalls.length.toLocaleString()
    : '—';
  const loggedEventStat = ride.otherEventsSupported
    ? loggedEvents.length.toLocaleString()
    : '—';

  return (
    <div className="mx-auto max-w-5xl">
      <RideNav prev={prev} next={next} />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <RenameForm rideUuid={ride.rideUuid} initialTitle={ride.title} />
        <a
          href={`/api/me/rides/${ride.rideUuid}/export`}
          className="rounded border border-border-strong px-3 py-1.5 text-sm text-text-muted hover:border-accent hover:text-text"
          download
        >
          Export ride (JSON)
        </a>
      </div>
      {route && (
        <p className="mt-2 text-sm text-text-muted">
          On route{' '}
          <Link href={`/routes/${route.id}`} className="text-accent hover:underline">
            {route.name}
          </Link>
        </p>
      )}

      <dl className="mt-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-3 lg:grid-cols-4">
        <Stat label="Started" value={formatDateTime(ride.startedAt)} />
        <Stat label="Duration" value={formatDuration(durationSec)} />
        <Stat label="Distance" value={formatDistance(ride.distanceM)} />
        <Stat
          label="Pocket mode"
          value={
            ride.pocketMode === true
              ? 'on'
              : ride.pocketMode === false
                ? 'off'
                : 'unknown'
          }
        />
        <Stat label="Avg speed" value={formatSpeed(avgSpeedMps)} />
        <Stat label="Max speed" value={formatSpeed(maxSpeedMps)} />
        <Stat label="Avg bumpiness" value={`${ride.avgBumpiness.toFixed(2)} g`} />
        <Stat label="Max bumpiness" value={`${ride.maxBumpiness.toFixed(2)} g`} />
        <Stat
          label="Hard brakes"
          value={brakeStat}
          hint={!ride.brakeEventsProcessed ? 'detection pending' : undefined}
        />
        <Stat
          label="Close calls"
          value={closeCallStat}
          hint={!ride.closeCallsSupported ? 'predates feature' : undefined}
        />
        <Stat
          label="Logged events"
          value={loggedEventStat}
          hint={!ride.otherEventsSupported ? 'predates feature' : undefined}
        />
        <Stat
          label="Points earned"
          value={ridePointsEarned > 0 ? `+${ridePointsEarned.toLocaleString()}` : '—'}
          hint={
            ridePointsEarned === 0
              ? 'sharing off'
              : reportPointsEarned > 0
                ? 'cells + reports'
                : 'cells'
          }
          details={
            ridePointsEarned > 0 ? (
              <ScoreBreakdown breakdown={rideScoreBreakdown} />
            ) : undefined
          }
        />
        <Stat label="Samples" value={ride.pointCount.toLocaleString()} />
      </dl>
      <p className="mt-2 text-xs text-text-muted">
        See your total + level on{' '}
        <Link href="/score" className="text-accent hover:underline">
          /score
        </Link>
        .
      </p>

      <Section title="Route">
        {samples.length > 0 ? (
          <RouteMap
            samples={samples}
            brakeMarkers={brakes.map((b) => ({
              lat: b.lat,
              lon: b.lon,
              peakMps2: b.peakMps2,
            }))}
            closeCallMarkers={closeCalls.map((c) => ({
              lat: c.lat,
              lon: c.lon,
            }))}
            otherEventMarkers={loggedEvents.map((o) => ({
              lat: o.lat,
              lon: o.lon,
            }))}
          />
        ) : (
          <EmptyBox>No points were recorded.</EmptyBox>
        )}
      </Section>

      <Section title="Bumpiness over time">
        {samples.length > 0 ? (
          <BumpinessChart samples={samples} />
        ) : (
          <EmptyBox>No samples to chart.</EmptyBox>
        )}
      </Section>

      <Section title="Hard brakes">
        <BrakeEventsSection
          processed={ride.brakeEventsProcessed}
          events={brakes}
        />
      </Section>

      <Section title="Close calls">
        <CloseCallsSection
          supported={ride.closeCallsSupported}
          events={closeCalls}
        />
      </Section>

      <Section title="Logged events">
        <OtherEventsSection
          supported={ride.otherEventsSupported}
          events={loggedEvents}
        />
      </Section>

      {samples.length >= 2 && (
        <Section title="Edit">
          <RideEditor
            rideUuid={ride.rideUuid}
            times={samples.map((s) => s.tSec)}
          />
        </Section>
      )}
    </div>
  );
}

// Prev / next ride navigation. Either side may be null when the
// current ride is the newest or oldest. The empty side renders a
// disabled stub so the strip stays a stable two-column layout.
type RideNeighbour = {
  rideUuid: string;
  title: string;
  startedAt: Date;
};
function RideNav({
  prev,
  next,
}: {
  prev: RideNeighbour | undefined;
  next: RideNeighbour | undefined;
}) {
  if (!prev && !next) return null;
  return (
    <nav
      aria-label="Adjacent rides"
      className="mb-4 grid grid-cols-2 gap-2 text-sm"
    >
      <RideNavLink
        ride={prev}
        direction="prev"
        emptyLabel="No newer ride"
      />
      <RideNavLink
        ride={next}
        direction="next"
        emptyLabel="No older ride"
      />
    </nav>
  );
}

function RideNavLink({
  ride,
  direction,
  emptyLabel,
}: {
  ride: RideNeighbour | undefined;
  direction: 'prev' | 'next';
  emptyLabel: string;
}) {
  const isPrev = direction === 'prev';
  const align = isPrev ? 'text-left' : 'text-right';
  if (!ride) {
    return (
      <div
        className={`${align} rounded border border-dashed border-border bg-surface px-3 py-2 text-text-dim`}
      >
        <div className="text-xs uppercase tracking-wide">
          {isPrev ? '← Previous' : 'Next →'}
        </div>
        <div className="mt-0.5 italic">{emptyLabel}</div>
      </div>
    );
  }
  return (
    <Link
      href={`/rides/${ride.rideUuid}`}
      className={`${align} rounded border border-border-strong bg-surface px-3 py-2 transition hover:border-accent`}
    >
      <div className="text-xs uppercase tracking-wide text-text-muted">
        {isPrev ? '← Previous (newer)' : 'Next (older) →'}
      </div>
      <div className="mt-0.5 truncate font-medium text-text" title={ride.title}>
        {ride.title}
      </div>
      <div className="text-xs text-text-muted">
        {formatDateTime(ride.startedAt)}
      </div>
    </Link>
  );
}

function Stat({
  label,
  value,
  hint,
  details,
}: {
  label: string;
  value: string;
  hint?: string;
  details?: React.ReactNode;
}) {
  return (
    <div className="bg-surface px-4 py-3">
      <dt className="text-xs uppercase tracking-wide text-text-muted">{label}</dt>
      <dd className="mt-0.5 text-lg font-medium tabular-nums">{value}</dd>
      {hint && <div className="mt-0.5 text-xs text-text-dim">{hint}</div>}
      {details}
    </div>
  );
}

// Per-ride score breakdown surfaced via a native <details> disclosure
// under the "Points earned" Stat. No client JS — the browser owns
// the toggle. Closed by default to keep the stat grid compact;
// clicking the ⓘ summary expands to show how the ride's points split
// across the tiers. Rows with nothing in them are left out, except the
// four original tiers, so a ride's breakdown keeps a familiar shape.
function ScoreBreakdown({
  breakdown,
}: {
  breakdown: {
    firstEver: number;
    firstForYou: number;
    staleRefresh: number;
    homeTurf3: number;
    homeTurf2: number;
    repeat: number;
    reports: number;
  };
}) {
  const items = [
    {
      label: 'New cells',
      hint: 'first rider ever to reach these',
      count: breakdown.firstEver,
      per: 10,
      always: true,
    },
    {
      label: 'New to me',
      hint: 'someone else had them, you joined',
      count: breakdown.firstForYou,
      per: 5,
      always: true,
    },
    {
      label: 'Refreshed',
      hint: 'cell data was 10+ days stale',
      count: breakdown.staleRefresh,
      per: 3,
      always: true,
    },
    {
      label: 'Home turf',
      hint: 'cells you have ridden on 50+ days',
      count: breakdown.homeTurf3,
      per: 3,
      always: false,
    },
    {
      label: 'Home turf',
      hint: 'cells you have ridden on 25+ days',
      count: breakdown.homeTurf2,
      per: 2,
      always: false,
    },
    {
      label: 'Recent revisits',
      hint: 'cells you mapped recently',
      count: breakdown.repeat,
      per: 1,
      always: true,
    },
    {
      label: 'Reports',
      hint: 'close calls and logged events',
      count: breakdown.reports,
      per: 25,
      always: false,
    },
  ].filter((it) => it.always || it.count > 0);
  return (
    <details className="group mt-2 text-xs">
      <summary
        className="inline-flex cursor-pointer items-center gap-1 text-text-muted hover:text-text"
        aria-label="Show score breakdown"
      >
        <span
          aria-hidden
          className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border border-text-muted text-[10px] leading-none"
        >
          i
        </span>
        <span className="group-open:hidden">breakdown</span>
        <span className="hidden group-open:inline">hide</span>
      </summary>
      <ul className="mt-2 space-y-1.5">
        {items.map((it) => (
          <li
            key={`${it.label}-${it.per}`}
            className="flex items-baseline justify-between gap-3 tabular-nums"
          >
            <div className="flex flex-col">
              <span className="text-text">{it.label}</span>
              <span className="text-[10px] text-text-dim">{it.hint}</span>
            </div>
            <div className="text-right">
              <div>
                <span className="font-medium text-text">
                  {it.count.toLocaleString()}
                </span>{' '}
                <span className="text-text-muted">×{it.per}</span>
              </div>
              <div className="text-text-muted">
                = {(it.count * it.per).toLocaleString()} pts
              </div>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="mb-3 text-sm font-medium uppercase tracking-wide text-text-muted">
        {title}
      </h2>
      {children}
    </section>
  );
}

function EmptyBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border bg-surface p-6 text-center text-text-muted">
      {children}
    </div>
  );
}
