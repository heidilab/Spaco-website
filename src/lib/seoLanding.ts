/**
 * Programmatic SEO landing pages (Heidi 2026-12-10): /party-room/<slug>.
 *
 * One template, many pages, every page built from the venue registry
 * (分店管理) so nothing here goes stale when a branch, price or facility
 * changes. Three dimensions, plus their cross:
 *
 *   district          /party-room/causeway-bay        「銅鑼灣 Party Room」
 *   facility          /party-room/bbq                 「BBQ Party Room」
 *   capacity          /party-room/20-people           「20 人 Party Room」
 *   district×facility /party-room/causeway-bay-bbq    「銅鑼灣 BBQ Party Room」
 *
 * A page exists only when at least one branch matches it (a facility no
 * branch has, or a district×facility cross with no branch, is a 404 and
 * never enters the sitemap), so there is no thin page to index. The
 * 尖沙咀 ad page that lived at /tsim-sha-tsui-party-room (2026-11-13) is
 * now /party-room/tsim-sha-tsui and keeps its SEO 管理 entry (landing-tst).
 *
 * Everything in this file is pure (venues in, page data out) so the page,
 * the sitemap, SEO 管理 and llms.txt all agree, and it is unit-testable.
 */
import type { Venue } from '@/types';
import { groupBranches, type BranchEntry } from './branchGrouping';
import { isCombinedRoom, orderRooms, roomLabel } from './roomOrder';
import { venueAmenityItems } from './venueAmenities';

export type Locale = 'zh' | 'en';
export type Bilingual = { zh: string; en: string };

// ────────────────────────────────────────────────────────────
// Dimensions
// ────────────────────────────────────────────────────────────

export interface DistrictDef {
  slug: string;
  name: Bilingual;
  /** A branch belongs to the district when a room's name, branch name or
   *  address matches. */
  match: RegExp;
}

export const DISTRICTS: DistrictDef[] = [
  { slug: 'causeway-bay',  name: { zh: '銅鑼灣', en: 'Causeway Bay' },  match: /銅鑼灣|causeway\s*bay|\bCWB\b/i },
  { slug: 'wan-chai',      name: { zh: '灣仔',   en: 'Wan Chai' },      match: /灣仔|wan\s*chai/i },
  { slug: 'sheung-wan',    name: { zh: '上環',   en: 'Sheung Wan' },    match: /上環|sheung\s*wan/i },
  { slug: 'tsim-sha-tsui', name: { zh: '尖沙咀', en: 'Tsim Sha Tsui' }, match: /尖沙咀|tsim\s*sha\s*tsui|\bTST\b/i },
];

export interface FacilityDef {
  slug: string;
  /** How the facility is named in the H1 / title (zh keeps the word people
   *  search for: 打邊爐, 麻雀). */
  name: Bilingual;
  /** Ticked amenity ids in 分店管理 (amenityLabels keys). */
  ids: string[];
  /** The free-text 設施 list, either language. */
  match: RegExp;
}

export const FACILITIES: FacilityDef[] = [
  { slug: 'bbq',             name: { zh: 'BBQ',     en: 'BBQ' },            ids: ['bbq'],             match: /bbq|燒烤/i },
  { slug: 'hotpot',          name: { zh: '打邊爐',   en: 'Hotpot' },         ids: ['hotpot'],          match: /火鍋|打邊爐|hot\s*pot/i },
  { slug: 'pool-table',      name: { zh: '桌球',     en: 'Pool Table' },     ids: ['pool-table'],      match: /桌球|pool\s*table|billiard/i },
  { slug: 'mahjong',         name: { zh: '麻雀',     en: 'Mahjong' },        ids: ['mahjong'],         match: /麻將|麻雀|mahjong/i },
  { slug: 'private-kitchen', name: { zh: '獨立廚房', en: 'Private Kitchen' }, ids: ['private-kitchen'], match: /廚房|kitchen/i },
];

