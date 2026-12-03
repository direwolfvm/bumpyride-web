import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { userScores, users } from '@/db/schema';
import { LEVELS, levelFor } from '@/lib/levels';
import { getRequestUserId } from '@/lib/request-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Cell-discovery score for the authenticated user. Session OR bearer
// auth so the iOS app can pull the same numbers it shows on its own
// gamification surface using the existing sync token.
//
// Response shape is deliberately small so iOS can poll it cheaply:
//
//   {
//     "totalPoints":     2147, // cell points only
//     "achievementPoints": 600,
//     "reportPoints":    150,  // scored close calls + logged events
//     "reportCount":     6,    // ... 25 pts each
//     "combinedPoints":  2897, // all three; the level runs on this
//     "breakdown": {           // counts of (ride, cell) rows by tier
//       "firstEver":     12,   // 10 pts each
//       "firstForYou":   84,   // 5 pts each
//       "staleRefresh":  31,   // 3 pts each (refreshed stale data)
//       "homeTurf3":     40,   // 3 pts each (home turf, 50+ days)
//       "homeTurf2":     55,   // 2 pts each (home turf, 25+ days)
//       "repeat":        465   // 1 pt each
//     },
//
// Every breakdown key is "count x fixed points", which is how iOS
// renders it, so the 3-pt home turf rows get their own key rather than
// joining staleRefresh. homeTurf2/3, reportPoints and reportCount are
// additive (migration 0025); older clients ignore them.
//     "level": {
//       "index":         11,   // 1..20
//       "name":          "Drain Detective",
//       "threshold":     2000,
//       "nextThreshold": 2750,
//       "progress":      0.196 // 0..1 toward the next level
//     },
//     "levels":          [ { index, name, threshold }, ... ],
//     "eligible":        true  // share_to_public_map is on
//   }

export async function GET(req: NextRequest) {
  const userId = await getRequestUserId(req);
  if (!userId) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  // Eligibility check — when sharing is off, the score is zero by
  // construction (scoring.ts wipes the rows on opt-out). We still
  // return the level/threshold metadata so the iOS app can render
  // the empty-state UI with the correct ladder.
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { shareToPublicMap: true },
  });
  if (!user) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  const score = await db.query.userScores.findFirst({
    where: eq(userScores.userId, userId),
  });

  const totalPoints = Number(score?.totalPoints ?? 0);
  const achievementPoints = Number(score?.achievementPoints ?? 0);
  const reportPoints = Number(score?.reportPoints ?? 0);
  // The level ladder runs on the COMBINED total: cell points +
  // achievement points + report points. totalPoints stays cells-only
  // for backward compatibility with existing iOS parsing;
  // combinedPoints is what iOS shows as the big number. See
  // bumpy-ride/docs/ACHIEVEMENTS_IOS_HANDOFF.md.
  const combinedPoints = totalPoints + achievementPoints + reportPoints;
  const breakdown = {
    firstEver: score?.firstEverCount ?? 0,
    firstForYou: score?.firstUserCount ?? 0,
    staleRefresh: score?.staleRefreshCount ?? 0,
    homeTurf3: score?.homeTurf3Count ?? 0,
    homeTurf2: score?.homeTurf2Count ?? 0,
    repeat: score?.repeatCount ?? 0,
  };
  const { level, nextThreshold, progress } = levelFor(combinedPoints);

  return NextResponse.json({
    totalPoints,
    achievementPoints,
    reportPoints,
    reportCount: score?.reportCount ?? 0,
    combinedPoints,
    breakdown,
    level: {
      index: level.index,
      name: level.name,
      threshold: level.threshold,
      nextThreshold,
      progress,
    },
    levels: LEVELS.map((l) => ({
      index: l.index,
      name: l.name,
      threshold: l.threshold,
    })),
    eligible: user.shareToPublicMap,
  });
}
