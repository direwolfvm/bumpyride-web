import { NextRequest, NextResponse } from 'next/server';
import { getRequestUserId } from '@/lib/request-auth';
import { computeRouteStats } from '@/lib/route-stats';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Statistics for one of the caller's routes: the same numbers the
// route page shows, so the app doesn't have to recompute them. Shape:
// RouteStats in src/lib/route-stats.ts, documented for iOS in
// bumpy-ride/docs/ROUTE_STATS_IOS_HANDOFF.md.
//
// Private: session or bearer token, and only the caller's own route.
// A route that doesn't exist and one that belongs to someone else both
// 404.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await getRequestUserId(req);
  if (!userId) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  const { id } = await params;
  const stats = UUID_RE.test(id) ? await computeRouteStats(userId, id) : null;
  if (!stats) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }
  return NextResponse.json(stats, { headers: { 'Cache-Control': 'private, no-store' } });
}
