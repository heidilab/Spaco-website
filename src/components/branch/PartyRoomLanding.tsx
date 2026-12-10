// Programmatic landing page body (/party-room/<slug>, Heidi 2026-12-10).
//
// Server component: the page hands it the cards it built from 分店管理,
// so a crawler (and the ad click) lands on finished HTML. One layout for
// every district / facility / headcount page; what differs is the data —
// the intro paragraph, the cards, the comparison table, the FAQ and the
// related links are all computed from this page's own branches
// (lib/seoLanding), never shared boilerplate.

import { Link } from '@/i18n/routing';
import { ArrowRight, MapPin, Maximize, Users, Clock, Tag, Check, HelpCircle, Newspaper } from 'lucide-react';
import type { LandingBranchCard, LandingDef, LandingFaq, RelatedLink, Locale } from '@/lib/seoLanding';
import { landingH1, landingPath, LANDING_BASE } from '@/lib/seoLanding';
import type { ArticleSummary } from '@/lib/seoUseCase';

const GRADIENTS = ['bg-gradient-pink', 'bg-gradient-cool', 'bg-gradient-sunset', 'bg-gradient-warm'];

export default function PartyRoomLanding({
  def, cards, intro, faq, related, articles = [], locale,
}: {
  def: LandingDef;
  cards: LandingBranchCard[];
  intro: string;
  faq: LandingFaq[];
  related: RelatedLink[];
  /** 相關文章: articles tagged for this page or a use case (Phase 2). */
  articles?: ArticleSummary[];
  locale: Locale;
}) {
  const zh = locale === 'zh';
  const people = (c: { min: number; max: number }) => (zh ? `${c.min}–${c.max} 人` : `${c.min}–${c.max} guests`);
  const subject = def.name[locale] || def.name.zh;

  return (
    <div className="pt-28 relative overflow-hidden">
      <div className="orb orb-pink animate-float-slow" style={{ width: 280, height: 280, top: '-60px', right: '-60px', opacity: 0.35 }} />
      <div className="orb orb-lavender animate-float-medium" style={{ width: 200, height: 200, top: '45%', left: '-60px', opacity: 0.3 }} />

      {/* Hero */}
      <section className="px-6 md:px-12 lg:px-20 pt-6 pb-8 relative z-10">
        <div className="max-content mx-auto">
          <nav aria-label="Breadcrumb" className="text-xs text-ink-soft mb-4 flex items-center gap-1.5 flex-wrap">
            <Link href="/" className="hover:text-ink">{zh ? '首頁' : 'Home'}</Link>
            <span>/</span>
            <Link href={LANDING_BASE} className="hover:text-ink">Party Room</Link>
            <span>/</span>
            <span className="text-ink">{subject}</span>
          </nav>
          <span className="chip mb-4">
            <MapPin size={12} className="text-pink" />
            {zh ? `${cards.length} 間分店` : `${cards.length} ${cards.length === 1 ? 'location' : 'locations'}`}
          </span>
          <h1 className="text-heading font-display mb-3">
            {subject} <span className="text-gradient-warm">Party Room</span>
          </h1>
          <p className="text-lg text-ink-soft max-w-3xl leading-relaxed">{intro}</p>
        </div>
      </section>

      {/* Branch cards */}
      <section className="px-6 md:px-12 lg:px-20 pb-16 relative z-10">
        <div className={`max-content mx-auto grid grid-cols-1 ${cards.length > 1 ? 'lg:grid-cols-2' : ''} gap-6 lg:gap-8`}>
          {cards.map((c, i) => {
            const name = c.name[locale] || c.name.zh;
            const address = c.address[locale] || c.address.zh;
            const singles = c.rooms.filter((r) => !r.combined).length;
            const blurb = c.intro[locale] || c.intro.zh
              || (c.rooms.length > 1
                ? (zh
                  ? `同一層樓 ${c.rooms.length} 種佈局：可以單獨租用 ${singles} 個獨立空間，或者包場做大型聚會。`
                  : `One floor, ${c.rooms.length} layouts: book any of the ${singles} individual spaces, or take the whole floor for a large gathering.`)
                : '');
            const amenities = c.amenities[locale].length ? c.amenities[locale] : c.amenities.zh;
            return (
              <article key={c.key} className="flex flex-col glass-card overflow-hidden shadow-glass-lg">
                <Link href={`/branches/${c.slug}`} className="group relative block aspect-[16/10] overflow-hidden">
                  {c.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={c.image}
                      alt={zh ? `${name} Party Room` : `${name} party room`}
                      loading={i === 0 ? 'eager' : 'lazy'}
                      decoding="async"
                      className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform duration-700"
                    />
                  ) : (
                    <div className={`absolute inset-0 ${GRADIENTS[i % GRADIENTS.length]}`} />
                  )}
                </Link>

                <div className="flex flex-col flex-1 p-6 md:p-8">
                  <h2 className="text-2xl md:text-3xl font-bold font-display text-ink leading-tight">
                    <Link href={`/branches/${c.slug}`} className="hover:text-pink transition-colors">{name}</Link>
                  </h2>
                  {address && (
                    <p className="mt-2 flex items-start gap-1.5 text-sm text-ink-soft">
                      <MapPin size={14} className="text-pink mt-0.5 shrink-0" />
                      <span>{address}</span>
                    </p>
                  )}

                  <dl className="mt-5 grid grid-cols-2 gap-3">
                    <Stat icon={<Maximize size={13} className="text-lavender-deep" />} label={zh ? '尺寸' : 'Size'} value={c.size || '—'} />
                    <Stat icon={<Users size={13} className="text-pink" />} label={zh ? '容納人數' : 'Capacity'} value={people(c.capacity)} />
                    <Stat
                      icon={<Tag size={13} className="text-pink" />}
                      label={zh ? '每位收費' : 'Per head'}
                      value={zh
                        ? `平日 HK$${c.perHead.weekday} · 週末 HK$${c.perHead.weekend}`
                        : `HK$${c.perHead.weekday} weekday · HK$${c.perHead.weekend} weekend`}
                    />
                    <Stat
                      icon={<Clock size={13} className="text-lavender-deep" />}
                      label={zh ? '最低消費' : 'Minimum'}
                      value={zh ? `${c.minGuests} 人 · ${c.minHours} 小時起` : `${c.minGuests} guests · ${c.minHours} hrs`}
                    />
                  </dl>

                  {blurb && <p className="mt-5 text-ink-soft leading-relaxed line-clamp-4">{blurb}</p>}

                  {c.rooms.length > 1 && (
                    <ul className="mt-4 flex flex-wrap gap-2">
                      {c.rooms.map((r) => (
                        <li key={r.slug} className="chip">
                          {r.label[locale] || r.label.zh} · {people(r.capacity)}
                        </li>
                      ))}
                    </ul>
                  )}

                  {amenities.length > 0 && (
                    <ul className="mt-4 flex flex-wrap gap-x-4 gap-y-1.5 text-sm text-ink-soft">
                      {amenities.slice(0, 8).map((a) => (
                        <li key={a} className="flex items-center gap-1"><Check size={12} className="text-pink" />{a}</li>
                      ))}
                      {c.drinksIncluded && (
                        <li className="flex items-center gap-1"><Check size={12} className="text-pink" />{zh ? '包無酒精飲品任飲' : 'Unlimited soft drinks included'}</li>
                      )}
                    </ul>
                  )}

                  <div className="mt-auto pt-6 flex flex-wrap gap-3">
                    <Link href={`/book/${c.bookSlug}`} className="btn-primary">
                      {zh ? '立即預訂' : 'Book now'}
                      <ArrowRight size={16} />
                    </Link>
                    <Link href={`/branches/${c.slug}`} className="btn-secondary">
                      {zh ? '睇詳細介紹' : 'View details'}
                    </Link>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* Comparison table */}
      {cards.length > 1 && (
        <section className="px-6 md:px-12 lg:px-20 pb-16 relative z-10">
          <div className="max-content mx-auto">
            <h2 className="text-2xl md:text-3xl font-bold font-display text-ink mb-5">
              {zh ? `${subject} Party Room 比較` : `Compare ${subject} party rooms`}
            </h2>
            <div className="glass-card overflow-x-auto">
              <table className="w-full text-sm min-w-[640px]">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wider text-ink-soft border-b border-white/70">
                    <th className="p-4 font-semibold">{zh ? '分店' : 'Branch'}</th>
                    <th className="p-4 font-semibold">{zh ? '容納人數' : 'Capacity'}</th>
                    <th className="p-4 font-semibold">{zh ? '尺寸' : 'Size'}</th>
                    <th className="p-4 font-semibold">{zh ? '平日 / 週末每位' : 'Weekday / weekend per head'}</th>
                    <th className="p-4 font-semibold">{zh ? '最低消費' : 'Minimum'}</th>
                    <th className="p-4 font-semibold">{zh ? '主要設施' : 'Key facilities'}</th>
                  </tr>
                </thead>
                <tbody>
                  {cards.map((c) => (
                    <tr key={c.key} className="border-b border-white/50 last:border-0 align-top">
                      <td className="p-4 font-semibold text-ink">
                        <Link href={`/branches/${c.slug}`} className="hover:text-pink">{c.name[locale] || c.name.zh}</Link>
                      </td>
                      <td className="p-4 text-ink-soft whitespace-nowrap">{people(c.capacity)}</td>
                      <td className="p-4 text-ink-soft">{c.size || '—'}</td>
                      <td className="p-4 text-ink-soft whitespace-nowrap">HK${c.perHead.weekday} / HK${c.perHead.weekend}</td>
                      <td className="p-4 text-ink-soft whitespace-nowrap">{zh ? `${c.minGuests} 人 · ${c.minHours} 小時` : `${c.minGuests} guests · ${c.minHours} hrs`}</td>
                      <td className="p-4 text-ink-soft">{(c.amenities[locale].length ? c.amenities[locale] : c.amenities.zh).slice(0, 5).join(zh ? '、' : ', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* FAQ */}
      {faq.length > 0 && (
        <section className="px-6 md:px-12 lg:px-20 pb-16 relative z-10">
          <div className="max-content mx-auto">
            <h2 className="text-2xl md:text-3xl font-bold font-display text-ink mb-5 flex items-center gap-2">
              <HelpCircle size={22} className="text-pink" />
              {zh ? `${subject} Party Room 常見問題` : `${subject} party room FAQ`}
            </h2>
            <div className="space-y-3">
              {faq.map((f) => (
                <details key={f.id} className="glass-card group">
                  <summary className="cursor-pointer list-none p-5 font-semibold text-ink flex items-center justify-between gap-4">
                    <span>{f[locale].q}</span>
                    <span className="text-pink transition-transform group-open:rotate-90"><ArrowRight size={16} /></span>
                  </summary>
                  <p className="px-5 pb-5 text-ink-soft leading-relaxed">{f[locale].a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Related articles (use-case guides written in 後台「文章」) */}
      {articles.length > 0 && (
        <section className="px-6 md:px-12 lg:px-20 pb-16 relative z-10">
          <div className="max-content mx-auto">
            <h2 className="text-2xl md:text-3xl font-bold font-display text-ink mb-5 flex items-center gap-2">
              <Newspaper size={22} className="text-pink" />
              {zh ? '派對攻略' : 'Party guides'}
            </h2>
            <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {articles.map((a) => {
                const t = a.title[locale] || a.title.zh;
                const ex = a.excerpt[locale] || a.excerpt.zh;
                return (
                  <li key={a.slug}>
                    <Link href={`/articles/${a.slug}`} className="group glass-card overflow-hidden flex flex-col h-full hover:-translate-y-0.5 transition-all">
                      {a.heroImage && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={a.heroImage} alt={t} loading="lazy" decoding="async" className="w-full aspect-[16/9] object-cover" />
                      )}
                      <div className="p-5">
                        <p className="font-bold text-ink leading-snug group-hover:text-pink transition-colors">{t}</p>
                        {ex && <p className="mt-2 text-sm text-ink-soft line-clamp-2">{ex}</p>}
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </section>
      )}

      {/* Related pages */}
      {related.length > 0 && (
        <section className="px-6 md:px-12 lg:px-20 pb-20 relative z-10">
          <div className="max-content mx-auto">
            <h2 className="text-xl font-bold font-display text-ink mb-4">
              {zh ? '其他 Party Room 選擇' : 'More party room options'}
            </h2>
            <ul className="flex flex-wrap gap-2">
              {related.map((r) => (
                <li key={r.slug}>
                  <Link href={landingPath(r.slug)} className="chip hover:bg-white/90 transition-colors">
                    {r.name[locale] || r.name.zh} Party Room
                  </Link>
                </li>
              ))}
              <li>
                <Link href={LANDING_BASE} className="chip hover:bg-white/90 transition-colors">
                  {zh ? '全部 Party Room' : 'All party rooms'} <ArrowRight size={12} />
                </Link>
              </li>
            </ul>
          </div>
        </section>
      )}
    </div>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-2xl bg-white/60 border border-white/70 p-4">
      <dt className="flex items-center gap-1.5 text-xs text-ink-soft uppercase tracking-wider font-semibold">
        {icon}{label}
      </dt>
      <dd className="mt-1.5 text-sm md:text-base font-bold text-ink leading-snug">{value}</dd>
    </div>
  );
}
