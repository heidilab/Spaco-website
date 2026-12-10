// Party Room hub (Heidi 2026-12-10): /party-room — every programmatic
// landing page that has at least one branch, grouped by district,
// facility and headcount, so crawlers reach them all from one place and
// a visitor can pick the way they think (where / what / how many).

import type { Metadata } from 'next';
import { Fragment } from 'react';
import { Link } from '@/i18n/routing';
import { ArrowRight, MapPin, Flame, Users, PartyPopper } from 'lucide-react';
import { buildMetadata, pageDefById } from '@/lib/seo';
import { buildBreadcrumbLd } from '@/lib/jsonLd';
import JsonLd from '@/components/seo/JsonLd';
import {
  liveLandingDefs, landingCards, landingStats, landingPath, type LandingDef, type LandingKind, type Locale,
} from '@/lib/seoLanding';
import { loadLandingVenues } from '@/lib/seoLandingServer';
import { liveUseCases, useCasePath } from '@/lib/seoUseCase';
import { listPublishedArticleSummaries } from '@/lib/articlesServer';

export const dynamic = 'force-dynamic';

const SITE_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://spacohk.com';

export async function generateMetadata({ params }: { params: { locale: string } }): Promise<Metadata> {
  const def = pageDefById('party-room');
  return buildMetadata({
    pageId: 'party-room',
    locale: params.locale as Locale,
    path: '/party-room',
    fallback: { title: def?.defaultTitle, description: def?.defaultDescription },
  });
}

const GROUPS: Array<{ kind: LandingKind; title: { zh: string; en: string }; icon: React.ReactNode }> = [
  { kind: 'district', title: { zh: '按地區', en: 'By district' }, icon: <MapPin size={18} className="text-pink" /> },
  { kind: 'facility', title: { zh: '按設施', en: 'By facility' }, icon: <Flame size={18} className="text-pink" /> },
  { kind: 'capacity', title: { zh: '按人數', en: 'By group size' }, icon: <Users size={18} className="text-pink" /> },
  { kind: 'district-facility', title: { zh: '地區 × 設施', en: 'District × facility' }, icon: <MapPin size={18} className="text-lavender-deep" /> },
];

export default async function Page({ params }: { params: { locale: string } }) {
  const locale: Locale = params.locale === 'en' ? 'en' : 'zh';
  const zh = locale === 'zh';
  const [venues, articles] = await Promise.all([loadLandingVenues(), listPublishedArticleSummaries()]);
  const live = liveLandingDefs(venues);
  // 按用途 (Phase 2): use cases whose article exists, linked by their
  // stable /party-room/<use-case> address.
  const useCases = liveUseCases(articles);
  const entry = (def: LandingDef) => {
    const cards = landingCards(venues, def);
    const s = landingStats(cards);
    return { def, count: cards.length, from: s.minPerHead, capacity: s.capacity };
  };

  const ld = [
    buildBreadcrumbLd([
      { name: zh ? '首頁' : 'Home', url: `${SITE_URL}/${locale}` },
      { name: 'Party Room', url: `${SITE_URL}/${locale}/party-room` },
    ]),
    {
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      name: zh ? '香港 Party Room 一覽' : 'Hong Kong party rooms',
      itemListElement: live.map((d, i) => ({
        '@type': 'ListItem', position: i + 1, name: `${d.name[locale]} Party Room`, url: `${SITE_URL}/${locale}${landingPath(d.slug)}`,
      })),
    },
  ];

  return (
    <>
      <JsonLd data={ld} />
      <div className="pt-28 relative overflow-hidden">
        <div className="orb orb-pink animate-float-slow" style={{ width: 280, height: 280, top: '-60px', right: '-60px', opacity: 0.35 }} />
        <section className="px-6 md:px-12 lg:px-20 pt-6 pb-10 relative z-10">
          <div className="max-content mx-auto">
            <span className="chip mb-4"><MapPin size={12} className="text-pink" />{zh ? '全港分店' : 'All branches'}</span>
            <h1 className="text-heading font-display mb-3">
              {zh ? '香港 ' : 'Hong Kong '}<span className="text-gradient-warm">Party Room</span>{zh ? ' 一覽' : ''}
            </h1>
            <p className="text-lg text-ink-soft max-w-3xl leading-relaxed">
              {zh
                ? '按你諗嘢嘅方法揀場地：喺邊區、想要咩設施、幾多人。每一頁都列出符合嘅 SPACO 分店、價錢、人數同設施，撳入去即刻預訂。'
                : 'Pick a venue the way you think: which district, which facilities, how many people. Every page lists the SPACO branches that fit, with prices, capacity and facilities, ready to book.'}
            </p>
          </div>
        </section>

        {GROUPS.map((g) => {
          const items = live.filter((d) => d.kind === g.kind).map(entry);
          if (items.length === 0) return null;
          return (<Fragment key={g.kind}>
            {g.kind === 'district-facility' && useCases.length > 0 && (
              <section className="px-6 md:px-12 lg:px-20 pb-12 relative z-10">
                <div className="max-content mx-auto">
                  <h2 className="text-2xl font-bold font-display text-ink mb-4 flex items-center gap-2">
                    <PartyPopper size={18} className="text-pink" />{zh ? '按用途' : 'By occasion'}
                  </h2>
                  <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {useCases.map(({ useCase, article }) => (
                      <li key={useCase.slug}>
                        <Link href={useCasePath(useCase.slug)} className="group glass-card p-5 flex items-center justify-between gap-3 hover:-translate-y-0.5 transition-all">
                          <div>
                            <p className="font-bold text-ink">{useCase.name[locale] || useCase.name.zh} Party Room</p>
                            <p className="text-xs text-ink-soft mt-1 line-clamp-1">{article.title[locale] || article.title.zh}</p>
                          </div>
                          <ArrowRight size={16} className="text-pink shrink-0 group-hover:translate-x-1 transition-transform" />
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            )}
            <section className="px-6 md:px-12 lg:px-20 pb-12 relative z-10">
              <div className="max-content mx-auto">
                <h2 className="text-2xl font-bold font-display text-ink mb-4 flex items-center gap-2">{g.icon}{g.title[locale]}</h2>
                <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {items.map(({ def, count, from, capacity }) => (
                    <li key={def.slug}>
                      <Link href={landingPath(def.slug)} className="group glass-card p-5 flex items-center justify-between gap-3 hover:-translate-y-0.5 transition-all">
                        <div>
                          <p className="font-bold text-ink">{def.name[locale] || def.name.zh} Party Room</p>
                          <p className="text-xs text-ink-soft mt-1">
                            {zh
                              ? `${count} 間分店 · ${capacity.min}–${capacity.max} 人 · 每位 HK$${from} 起`
                              : `${count} ${count === 1 ? 'branch' : 'branches'} · ${capacity.min}–${capacity.max} guests · from HK$${from}/head`}
                          </p>
                        </div>
                        <ArrowRight size={16} className="text-pink shrink-0 group-hover:translate-x-1 transition-transform" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          </Fragment>);
        })}
        <div className="pb-10" />
      </div>
    </>
  );
}
