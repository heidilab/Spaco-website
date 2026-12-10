/**
 * Use-case landing pages, Phase 2 of programmatic SEO (Heidi 2026-12-10):
 * 生日派對 / 公司活動 / 聖誕派對 / 散水 Party / Bridal Shower / Poker 之夜.
 *
 * Unlike the district / facility / headcount pages (lib/seoLanding), the
 * branches on a use-case page are mostly the same, so the page needs real
 * copy. That copy is an ARTICLE written in 後台「文章」; this file only
 * decides what the site adds around it:
 *
 *   - An article tagged `landing:<use-case>` (e.g. `landing:birthday`) gets
 *     a「適合嘅 SPACO 分店」block under its body — branch cards built from
 *     分店管理, a line of facts about the use case, a link to the package
 *     when there is one, and links to the related /party-room/ pages.
 *   - /party-room/<use-case> redirects to that article, so the hub, ads
 *     and llms.txt have a stable address for it.
 *   - The /party-room/ pages list the use-case articles under「相關文章」.
 *
 * An article tagged `landing:<district|facility|headcount>` (e.g.
 * `landing:bbq`) gets the same block for THAT page's branches, and is
 * listed on that page first.
 *
 * Facts in `note` were confirmed by Heidi on 2026-12-10: corporate events
 * can have an invoice; Christmas dates carry 特別日子 pricing; decoration
 * is included only in the kids' birthday package (a normal adult booking
 * has none, birthday or not); there is no cake storage.
 */
import type { Venue } from '@/types';
import { groupBranches, type BranchEntry } from './branchGrouping';
import {
  branchCard, branchMatches, findLandingDef, LANDING_BASE,
  type Bilingual, type LandingBranchCard, type LandingDef,
} from './seoLanding';

export const LANDING_TAG_PREFIX = 'landing:';

export interface UseCaseDef {
  slug: string;
  /** The article tag that attaches this use case: `landing:<slug>`. */
  tag: string;
  /** The subject as written in headings: 生日派對 / Birthday Party. */
  name: Bilingual;
  /** Which branches the block lists. All branches when omitted, or when
   *  the filter matches none (a tag nobody ticked must not empty the
   *  page). */
  filter?: (b: BranchEntry) => boolean;
  /** One line of facts under the heading. */
  note: Bilingual;
  /** A package or page to push, when one exists. */
  cta?: { href: string; label: Bilingual };
  /** /party-room/ pages to link from the block. Only live ones render. */
  related: string[];
}

const hasVibe = (b: BranchEntry, vibe: string) => b.rooms.some((r) => (r.vibes || []).includes(vibe));
const amenityText = (b: BranchEntry, re: RegExp) =>
  b.rooms.some((r) => re.test(`${r.amenitiesText?.zh || ''} ${r.amenitiesText?.en || ''}`));

export const USE_CASES: UseCaseDef[] = [
  {
    slug: 'birthday',
    tag: `${LANDING_TAG_PREFIX}birthday`,
    name: { zh: '生日派對', en: 'Birthday Party' },
    note: {
      zh: '所有分店都可以自攜蛋糕同食物飲品，密碼開門自助入場。佈置只包喺小朋友生日包場 package 入面；普通訂場（就算係生日）唔包佈置，亦冇蛋糕寄存服務。',
      en: 'Every branch welcomes your own cake, food and drinks, with self check-in by door code. Decoration is included only in the kids\' birthday package; a regular booking has no decoration (birthday or not) and there is no cake storage.',
    },
    cta: { href: '/family', label: { zh: '睇小朋友生日包場 Package', en: 'See the kids\' birthday package' } },
    related: ['10-people', '20-people', '30-people', 'bbq'],
  },
  {
    slug: 'team-building',
    tag: `${LANDING_TAG_PREFIX}team-building`,
    name: { zh: '公司活動', en: 'Team Building' },
    filter: (b) => hasVibe(b, 'corporate'),
    note: {
      zh: '公司活動可以開發票。場地有投影／音響設備嘅分店會喺設施列表註明，包場人數同時數以分店頁為準。',
      en: 'Corporate bookings can be invoiced. Branches with projector or sound gear list it under facilities; capacity and minimum hours are on each branch page.',
    },
    cta: { href: '/corporate-package', label: { zh: '睇企業包場方案', en: 'See the corporate package' } },
    related: ['30-people', '50-people', '70-people', 'causeway-bay', 'tsim-sha-tsui'],
  },
  {
    slug: 'christmas',
    tag: `${LANDING_TAG_PREFIX}christmas`,
    name: { zh: '聖誕派對', en: 'Christmas Party' },
    note: {
      zh: '聖誕節期間屬特別日子，收費同最低人數會同平日唔同，預訂頁會即時顯示該日價錢。熱門日子建議提早預訂。',
      en: 'Christmas dates are peak days with their own rates and minimums; the booking page shows the price for the date you pick. Popular dates go early.',
    },
    related: ['20-people', '30-people', '50-people', 'bbq', 'hotpot'],
  },
  {
    slug: 'farewell',
    tag: `${LANDING_TAG_PREFIX}farewell`,
    name: { zh: '散水 Party', en: 'Farewell Party' },
    note: {
      zh: '每位每小時計，人數最後先確定都得。可以自攜食物飲品，或者加購 BBQ／到會套餐。',
      en: 'Priced per head per hour, so the headcount can be settled late. Bring your own food and drinks or add a BBQ or catering package.',
    },
    related: ['20-people', '30-people', 'bbq', 'hotpot'],
  },
  {
    slug: 'bridal-shower',
    tag: `${LANDING_TAG_PREFIX}bridal-shower`,
    name: { zh: 'Bridal Shower', en: 'Bridal Shower' },
    filter: (b) => b.rooms.some((r) => r.capacity.min <= 10),
    note: {
      zh: '細房由 6 人起訂，自攜蛋糕、香檳同佈置都得（普通訂場唔包佈置）。',
      en: 'Small rooms start from 6 guests. Bring your own cake, bubbly and decorations (a regular booking does not include decoration).',
    },
    related: ['10-people', '20-people', 'private-kitchen'],
  },
  {
    slug: 'poker-night',
    tag: `${LANDING_TAG_PREFIX}poker-night`,
    name: { zh: 'Poker 之夜', en: 'Poker Night' },
    filter: (b) => hasVibe(b, 'poker') || amenityText(b, /poker|德州/i),
    note: {
      zh: 'Poker 枱同麻雀枱已包喺場租入面，唔使另外收費。',
      en: 'Poker and mahjong tables are included in the venue rate at no extra charge.',
    },
    related: ['mahjong', '10-people', '20-people'],
  },
];

