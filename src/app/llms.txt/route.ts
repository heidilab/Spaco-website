// `llms.txt` — emerging informal standard for AI crawlers / LLMs to find a
// canonical, distilled summary of a site without having to scrape every page.
// Spec: https://llmstxt.org/

import { venues as staticVenues } from '@/lib/venues';
import { groupBranches } from '@/lib/branchGrouping';
import { orderRooms } from '@/lib/roomOrder';
import { liveLandingDefs, landingPath } from '@/lib/seoLanding';
import { liveUseCases, useCasePath } from '@/lib/seoUseCase';
import { listPublishedArticleSummaries } from '@/lib/articlesServer';
import type { Venue } from '@/types';

const SITE_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://spacohk.com';
const PHONE = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER
  ? `+${process.env.NEXT_PUBLIC_WHATSAPP_NUMBER}`
  : '+852 9123 4567';

// Read per request so a branch added in 分店管理 appears without a rebuild.
export const dynamic = 'force-dynamic';

export async function GET() {
  const lines: string[] = [];

  // Branches from 分店管理 (built-in list if the registry cannot be read).
  let venueList: Venue[] = staticVenues.map((v) => ({ ...v, active: true }));
  try {
    const { loadActiveVenuesServer } = await import('@/lib/venueRegistryServer');
    const live = await loadActiveVenuesServer();
    if (live.length) venueList = live;
  } catch { /* fallback above */ }
  const branches = groupBranches(venueList);

  lines.push('# SPACO');
  lines.push('');
  lines.push(`> SPACO is a Hong Kong premium self-service multifunctional event space with ${branches.length} branches across Causeway Bay, Wan Chai, Sheung Wan, and Tsim Sha Tsui. We host family parties, corporate events, casual gatherings, and poker nights with full BBQ, hotpot, pool, mahjong, and shisha facilities.`);
  lines.push('');

  lines.push('## Brand');
  lines.push(`- Website: ${SITE_URL}`);
  lines.push(`- Phone / WhatsApp: ${PHONE}`);
  lines.push('- Region: Hong Kong');
  lines.push('- Languages: Traditional Chinese (zh-HK), English');
  lines.push('- Hours: All branches open 24 hours, every day');
  lines.push('');

  lines.push('## Branches');
  for (const b of branches) {
    const first = b.rooms[0];
    lines.push(`### ${b.name.en || b.name.zh} / ${b.name.zh}`);
    lines.push(`- Address: ${first.address?.en || first.address?.zh || ''} (${first.address?.zh || ''})`);
    lines.push(`- Hours: 24/7`);
    lines.push(`- Page: ${SITE_URL}/en/branches/${b.slug}`);
    for (const v of orderRooms(b.rooms)) {
      lines.push(
        `  - ${v.name.en}: ${v.size}, capacity ${v.capacity.min}–${v.capacity.max}, HK$${v.pricing.weekday.perHead}/head weekday · HK$${v.pricing.weekend.perHead}/head weekend`,
      );
    }
    lines.push('');
  }

  lines.push('## Party room guides (by district, facility, group size)');
  lines.push(`- All: ${SITE_URL}/en/party-room`);
  for (const def of liveLandingDefs(venueList)) {
    lines.push(`- ${def.name.en} party room: ${SITE_URL}/en${landingPath(def.slug)}`);
  }
  // Use-case guides (articles tagged landing:<use-case>; the short address
  // redirects to the article).
  for (const { useCase } of liveUseCases(await listPublishedArticleSummaries())) {
    lines.push(`- ${useCase.name.en} venue guide: ${SITE_URL}/en${useCasePath(useCase.slug)}`);
  }
  lines.push('');

  lines.push('## Services');
  lines.push('- Venue rental for private parties (family, corporate, friends)');
  lines.push('- BBQ packages with grill rental');
  lines.push('- Hotpot facilities');
  lines.push('- Pool tables, mahjong, shisha');
  lines.push('- Private kitchen (Sheung Wan Room B and full floor)');
  lines.push('- Decoration packages (birthday / themed parties)');
  lines.push('- Self-service booking with online payment');
  lines.push('');

  lines.push('## Key pages');
  lines.push(`- Home: ${SITE_URL}/en`);
  lines.push(`- Corporate events: ${SITE_URL}/en/corporate`);
  lines.push(`- Family parties: ${SITE_URL}/en/family`);
  lines.push(`- Booking guidelines: ${SITE_URL}/en/guidelines`);
  lines.push(`- FAQ: ${SITE_URL}/en/faq`);
  lines.push(`- Sitemap: ${SITE_URL}/sitemap.xml`);
  lines.push('');

  lines.push('## Pricing');
  lines.push('Per-person pricing varies by branch and weekday/weekend. Minimum guest count and minimum hours apply per venue. See branch pages for full details. All prices in HKD.');
  lines.push('');

  lines.push('## Booking');
  lines.push(`- Online booking available on each branch page`);
  lines.push(`- Deposit required to confirm`);
  lines.push(`- Cancellation policy: see ${SITE_URL}/en/guidelines`);

  return new Response(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
    },
  });
}
