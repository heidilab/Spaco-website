import { NextRequest, NextResponse } from 'next/server';
import { loadAllVenuesServer } from '@/lib/venueRegistryServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Without a venue in the path there is nothing to answer — list the ids so
 *  the CS Hub URL can be completed (`/api/cs-hub/availability/<id>`). */
export async function GET(req: NextRequest) {
  const secret = process.env.CS_HUB_SECRET;
  const auth = req.headers.get('authorization') || '';
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const venues = await loadAllVenuesServer();
  return NextResponse.json({
    error: 'venue required: use /api/cs-hub/availability/<venueId>?from=&to=',
    venues: venues.filter((v) => v.active !== false).map((v) => ({ id: v.id, name: v.name })),
  }, { status: 400 });
}