export interface CapacityDef {
  slug: string;
  people: number;
  name: Bilingual;
}

export const CAPACITIES: CapacityDef[] = [10, 20, 30, 50, 70].map((n) => ({
  slug: `${n}-people`,
  people: n,
  name: { zh: `${n} 人`, en: `${n} People` },
}));

// ────────────────────────────────────────────────────────────
// Page definitions
// ────────────────────────────────────────────────────────────

export type LandingKind = 'district' | 'facility' | 'capacity' | 'district-facility';

export interface LandingDef {
  slug: string;
  kind: LandingKind;
  /** site_seo doc id (SEO 管理 edits title / description / intro here). */
  seoId: string;
  /** The subject before「Party Room」: 銅鑼灣 / BBQ / 20 人 / 銅鑼灣 BBQ. */
  name: Bilingual;
  district?: DistrictDef;
  facility?: FacilityDef;
  capacity?: CapacityDef;
}

export const LANDING_BASE = '/party-room';

/** The 尖沙咀 ad page's existing SEO 管理 entry keeps working. */
const LEGACY_SEO_ID: Record<string, string> = { 'tsim-sha-tsui': 'landing-tst' };

export function landingSeoId(slug: string): string {
  return LEGACY_SEO_ID[slug] || `landing-${slug}`;
}

export function landingPath(slug: string): string {
  return `${LANDING_BASE}/${slug}`;
}

/** Every page the template can render, whether or not a branch matches. */
export function allLandingDefs(): LandingDef[] {
  const out: LandingDef[] = [];
  for (const d of DISTRICTS) {
    out.push({ slug: d.slug, kind: 'district', seoId: landingSeoId(d.slug), name: d.name, district: d });
  }
  for (const f of FACILITIES) {
    out.push({ slug: f.slug, kind: 'facility', seoId: landingSeoId(f.slug), name: f.name, facility: f });
  }
  for (const c of CAPACITIES) {
    out.push({ slug: c.slug, kind: 'capacity', seoId: landingSeoId(c.slug), name: c.name, capacity: c });
  }
  for (const d of DISTRICTS) {
    for (const f of FACILITIES) {
      const slug = `${d.slug}-${f.slug}`;
      out.push({
        slug, kind: 'district-facility', seoId: landingSeoId(slug),
        name: { zh: `${d.name.zh} ${f.name.zh}`, en: `${d.name.en} ${f.name.en}` },
        district: d, facility: f,
      });
    }
  }
  return out;
}

export function findLandingDef(slug: string): LandingDef | undefined {
  return allLandingDefs().find((d) => d.slug === slug);
}

// ────────────────────────────────────────────────────────────
// Matching
// ────────────────────────────────────────────────────────────

const text = (v?: { zh?: string; en?: string }) => `${v?.zh || ''} ${v?.en || ''}`;

export function branchInDistrict(b: BranchEntry, d: DistrictDef): boolean {
  return b.rooms.some((r) =>
    d.match.test(text(b.name)) || d.match.test(text(r.branchName))
    || d.match.test(text(r.name)) || d.match.test(text(r.address)));
}

/** A room has the facility when it is ticked, typed in the 設施 list, or
 *  (BBQ) the venue's BBQ flag is on. A BBQ flag switched OFF wins over a
 *  stale tick / text, so a room without a grill never lands on the BBQ
 *  page. */
export function roomHasFacility(r: Venue, f: FacilityDef): boolean {
  if (f.slug === 'bbq' && r.bbqAvailable === false) return false;
  if ((r.amenities || []).some((a) => f.ids.includes(a))) return true;
  if (f.match.test(text(r.amenitiesText))) return true;
  if (f.slug === 'bbq' && r.bbqAvailable === true) return true;
  return false;
}

export function branchHasFacility(b: BranchEntry, f: FacilityDef): boolean {
  return b.rooms.some((r) => roomHasFacility(r, f));
}

