// Programmatic SEO landing page (Heidi 2026-12-10): /party-room/<slug>.
//
// One route renders every district / facility / headcount page
// (lib/seoLanding decides which pages exist and what each says). The
// content is the venue registry's, read per request, so a branch, price
// or facility edited in 分店管理 shows here at once; a page whose branches
// are all gone is a 404 and leaves the sitemap by itself. SEO 管理 can
// override the title / description and replace the opening paragraph.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { buildMetadata, getSeoEntry } from '@/lib/seo';
import { buildBreadcrumbLd, buildFaqPageLd } from '@/lib/jsonLd';
import JsonLd from '@/components/seo/JsonLd';
import PartyRoomLanding from '@/components/branch/PartyRoomLanding';
import {
  findLandingDef, landingCards, liveLandingDefs, defaultTitle, defaultDescription, defaultIntro,
  landingFaq, relatedLanding, landingH1, landingPath, type Locale,
} from '@/lib/seoLanding';
import { loadLandingVenues } from '@/lib/seoLandingServer';

export const dynamic = 'force-dynamic';

const SITE_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://spacohk.com';

type Params = { params: { locale: string; slug: string } };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const def = findLandingDef(params.slug);
  if (!def) return {};
  const cards = landingCards(await loadLandingVenues(), def);
  if (cards.length === 0) return { robots: { index: false, follow: false } };
  return buildMetadata({
    pageId: def.seoId,
    locale: params.locale as Locale,
    path: landingPath(def.slug),
    fallback: { title: defaultTitle(def, cards), description: defaultDescription(def, cards) },
  });
}

export default async function Page({ params }: Params) {
  const locale: Locale = params.locale === 'en' ? 'en' : 'zh';
  const def = findLandingDef(params.slug);
  if (!def) notFound();
  const venues = await loadLandingVenues();
  const cards = landingCards(venues, def);
  if (cards.length === 0) notFound();

  const entry = await getSeoEntry(def.seoId);
  const intro = entry?.intro?.[locale]?.trim() || defaultIntro(def, cards)[locale];
  const faq = landingFaq(def, cards);
  const related = relatedLanding(def, liveLandingDefs(venues));

  const url = `${SITE_URL}/${locale}${landingPath(def.slug)}`;
  const ld = [
    buildBreadcrumbLd([
      { name: locale === 'zh' ? '首頁' : 'Home', url: `${SITE_URL}/${locale}` },
      { name: 'Party Room', url: `${SITE_URL}/${locale}/party-room` },
      { name: landingH1(def, locale), url },
    ]),
    {
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      name: landingH1(def, locale),
      itemListElement: cards.map((c, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: c.name[locale] || c.name.zh,
        url: `${SITE_URL}/${locale}/branches/${c.slug}`,
      })),
    },
    buildFaqPageLd(faq, locale),
  ];

  return (
    <>
      <JsonLd data={ld} />
      <PartyRoomLanding def={def} cards={cards} intro={intro} faq={faq} related={related} locale={locale} />
    </>
  );
}
