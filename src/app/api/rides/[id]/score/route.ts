import { NextRequest, NextResponse } from 'next/server';
import { loadRideScores } from '@/lib/ride-scores';
import { getRequestUserId } from '@/lib/request-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Per-ride score lookup. See bumpyride/docs/PER_RIDE_SCORE_WEB_HANDOFF.md.
//
// Shape mirrors /api/me/score's `breakdown` exactly so iOS can reuse
// its existing ScoreBreakdown type. `totalPoints` is cell points only
// (the breakdown sums to it); `reportPoints` / `reportCount` are the
// ride's scored close calls + logged events, 25 pts each (additive,
// migration 0025).
//
// `eligible: false` covers both pocket-mode rides and rides synced
// while the user had sharing off — in either case score_events has
// no rows for this ride. The endpoint always returns 200 in that
// case (so iOS can distinguish "didn't qualify" from "doesn't
// exist") and surfaces a zero breakdown.
//
// 404 only for rides that don't exist OR don't belong to the
// caller — keeps the endpoint non-enumerable.

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await getRequestUserId(req);
  if (!userId) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  const { id: rideUuid } = await params;

  // Ownership and existence in one lookup: a ride that doesn't exist
  // and one that belongs to someone else both 404, so the endpoint
  // can't be used to enumerate. A malformed id is just "not found".
  if (!UUID_RE.test(rideUuid)) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }
  const score = (await loadRideScores(userId, [rideUuid])).get(rideUuid.toLowerCase());
  if (!score) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }

  // rideId echoes the id as requested (unchanged since this endpoint
  // shipped); POST /api/rides/scores returns the same shape, lowercase.
  return NextResponse.json(
    { ...score, rideId: rideUuid },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
