import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getRequestUserId } from '@/lib/request-auth';
import { loadRideScores } from '@/lib/ride-scores';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Batch per-ride scores, so a route page with 100 rides is one request
// rather than 100. Each entry has exactly the shape of
// GET /api/rides/{id}/score.
//
//   POST { "rideIds": ["UUID", ...] }      (1-500, any case)
//   200  { "scores": [ ...per ride, request order... ],
//          "missing": ["uuid", ...] }       not found or not yours
//
// rideId in the response is lowercase. Ids that don't exist and ids that
// belong to someone else both land in `missing`, so the endpoint can't
// be used to probe for other riders' rides.

const MAX_BATCH = 500;

const bodySchema = z.object({
  rideIds: z.array(z.string().uuid()).min(1).max(MAX_BATCH),
});

export async function POST(req: NextRequest) {
  const userId = await getRequestUserId(req);
  if (!userId) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid input', issues: parsed.error.issues.slice(0, 20) },
      { status: 400 },
    );
  }
  const ids = [...new Set(parsed.data.rideIds.map((s) => s.toLowerCase()))];
  const found = await loadRideScores(userId, ids);
  return NextResponse.json(
    {
      scores: ids.filter((id) => found.has(id)).map((id) => found.get(id)),
      missing: ids.filter((id) => !found.has(id)),
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
