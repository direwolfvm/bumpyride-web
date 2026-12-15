import { NextRequest, NextResponse } from 'next/server';
import { getRequestUserId } from '@/lib/request-auth';
import {
  MAX_ROUTES_BODY_BYTES,
  loadRoutes,
  parseVersionTag,
  replaceRoutes,
  routeSetProblems,
  routesSchema,
  versionTag,
} from '@/lib/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The rider's routes (iOS 2.4). See bumpy-ride/docs/ROUTES_IOS_HANDOFF.md.
//
//   GET  -> the routes.json array, ETag "<version>". If-None-Match with
//           the current tag -> 304.
//   PUT  -> replace the whole array. If-Match "<version>" makes it
//           conditional: 412 with the current tag when another device
//           wrote first. Without If-Match the write is unconditional.
//           Bodies carry `version` as a plain number; the ETag header
//           is the standard quoted form, and If-Match accepts either.
//
// Private to the account: session or bearer token, and only ever the
// caller's own routes.

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(req: NextRequest) {
  const userId = await getRequestUserId(req);
  if (!userId) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  const { routes, version } = await loadRoutes(userId);
  const tag = versionTag(version);
  const seen = parseVersionTag(req.headers.get('if-none-match'));
  if (seen === version || seen === 'any') {
    return new NextResponse(null, { status: 304, headers: { ETag: tag, ...NO_STORE } });
  }
  return NextResponse.json(routes, { headers: { ETag: tag, ...NO_STORE } });
}

export async function PUT(req: NextRequest) {
  const userId = await getRequestUserId(req);
  if (!userId) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  const ifMatch = parseVersionTag(req.headers.get('if-match'));
  if (Number.isNaN(ifMatch)) {
    return NextResponse.json(
      { error: 'If-Match must be a version tag from a previous response, like "3"' },
      { status: 400 },
    );
  }

  const raw = await req.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_ROUTES_BODY_BYTES) {
    return NextResponse.json(
      { error: `body over ${MAX_ROUTES_BODY_BYTES} bytes` },
      { status: 413 },
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  const parsed = routesSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid routes', issues: parsed.error.issues.slice(0, 20) },
      { status: 400 },
    );
  }
  const problems = routeSetProblems(parsed.data);
  if (problems.length > 0) {
    return NextResponse.json({ error: 'invalid routes', problems }, { status: 400 });
  }

  const result = await replaceRoutes(
    userId,
    parsed.data,
    ifMatch === null || ifMatch === 'any' ? null : ifMatch,
  );
  if (!result.ok) {
    return NextResponse.json(
      { error: 'routes changed since that version', version: result.version },
      { status: 412, headers: { ETag: versionTag(result.version), ...NO_STORE } },
    );
  }
  return NextResponse.json(
    { version: result.version, routeCount: parsed.data.length },
    { headers: { ETag: versionTag(result.version), ...NO_STORE } },
  );
}
