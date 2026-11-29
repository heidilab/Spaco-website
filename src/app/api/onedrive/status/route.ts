import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { getConnectionStatus, getReceiptsConfig, isConfigured } from '@/lib/msgraph';
import { branchOptions, listRecentReceiptFiles } from '@/lib/receiptIngest';
import { getMirrorState, mirrorEnv } from '@/lib/bookingMirrorSync';
import type { BookingMirrorState } from '@/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/onedrive/status → everything the 後台 page needs in one call.
export async function GET(req: Request) {
  const gate = await requireAdmin(req, 'staff');
  if (!gate.ok) return gate.res;
  const configured = isConfigured();
  const [connection, cfg, branches, recent, mirror] = await Promise.all([
    configured ? getConnectionStatus().catch(() => ({ connected: false })) : Promise.resolve({ connected: false }),
    getReceiptsConfig(),
    branchOptions(),
    listRecentReceiptFiles(30).catch(() => []),
    getMirrorState().catch((): BookingMirrorState => ({})),
  ]);
  const safeCfg = { ...cfg } as Partial<typeof cfg>;
  delete safeCfg.deltaLinks;
  const toIso = (v: unknown) => (v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null);
  // Mirror state: Timestamps → ISO so the page can show them.
  const mirrorOut: Record<string, unknown> = {};
  for (const [bk, st] of Object.entries(mirror.branches || {})) {
    const months: Record<string, unknown> = {};
    for (const [m, ms] of Object.entries(st.months || {})) months[m] = { ...ms, at: toIso(ms.at) };
    mirrorOut[bk] = { lastRunAt: toIso(st.lastRunAt), lastError: st.lastError || '', months };
  }
  return NextResponse.json({
    configured, connection, branches, recent,
    config: { ...safeCfg, lastScanAt: toIso(cfg.lastScanAt), updatedAt: toIso(cfg.updatedAt), receiptsPausedAt: toIso(cfg.receiptsPausedAt) },
    mirror: mirrorOut, env: mirrorEnv(),
  });
}