export function findUseCase(slug: string): UseCaseDef | undefined {
  return USE_CASES.find((u) => u.slug === slug);
}

export function useCasePath(slug: string): string {
  return `${LANDING_BASE}/${slug}`;
}

/** The `landing:` tags on an article, without the prefix. */
export function landingTagsOf(tags: string[] | undefined): string[] {
  return (tags || [])
    .map((t) => t.trim())
    .filter((t) => t.toLowerCase().startsWith(LANDING_TAG_PREFIX))
    .map((t) => t.slice(LANDING_TAG_PREFIX.length).trim())
    .filter(Boolean);
}

/** What an article's tags attach it to: a use case, or a /party-room/
 *  page. The first tag that matches something wins. */
export type ArticleAttachment =
  | { kind: 'use-case'; useCase: UseCaseDef }
  | { kind: 'landing'; def: LandingDef };

export function articleAttachment(tags: string[] | undefined): ArticleAttachment | undefined {
  for (const slug of landingTagsOf(tags)) {
    const u = findUseCase(slug);
    if (u) return { kind: 'use-case', useCase: u };
    const d = findLandingDef(slug);
    if (d) return { kind: 'landing', def: d };
  }
  return undefined;
}

/** The branch cards a use case lists: the filter's matches, or every
 *  branch when the filter matches none. */
export function useCaseCards(venues: Venue[], u: UseCaseDef): LandingBranchCard[] {
  const branches = groupBranches(venues);
  const picked = u.filter ? branches.filter(u.filter) : branches;
  return (picked.length > 0 ? picked : branches).map(branchCard);
}

/** The block for an attachment: the use case's cards, or the landing
 *  page's own cards. */
export function attachmentCards(venues: Venue[], a: ArticleAttachment): LandingBranchCard[] {
  if (a.kind === 'use-case') return useCaseCards(venues, a.useCase);
  return groupBranches(venues).filter((b) => branchMatches(b, a.def)).map(branchCard);
}

/** A published article as the landing pages need it (no body). */
export interface ArticleSummary {
  slug: string;
  title: Bilingual;
  excerpt: Bilingual;
  heroImage: string | null;
  tags: string[];
  /** ISO date, for ordering. */
  publishedAt: string | null;
}

/** The article a use case redirects to: the newest published one that
 *  carries its tag. */
export function useCaseArticle(articles: ArticleSummary[], u: UseCaseDef): ArticleSummary | undefined {
  return byNewest(articles.filter((a) => landingTagsOf(a.tags).includes(u.slug)))[0];
}

/** The use cases that have an article (what the hub and llms.txt list). */
export function liveUseCases(articles: ArticleSummary[]): Array<{ useCase: UseCaseDef; article: ArticleSummary }> {
  return USE_CASES.flatMap((useCase) => {
    const article = useCaseArticle(articles, useCase);
    return article ? [{ useCase, article }] : [];
  });
}

/** Articles for a /party-room/ page's「相關文章」: those tagged with the
 *  page's own slug first, then one per use case, newest first, up to
 *  `limit`. */
export function relatedArticles(articles: ArticleSummary[], def: LandingDef, limit = 6): ArticleSummary[] {
  const own = byNewest(articles.filter((a) => landingTagsOf(a.tags).includes(def.slug)));
  const useCase = liveUseCases(articles).map((x) => x.article);
  const seen = new Set<string>();
  return [...own, ...useCase]
    .filter((a) => (seen.has(a.slug) ? false : (seen.add(a.slug), true)))
    .slice(0, limit);
}

function byNewest(list: ArticleSummary[]): ArticleSummary[] {
  return [...list].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
}