/** A branch fits N people when one of its spaces takes exactly that many
 *  (min ≤ N ≤ max) — a 70-max room is not offered for 100 people, and a
 *  25-min floor is not offered for 10. */
export function branchFitsPeople(b: BranchEntry, n: number): boolean {
  return b.rooms.some((r) => r.capacity.min <= n && n <= r.capacity.max);
}

export function branchMatches(b: BranchEntry, def: LandingDef): boolean {
  if (def.district && !branchInDistrict(b, def.district)) return false;
  if (def.facility && !branchHasFacility(b, def.facility)) return false;
  if (def.capacity && !branchFitsPeople(b, def.capacity.people)) return false;
  return true;
}

// ────────────────────────────────────────────────────────────
// Branch cards
// ────────────────────────────────────────────────────────────

export interface LandingBranchCard {
  key: string;
  /** /branches/<slug> */
  slug: string;
  /** /book/<slug> — the single space, or the biggest space of a multi-room
   *  branch (the booking page lets the customer switch room). */
  bookSlug: string;
  name: Bilingual;
  /** Main photo: venue photo #1 in 分店管理. For a multi-room branch, of
   *  its BIGGEST space that has photos (Heidi 2026-11-13). */
  image: string | null;
  /** Size text as entered in 分店管理 — of the whole floor for a
   *  multi-room branch. Empty when not filled in. */
  size: string;
  /** Smallest minimum to largest maximum across the branch's spaces. */
  capacity: { min: number; max: number };
  /** Lowest per-head rate across the branch's spaces. */
  perHead: { weekday: number; weekend: number };
  /** Smallest booking the branch takes (weekday). */
  minGuests: number;
  minHours: number;
  /** Any space includes unlimited soft drinks. */
  drinksIncluded: boolean;
  /** Facilities across the branch's spaces, ticked + typed, de-duplicated. */
  amenities: { zh: string[]; en: string[] };
  /** The venue's 簡介; '' when none is filled in. */
  intro: Bilingual;
  /** Street only — no building, floor or unit (see `streetOnly`). */
  address: Bilingual;
  /** Spaces of a multi-room branch, in display order ([] for one space). */
  rooms: Array<{ label: Bilingual; capacity: { min: number; max: number }; combined: boolean; slug: string }>;
}

const EN_UNIT_PART = /^(unit|flat|room|shop|suite)\b|\b(floor|building|centre|center|tower|mansion|plaza|house)\b|^[\dA-Z]+\s*\/\s*F\b/i;

/** An address down to the street number, without building, floor or unit:
 *  「尖沙咀寶勒巷22-24號雲龍商業大廈17樓A1室」 → 「尖沙咀寶勒巷22-24號」. The
 *  landing page says where the branch is; the exact door is for people
 *  who have booked (Heidi 2026-11-13). */
