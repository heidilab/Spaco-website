// Server-side venue list for the programmatic landing pages, the hub, the
// sitemap and llms.txt: 分店管理 first (Admin SDK, cached a minute), the
// built-in venue list only if the registry cannot be read.
import type { Venue } from '@/types';
import { venues as staticVenues } from './venues';

export async function loadLandingVenues(): Promise<Venue[]> {
  try {
    const { loadActiveVenuesServer } = await import('./venueRegistryServer');
    const live = await loadActiveVenuesServer();
    if (live.length) return live;
  } catch { /* fallback below */ }
  return staticVenues.map((v) => ({ ...v, active: true }));
}
