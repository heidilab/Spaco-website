// 「適合嘅 SPACO 分店」block under an article tagged `landing:<…>` (Phase 2
// programmatic SEO, Heidi 2026-12-10). Server component: the article
// page hands it the cards it built from 分店管理, so the block is in the
// HTML a crawler reads. The article is the copy; this is the conversion
// — a fact line, compact branch cards with a booking button, the package
// when there is one, and links into the /party-room/ pages.

import { Link } from '@/i18n/routing';
import { ArrowRight, MapPin, Users, Tag, Clock } from 'lucide-react';
import type { LandingBranchCard, Locale, RelatedLink } from '@/lib/seoLanding';
import { landingPath } from '@/lib/seoLanding';
import type { ArticleAttachment } from '@/lib/seoUseCase';

const GRADIENTS = ['bg-gradient-pink', 'bg-gradient-cool', 'bg-gradient-sunset', 'bg-gradient-warm'];

export default function UseCaseBranches({
  attachment, cards, related, locale,
}: {
  attachment: ArticleAttachment;
  cards: LandingBranchCard[];
  related: RelatedLink[];
  locale: Locale;
}) {
  if (cards.length === 0) return null;
  const zh = locale === 'zh';
  const subject = attachment.kind === 'use-case'
    ? attachment.useCase.name[locale] || attachment.useCase.name.zh
    : `${attachment.def.name[locale] || attachment.def.name.zh} Party Room`;
  const note = attachment.kind === 'use-case' ? attachment.useCase.note[locale] : '';
  const cta = attachment.kind === 'use-case' ? attachment.useCase.cta : undefined;
  const people = (c: { min: number; max: number }) => (zh ? `${c.min}–${c.max} 人` : `${c.min}–${c.max} guests`);

  return (
    <aside className="mt-14 pt-10 border-t border-charcoal/10" aria-labelledby="use-case-branches">
      <h2 id="use-case-branches" className="text-2xl md:text-3xl font-bold font-display text-ink flex items-center gap-2">
        <MapPin size={22} className="text-pink" />
        {zh ? `適合${subject}嘅 SPACO 分店` : `SPACO branches for your ${subject.toLowerCase()}`}
      </h2>
      {note && <p className="mt-3 text-ink-soft leading-relaxed">{note}</p>}

      <ul className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
        {cards.map((c, i) => {
          const name = c.name[locale] || c.name.zh;
          const address = c.address[locale] || c.address.zh;
          return (
            <li key={c.key} className="glass-card overflow-hidden flex flex-col">
              <Link href={`/branches/${c.slug}`} className="relative block aspect-[16/9] overflow-hidden">
                {c.image ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={c.image} alt={zh ? `${name} Party Room` : `${name} party room`} loading="lazy" decoding="async" className="absolute inset-0 w-full h-full object-cover" />
                ) : (
                  <div className={`absolute inset-0 ${GRADIENTS[i % GRADIENTS.length]}`} />
                )}
              </Link>
              <div className="p-5 flex flex-col flex-1">
                <h3 className="text-lg font-bold font-display text-ink leading-tight">
                  <Link href={`/branches/${c.slug}`} className="hover:text-pink transition-colors">{name}</Link>
                </h3>
                {address && <p className="mt-1 text-xs text-ink-soft">{address}</p>}
                <ul className="mt-3 space-y-1 text-sm text-ink-soft">
                  <li className="flex items-center gap-1.5"><Users size={13} className="text-pink" />{people(c.capacity)}</li>
                  <li className="flex items-center gap-1.5">
                    <Tag size={13} className="text-pink" />
                    {zh ? `平日每位 HK$${c.perHead.weekday} · 週末 HK$${c.perHead.weekend}` : `HK$${c.perHead.weekday}/head weekday · HK$${c.perHead.weekend} weekend`}
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Clock size={13} className="text-lavender-deep" />
                    {zh ? `最少 ${c.minGuests} 人 · ${c.minHours} 小時起` : `Min ${c.minGuests} guests · ${c.minHours} hrs`}
                  </li>
                </ul>
                <div className="mt-auto pt-4">
                  <Link href={`/book/${c.bookSlug}`} className="btn-primary text-sm py-2.5 px-5">
                    {zh ? '立即預訂' : 'Book now'}<ArrowRight size={14} />
                  </Link>
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {(cta || related.length > 0) && (
        <div className="mt-6 flex flex-wrap items-center gap-2">
          {cta && (
            <Link href={cta.href} className="btn-secondary text-sm">
              {cta.label[locale] || cta.label.zh}<ArrowRight size={14} />
            </Link>
          )}
          {related.map((r) => (
            <Link key={r.slug} href={landingPath(r.slug)} className="chip hover:bg-white/90 transition-colors">
              {r.name[locale] || r.name.zh} Party Room
            </Link>
          ))}
        </div>
      )}
    </aside>
  );
}