export function streetOnly(address: string, locale: Locale): string {
  const full = (address || '').trim();
  if (!full) return '';
  if (locale === 'zh') {
    const m = full.match(/^.*?號/);
    return (m ? m[0] : full).trim();
  }
  const parts = full.split(',').map((p) => p.trim()).filter(Boolean);
  const kept = parts.filter((p) => !EN_UNIT_PART.test(p));
  return (kept.length > 0 ? kept : parts).join(', ');
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const k = item.toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

export function branchCard(b: BranchEntry): LandingBranchCard {
  const rooms = orderRooms(b.rooms);
  const multi = rooms.length > 1;
  const bySize = [...rooms].sort((a, c) => c.capacity.max - a.capacity.max);
  const biggest = bySize[0];
  const withIntro = (loc: Locale) =>
    (biggest.description?.[loc] || rooms.map((r) => r.description?.[loc]).find((d) => !!d && d.trim() !== '') || '').trim();
  const first = rooms[0];
  return {
    key: b.key,
    slug: b.slug,
    bookSlug: multi ? biggest.slug : first.slug,
    name: b.name,
    image: bySize.map((r) => r.images?.[0]).find((u): u is string => typeof u === 'string' && /^https?:/.test(u)) || null,
    size: (biggest.size || rooms.map((r) => r.size).find((s) => !!s) || '').trim(),
    capacity: {
      min: Math.min(...rooms.map((r) => r.capacity.min)),
      max: Math.max(...rooms.map((r) => r.capacity.max)),
    },
    perHead: {
      weekday: Math.min(...rooms.map((r) => r.pricing?.weekday?.perHead ?? Infinity)),
      weekend: Math.min(...rooms.map((r) => r.pricing?.weekend?.perHead ?? Infinity)),
    },
    minGuests: Math.min(...rooms.map((r) => r.minGuests?.weekday ?? r.capacity.min)),
    minHours: Math.min(...rooms.map((r) => r.minHours?.weekday ?? 0)),
    drinksIncluded: rooms.some((r) => r.drinksIncluded === true),
    amenities: {
      zh: dedupe(rooms.flatMap((r) => venueAmenityItems(r, 'zh'))),
      en: dedupe(rooms.flatMap((r) => venueAmenityItems(r, 'en'))),
    },
    intro: { zh: withIntro('zh'), en: withIntro('en') },
    address: {
      zh: streetOnly(first.address?.zh || '', 'zh'),
      en: first.address?.en ? streetOnly(first.address.en, 'en') : streetOnly(first.address?.zh || '', 'zh'),
    },
    rooms: multi
      ? rooms.map((r) => ({
        label: { zh: roomLabel(r, 'zh'), en: roomLabel(r, 'en') },
        capacity: { min: r.capacity.min, max: r.capacity.max },
        combined: isCombinedRoom(r),
        slug: r.slug,
      }))
      : [],
  };
}

/** The branches a landing page lists, in the site's branch order. */
export function landingCards(venues: Venue[], def: LandingDef): LandingBranchCard[] {
  return groupBranches(venues).filter((b) => branchMatches(b, def)).map(branchCard);
}

/** The pages that have at least one branch — what the hub, the sitemap
 *  and SEO 管理 list. */
export function liveLandingDefs(venues: Venue[]): LandingDef[] {
  const branches = groupBranches(venues);
  return allLandingDefs().filter((def) => branches.some((b) => branchMatches(b, def)));
}

// ────────────────────────────────────────────────────────────
// Copy: title, description, intro, FAQ — all from the cards
// ────────────────────────────────────────────────────────────

const hk = (n: number) => `HK$${n}`;
const count = (n: number, loc: Locale, one: string, many: string) => (loc === 'zh' ? `${n} 間` : `${n} ${n === 1 ? one : many}`);
const joinNames = (cards: LandingBranchCard[], loc: Locale) =>
  cards.map((c) => c.name[loc] || c.name.zh).join(loc === 'zh' ? '、' : ', ');

export interface LandingStats {
  count: number;
  minPerHead: number;
  minPerHeadWeekend: number;
  minGuests: number;
  minHours: number;
  capacity: { min: number; max: number };
  /** Facilities every page can mention: the union, most common first. */
  amenities: { zh: string[]; en: string[] };
}

export function landingStats(cards: LandingBranchCard[]): LandingStats {
  const tally = (loc: Locale) => {
    const n = new Map<string, number>();
    for (const c of cards) for (const a of c.amenities[loc]) n.set(a, (n.get(a) || 0) + 1);
    return Array.from(n.entries()).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  };
  return {
    count: cards.length,
    minPerHead: Math.min(...cards.map((c) => c.perHead.weekday)),
    minPerHeadWeekend: Math.min(...cards.map((c) => c.perHead.weekend)),
    minGuests: Math.min(...cards.map((c) => c.minGuests)),
    minHours: Math.min(...cards.map((c) => c.minHours)),
    capacity: { min: Math.min(...cards.map((c) => c.capacity.min)), max: Math.max(...cards.map((c) => c.capacity.max)) },
    amenities: { zh: tally('zh'), en: tally('en') },
  };
}

export function landingH1(def: LandingDef, loc: Locale): string {
  return `${def.name[loc]} Party Room`;
}

export function defaultTitle(def: LandingDef, cards: LandingBranchCard[]): Bilingual {
  const s = landingStats(cards);
  return {
    zh: `${def.name.zh} Party Room｜全自助派對場地 每位 ${hk(s.minPerHead)} 起 — SPACO`,
    en: `${def.name.en} Party Room | Self-Service Venue from ${hk(s.minPerHead)}/head — SPACO`,
  };
}

export function defaultDescription(def: LandingDef, cards: LandingBranchCard[]): Bilingual {
  const s = landingStats(cards);
  const top = (loc: Locale) => s.amenities[loc].slice(0, 4).join(loc === 'zh' ? '、' : ', ');
  return {
    zh: `SPACO ${def.name.zh} Party Room：${count(s.count, 'zh', '', '')}全自助派對場地（${joinNames(cards, 'zh')}），容納 ${s.capacity.min}–${s.capacity.max} 人，平日每位 ${hk(s.minPerHead)} 起。設有${top('zh')}等設施，即時網上預訂。`,
    en: `SPACO ${def.name.en} party rooms: ${count(s.count, 'en', 'self-service venue', 'self-service venues')} (${joinNames(cards, 'en')}) for ${s.capacity.min}–${s.capacity.max} guests, from ${hk(s.minPerHead)}/head on weekdays. ${top('en')} and more — book online instantly.`,
  };
}

/** The opening paragraph. Says what is true of THIS page's branches —
 *  which ones, how many people, the lowest rate, the smallest booking —
 *  so no two pages read the same. SEO 管理 can replace it (`intro`). */
export function defaultIntro(def: LandingDef, cards: LandingBranchCard[]): Bilingual {
  const s = landingStats(cards);
  const names = { zh: joinNames(cards, 'zh'), en: joinNames(cards, 'en') };
  const fac = { zh: s.amenities.zh.slice(0, 5).join('、'), en: s.amenities.en.slice(0, 5).join(', ') };
  const where = def.district
    ? { zh: `喺${def.district.name.zh}`, en: `in ${def.district.name.en}` }
    : { zh: '喺港島同九龍', en: 'across Hong Kong Island and Kowloon' };
  const zhCore = `SPACO ${where.zh}有 ${s.count} 間全自助 Party Room（${names.zh}），可容納 ${s.capacity.min}–${s.capacity.max} 人，平日每位 ${hk(s.minPerHead)} 起、週末 ${hk(s.minPerHeadWeekend)} 起，最少 ${s.minGuests} 人、${s.minHours} 小時起。`;
  const enCore = `SPACO has ${s.count} self-service party ${s.count === 1 ? 'room' : 'rooms'} ${where.en} (${names.en}) for ${s.capacity.min}–${s.capacity.max} guests, from ${hk(s.minPerHead)}/head on weekdays and ${hk(s.minPerHeadWeekend)}/head at weekends, with a minimum of ${s.minGuests} guests and ${s.minHours} hours.`;
  switch (def.kind) {
    case 'facility':
    case 'district-facility': {
      const f = def.facility!;
      return {
        zh: `${zhCore}每間都有${f.name.zh}設施，另有${fac.zh}。密碼開門自助入場，自攜食物飲品都得。`,
        en: `${enCore} Every one has ${f.name.en.toLowerCase()} facilities, plus ${fac.en}. Self check-in with a door code; bring your own food and drinks.`,
      };
    }
    case 'capacity': {
      const n = def.capacity!.people;
      return {
        zh: `${n} 人搞派對，SPACO 有 ${s.count} 間 Party Room 啱用（${names.zh}）：每間都有空間正好容納 ${n} 人，唔會太逼亦唔會空蕩蕩。平日每位 ${hk(s.minPerHead)} 起、週末 ${hk(s.minPerHeadWeekend)} 起，設有${fac.zh}等設施，密碼開門自助入場。`,
        en: `Hosting ${n} people? ${s.count} SPACO party ${s.count === 1 ? 'room fits' : 'rooms fit'} the bill (${names.en}): each has a space sized for ${n} guests — not cramped, not empty. From ${hk(s.minPerHead)}/head on weekdays and ${hk(s.minPerHeadWeekend)}/head at weekends, with ${fac.en}. Self check-in with a door code.`,
      };
    }
    default:
      return {
        zh: `${zhCore}設有${fac.zh}等設施，密碼開門自助入場，自攜食物飲品都得。`,
        en: `${enCore} Facilities include ${fac.en}. Self check-in with a door code; bring your own food and drinks.`,
      };
  }
}

export interface LandingFaq {
  id: string;
  zh: { q: string; a: string };
  en: { q: string; a: string };
}

/** Three to five questions people type after the keyword, answered with
 *  this page's own numbers. Rendered on the page and as FAQPage JSON-LD. */
export function landingFaq(def: LandingDef, cards: LandingBranchCard[]): LandingFaq[] {
  const s = landingStats(cards);
  const subject = def.name;
  const names = { zh: joinNames(cards, 'zh'), en: joinNames(cards, 'en') };
  const out: LandingFaq[] = [];

  out.push({
    id: 'price',
    zh: { q: `${subject.zh} Party Room 幾錢？`, a: `SPACO ${subject.zh} Party Room 以每位每小時計：平日每位 ${hk(s.minPerHead)} 起、週末及公眾假期 ${hk(s.minPerHeadWeekend)} 起，最少 ${s.minGuests} 人、${s.minHours} 小時起。每間分店嘅價錢同最低人數可能唔同，撳入分店頁睇清楚。` },
    en: { q: `How much is a ${subject.en.toLowerCase()} party room?`, a: `SPACO ${subject.en} party rooms are priced per head per hour: from ${hk(s.minPerHead)}/head on weekdays and ${hk(s.minPerHeadWeekend)}/head at weekends and public holidays, with a minimum of ${s.minGuests} guests and ${s.minHours} hours. Rates and minimums vary by branch — open each branch page for details.` },
  });

  if (def.kind === 'district' || def.kind === 'district-facility') {
    out.push({
      id: 'which',
      zh: { q: `${subject.zh} 有邊幾間 SPACO Party Room？`, a: `${s.count} 間：${names.zh}。合共可容納 ${s.capacity.min}–${s.capacity.max} 人。` },
      en: { q: `Which SPACO party rooms are there in ${def.district!.name.en}?`, a: `${s.count}: ${names.en}. Together they take ${s.capacity.min}–${s.capacity.max} guests.` },
    });
  }

  if (def.kind === 'capacity') {
    const n = def.capacity!.people;
    out.push({
      id: 'which',
      zh: { q: `${n} 人 Party Room 邊間最啱？`, a: `呢 ${s.count} 間都有空間容納 ${n} 人：${names.zh}。人數接近下限揀細啲嘅房會舒服啲，接近上限就揀大房或者全層。` },
      en: { q: `Which party room is best for ${n} people?`, a: `All ${s.count} have a space sized for ${n}: ${names.en}. Close to a room's minimum, pick the smaller space; close to the maximum, take the larger room or the whole floor.` },
    });
  }

  if (def.facility) {
    const f = def.facility;
    const facilityNote: Record<string, Bilingual> = {
      bbq: { zh: '可以租用 BBQ 爐自攜食材，或者直接揀我哋嘅 BBQ 套餐（食材、炭、爐具一應俱全）。', en: 'Rent a grill and bring your own food, or pick one of our BBQ packages with food, charcoal and gear included.' },
      hotpot: { zh: '場地提供電磁爐同煲，可以自攜火鍋料，或者選購火鍋套餐（連湯底）。', en: 'Induction hobs and pots are provided; bring your own ingredients or order a hotpot package with soup base.' },
      'pool-table': { zh: '桌球枱已包喺場租入面，唔使另外收費。', en: 'The pool table is included in the venue rate at no extra charge.' },
      mahjong: { zh: '麻雀枱已包喺場租入面，唔使另外收費。', en: 'Mahjong tables are included in the venue rate at no extra charge.' },
      'private-kitchen': { zh: '獨立廚房可以自己煮食，適合想親手整嘢食嘅聚會。', en: 'The private kitchen lets you cook on site — ideal for gatherings where you want to prepare food yourself.' },
    };
    out.push({
      id: 'facility',
      zh: { q: `${subject.zh} Party Room 嘅${f.name.zh}點樣收費？`, a: facilityNote[f.slug]?.zh || `${f.name.zh}設施詳情請睇分店頁。` },
      en: { q: `How does ${f.name.en.toLowerCase()} work at a ${subject.en.toLowerCase()} party room?`, a: facilityNote[f.slug]?.en || `See the branch page for ${f.name.en.toLowerCase()} details.` },
    });
  }

  out.push({
    id: 'byo',
    zh: { q: '可唔可以自攜食物同飲品？', a: '可以。所有 SPACO 分店都歡迎自攜食物同飲品（BBQ 需租用爐具）。部分分店已包無酒精飲品任飲，分店頁會註明。' },
    en: { q: 'Can we bring our own food and drinks?', a: 'Yes. Every SPACO branch welcomes your own food and drinks (BBQ requires a grill rental). Some branches include unlimited soft drinks — the branch page says so.' },
  });

  out.push({
    id: 'book',
    zh: { q: `點樣預訂 ${subject.zh} Party Room？`, a: '揀好分店、日期、時間同人數，網上即時預訂，付款後會收到確認電郵；活動當日會以電郵收到大門密碼，自助入場。' },
    en: { q: `How do I book a ${subject.en.toLowerCase()} party room?`, a: 'Pick a branch, date, time and headcount and book online instantly. You get a confirmation email on payment, and the door code by email on the day for self check-in.' },
  });

  return out;
}

// ────────────────────────────────────────────────────────────
// Related pages (internal links)
// ────────────────────────────────────────────────────────────

export interface RelatedLink { slug: string; name: Bilingual; kind: LandingKind }

const toLink = (d: LandingDef): RelatedLink => ({ slug: d.slug, name: d.name, kind: d.kind });

/** Pages worth linking from this one: the parents of a cross page, the
 *  cross pages under a district or facility, and the siblings of the
 *  same kind. Only live pages. */
export function relatedLanding(def: LandingDef, live: LandingDef[]): RelatedLink[] {
  const others = live.filter((d) => d.slug !== def.slug);
  const picks: LandingDef[] = [];
  if (def.kind === 'district-facility') {
    picks.push(...others.filter((d) => d.kind === 'district' && d.district?.slug === def.district?.slug));
    picks.push(...others.filter((d) => d.kind === 'facility' && d.facility?.slug === def.facility?.slug));
    picks.push(...others.filter((d) => d.kind === 'district-facility' && d.district?.slug === def.district?.slug));
  } else if (def.kind === 'district') {
    picks.push(...others.filter((d) => d.kind === 'district-facility' && d.district?.slug === def.district?.slug));
    picks.push(...others.filter((d) => d.kind === 'district'));
  } else if (def.kind === 'facility') {
    picks.push(...others.filter((d) => d.kind === 'district-facility' && d.facility?.slug === def.facility?.slug));
    picks.push(...others.filter((d) => d.kind === 'facility'));
  } else {
    picks.push(...others.filter((d) => d.kind === 'capacity'));
    picks.push(...others.filter((d) => d.kind === 'district'));
  }
  const seen = new Set<string>();
  return picks.filter((d) => (seen.has(d.slug) ? false : (seen.add(d.slug), true))).map(toLink);
}
