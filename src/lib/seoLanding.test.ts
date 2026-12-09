// Programmatic SEO landing pages (Heidi 2026-12-10): /party-room/<slug>,
// every page built from the venue registry. These pin the matching rules
// (which branch lands on which page), the card numbers and the copy so a
// registry edit never silently produces a wrong price or an empty page.

import { describe, it, expect } from 'vitest';
import {
  allLandingDefs, liveLandingDefs, findLandingDef, landingCards, landingStats,
  defaultTitle, defaultDescription, defaultIntro, landingFaq, relatedLanding,
  landingSeoId, streetOnly, DISTRICTS, FACILITIES, CAPACITIES,
} from './seoLanding';
import type { Venue } from '@/types';

const room = (over: Partial<Venue> & Pick<Venue, 'id' | 'slug'>): Venue => ({
  name: { zh: over.id, en: over.id }, subtitle: { zh: '', en: '' }, description: { zh: '', en: '' },
  address: { zh: '', en: '' }, branch: '', capacity: { min: 6, max: 40 }, size: '', vibes: [], amenities: [],
  images: [], pricing: { weekday: { perHead: 50 }, weekend: { perHead: 58 } },
  minHours: { weekday: 4, weekend: 4 }, minGuests: { weekday: 6, weekend: 8 }, active: true, ...over,
});

// The registry as it stood on 2026-12-10 (trimmed to what the pages read).
const hart = (id: string, label: string, over: Partial<Venue>) => room({
  id, slug: id, branchKey: 'tsthart', sortOrder: 99,
  name: { zh: `尖沙咀 HART 店 ${label}`, en: `TST HART ${label}` },
  branchName: { zh: '尖沙咀 HART ', en: 'TST HART' }, roomLabel: { zh: `Hart ${label}`, en: `Hart ${label}` },
  address: { zh: '尖沙咀赫德道 12 - 15 號', en: '12-15 Hart Avenue, Tsim Sha Tsui' }, ...over,
});
const registry: Venue[] = [
  room({
    id: 'cwb', slug: 'causeway-bay', branchKey: 'cwb', sortOrder: 1, name: { zh: '銅鑼灣店', en: 'Causeway Bay' },
    address: { zh: '銅鑼灣禮頓道26號凱基商業大廈5樓全層', en: '5/F (Whole Floor), KGI Commercial Building, 26 Leighton Road, Causeway Bay' },
    capacity: { min: 15, max: 70 }, size: '1600呎（室內）＋250呎（露台）',
    amenities: ['bbq', 'hotpot', 'mahjong'], amenitiesText: { zh: '戶外 BBQ、火鍋、麻將、Poker枱、Switch、桌球、桌遊、波波池、音響連無線咪' },
    bbqAvailable: true, minHours: { weekday: 5, weekend: 5 }, minGuests: { weekday: 15, weekend: 20 },
    images: ['https://img.test/cwb-1.jpg'],
    description: { zh: '銅鑼灣核心地段旗艦空間。', en: 'Flagship space in the heart of Causeway Bay.' },
  }),
  room({
    id: 'wanchai', slug: 'wan-chai', branchKey: 'wanchai', sortOrder: 2, name: { zh: '灣仔店', en: 'Wan Chai' },
    address: { zh: '灣仔吉安街一號B2地鋪', en: 'Shop B2, G/F, 1 Kat On Street, Wan Chai' },
    capacity: { min: 6, max: 35 }, amenities: ['mahjong'], amenitiesText: { zh: '麻將、Poker枱、Switch、桌遊' },
    bbqAvailable: false, minHours: { weekday: 4, weekend: 4 }, minGuests: { weekday: 6, weekend: 8 },
  }),
  room({
    id: 'tst', slug: 'tsim-sha-tsui', branchKey: 'tst', sortOrder: 3, name: { zh: '尖沙咀店', en: 'Tsim Sha Tsui' },
    branchName: { zh: '尖沙咀店', en: 'Tsim Sha Tsui' },
    address: { zh: '尖沙咀寶勒巷22-24號雲龍商業大廈17樓A1室', en: 'Unit A1, 17/F, Wan Loong Commercial Building, 22-24 Prat Avenue, Tsim Sha Tsui' },
    capacity: { min: 8, max: 70 }, amenities: ['bbq', 'pool-table', 'mahjong'], bbqAvailable: true, drinksIncluded: true,
    minHours: { weekday: 5, weekend: 5 }, minGuests: { weekday: 8, weekend: 12 },
    images: ['https://img.test/tst-main.jpg'],
  }),
  hart('hart-ab', 'Room A+B（全場）', { capacity: { min: 20, max: 90 }, amenities: ['bbq', 'pool-table', 'hotpot', 'mahjong'], bbqAvailable: true, images: [], minGuests: { weekday: 20, weekend: 25 }, minHours: { weekday: 5, weekend: 5 } }),
  hart('hart-b', 'Room B', { capacity: { min: 15, max: 60 }, amenities: ['bbq', 'pool-table', 'hotpot', 'mahjong'], bbqAvailable: true, images: ['https://img.test/hart-b.jpg'], minGuests: { weekday: 15, weekend: 20 }, minHours: { weekday: 5, weekend: 5 } }),
  hart('hart-a', 'Room A', { capacity: { min: 6, max: 25 }, amenities: ['mahjong', 'hotpot'], bbqAvailable: false, images: ['https://img.test/hart-a.jpg'], minHours: { weekday: 5, weekend: 5 } }),
  room({
    id: 'sw-a', slug: 'sheung-wan-a', branchKey: 'sheung-wan', sortOrder: 4, name: { zh: '上環海景旗艦店 - Room A', en: 'Sheung Wan - Room A' },
    branchName: { zh: '上環海景旗艦店', en: 'Sheung Wan Flagship' }, roomLabel: { zh: 'Room A', en: 'Room A' },
    address: { zh: '上環干諾道西70-72號金祐大廈22樓', en: '22/F, Kam Yau Building, 70-72 Connaught Road West, Sheung Wan' },
    capacity: { min: 6, max: 35 }, amenities: ['bbq', 'mahjong'], bbqAvailable: true, minHours: { weekday: 5, weekend: 5 },
  }),
  room({
    id: 'sw-ab', slug: 'sheung-wan-ab', branchKey: 'sheung-wan', sortOrder: 4, name: { zh: '上環海景旗艦店 - 全層 A+B', en: 'Sheung Wan - Full Floor (A+B)' },
    branchName: { zh: '上環海景旗艦店', en: 'Sheung Wan Flagship' }, roomLabel: { zh: '全層 A+B', en: 'Full Floor (A+B)' },
    address: { zh: '上環干諾道西70-72號金祐大廈22樓', en: '22/F, Kam Yau Building, 70-72 Connaught Road West, Sheung Wan' },
    capacity: { min: 25, max: 100 }, amenities: ['bbq', 'pool-table', 'hotpot', 'mahjong', 'private-kitchen'], bbqAvailable: true,
    minHours: { weekday: 5, weekend: 5 }, minGuests: { weekday: 25, weekend: 35 }, images: ['https://img.test/sw-ab.jpg'],
  }),
  room({
    id: 'sw21-main', slug: 'sheung-wan-golden-club', branchKey: 'sheung-wan-21', sortOrder: 5,
    name: { zh: '上環 Golden Club（21樓海景旗艦店）', en: 'Sheung Wan Golden Club' },
    branchName: { zh: '上環 Golden Club (21樓)', en: 'Sheung Wan Golden Club (21/F)' },
    address: { zh: '上環干諾道西70-72號金祐商業大廈21樓全層', en: '21/F, Kam Yau Building, 70-72 Connaught Road West, Sheung Wan' },
    capacity: { min: 20, max: 90 }, amenities: ['pool-table', 'mahjong', 'hotpot'], amenitiesText: { zh: '專屬舞台、唱K、韓燒' },
    bbqAvailable: true, pricing: { weekday: { perHead: 50 }, weekend: { perHead: 55 } },
    minHours: { weekday: 5, weekend: 5 }, minGuests: { weekday: 20, weekend: 25 },
  }),
  // 落架 — must never appear anywhere.
  room({ id: 'old', slug: 'old', branchKey: 'old', active: false, name: { zh: '銅鑼灣舊店', en: 'CWB old' }, amenities: ['bbq'] }),
];

const def = (slug: string) => findLandingDef(slug)!;
const cards = (slug: string) => landingCards(registry, def(slug));
const keys = (slug: string) => cards(slug).map((c) => c.key);

describe('page definitions', () => {
  it('builds district, facility, capacity and district×facility pages with stable slugs', () => {
    const defs = allLandingDefs();
    expect(defs.length).toBe(DISTRICTS.length + FACILITIES.length + CAPACITIES.length + DISTRICTS.length * FACILITIES.length);
    expect(def('causeway-bay').kind).toBe('district');
    expect(def('bbq').kind).toBe('facility');
    expect(def('20-people').kind).toBe('capacity');
    expect(def('causeway-bay-bbq')).toMatchObject({ kind: 'district-facility', name: { zh: '銅鑼灣 BBQ', en: 'Causeway Bay BBQ' } });
    expect(findLandingDef('nope')).toBeUndefined();
  });

  it('the 尖沙咀 page keeps the ad page\'s SEO 管理 entry; every other page has its own', () => {
    expect(landingSeoId('tsim-sha-tsui')).toBe('landing-tst');
    expect(landingSeoId('causeway-bay-bbq')).toBe('landing-causeway-bay-bbq');
    expect(def('tsim-sha-tsui').seoId).toBe('landing-tst');
  });

  it('only pages with at least one branch are live (no thin pages)', () => {
    const live = liveLandingDefs(registry).map((d) => d.slug);
    expect(live).toContain('causeway-bay');
    expect(live).toContain('wan-chai-mahjong');
    // 灣仔 has no BBQ / pool table / kitchen → those crosses do not exist.
    expect(live).not.toContain('wan-chai-bbq');
    expect(live).not.toContain('wan-chai-pool-table');
    expect(live).not.toContain('wan-chai-private-kitchen');
    // 獨立廚房 only in 上環.
    expect(live.filter((s) => s.endsWith('-private-kitchen'))).toEqual(['sheung-wan-private-kitchen']);
  });
});

describe('district pages', () => {
  it('list the branches in the district by name or address, in site order (HART sortOrder 99 is last)', () => {
    expect(keys('causeway-bay')).toEqual(['cwb']);
    expect(keys('tsim-sha-tsui')).toEqual(['tst', 'tsthart']);
    expect(keys('sheung-wan')).toEqual(['sheung-wan', 'sheung-wan-21']);
  });

  it('never show a 落架 branch', () => {
    expect(keys('causeway-bay')).not.toContain('old');
    expect(keys('bbq')).not.toContain('old');
  });
});

describe('facility pages', () => {
  it('BBQ: ticked, typed or flagged — but a BBQ flag switched off wins', () => {
    expect(keys('bbq')).toEqual(['cwb', 'tst', 'sheung-wan', 'sheung-wan-21', 'tsthart']);
    expect(keys('bbq')).not.toContain('wanchai');
  });

  it('桌球 counts the free-text 設施 list too (銅鑼灣 types 桌球 without ticking it)', () => {
    expect(keys('pool-table')).toContain('cwb');
    expect(keys('pool-table')).not.toContain('wanchai');
  });

  it('打邊爐 and 麻雀 and 獨立廚房', () => {
    expect(keys('hotpot')).toEqual(['cwb', 'sheung-wan', 'sheung-wan-21', 'tsthart']);
    expect(keys('mahjong').length).toBe(6);
    expect(keys('private-kitchen')).toEqual(['sheung-wan']);
  });

  it('district × facility narrows to both', () => {
    expect(keys('tsim-sha-tsui-hotpot')).toEqual(['tsthart']);
    expect(keys('sheung-wan-bbq')).toEqual(['sheung-wan', 'sheung-wan-21']);
    expect(keys('wan-chai-bbq')).toEqual([]);
  });
});

describe('capacity pages', () => {
  it('a branch fits N people only when one of its spaces takes exactly N', () => {
    // 10 people: 銅鑼灣 min 15 is out; HART Room A (6–25) and 上環 Room A (6–35) are in; Golden Club min 20 out.
    expect(keys('10-people')).toEqual(['wanchai', 'tst', 'sheung-wan', 'tsthart']);
    // 70 people: 灣仔 max 35 out; HART A+B (20–90), 上環 全層 (25–100), Golden Club (20–90) in.
    expect(keys('70-people')).toEqual(['cwb', 'tst', 'sheung-wan', 'sheung-wan-21', 'tsthart']);
    expect(keys('50-people')).not.toContain('wanchai');
  });
});

describe('branch cards', () => {
  it('single-space branch: photo, street-only address, price, minimums, facilities (ticked + typed)', () => {
    const [cwb] = cards('causeway-bay');
    expect(cwb).toMatchObject({
      slug: 'causeway-bay', bookSlug: 'causeway-bay', image: 'https://img.test/cwb-1.jpg',
      size: '1600呎（室內）＋250呎（露台）', capacity: { min: 15, max: 70 },
      perHead: { weekday: 50, weekend: 58 }, minGuests: 15, minHours: 5, drinksIncluded: false,
      address: { zh: '銅鑼灣禮頓道26號', en: '26 Leighton Road, Causeway Bay' },
      intro: { zh: '銅鑼灣核心地段旗艦空間。', en: 'Flagship space in the heart of Causeway Bay.' },
      rooms: [],
    });
    expect(cwb.amenities.zh.slice(0, 3)).toEqual(['戶外 BBQ', '火鍋', '麻將']);
    expect(cwb.amenities.zh).toContain('桌球');
    expect(new Set(cwb.amenities.zh).size).toBe(cwb.amenities.zh.length);
  });

  it('multi-room branch: whole-floor numbers, lowest rate and smallest minimum across rooms, biggest room with a photo, booking goes to the biggest room', () => {
    const [, hartCard] = cards('tsim-sha-tsui');
    expect(hartCard).toMatchObject({
      slug: 'tsthart', bookSlug: 'hart-ab', image: 'https://img.test/hart-b.jpg',
      capacity: { min: 6, max: 90 }, minGuests: 6, minHours: 5, drinksIncluded: false,
      address: { zh: '尖沙咀赫德道 12 - 15 號', en: '12-15 Hart Avenue, Tsim Sha Tsui' },
    });
    expect(hartCard.rooms.map((r) => [r.label.zh, r.combined])).toEqual([
      ['Hart Room A', false], ['Hart Room B', false], ['Hart Room A+B（全場）', true],
    ]);
  });

  it('Golden Club: lower weekend rate shows as the page minimum', () => {
    const s = landingStats(cards('sheung-wan'));
    expect(s).toMatchObject({ count: 2, minPerHead: 50, minPerHeadWeekend: 55, minGuests: 6, minHours: 5, capacity: { min: 6, max: 100 } });
  });
});

describe('copy', () => {
  it('title and description carry the subject, the lowest rate and the branch names', () => {
    const d = def('causeway-bay-bbq');
    const c = cards('causeway-bay-bbq');
    expect(defaultTitle(d, c).zh).toBe('銅鑼灣 BBQ Party Room｜全自助派對場地 每位 HK$50 起 — SPACO');
    expect(defaultTitle(d, c).en).toContain('Causeway Bay BBQ Party Room');
    expect(defaultDescription(d, c).zh).toContain('銅鑼灣店');
    expect(defaultDescription(d, c).zh).toContain('15–70 人');
    expect(defaultDescription(d, c).en).toContain('from HK$50/head');
  });

  it('intro differs by page: district names the place, capacity names the headcount, facility names the facility', () => {
    expect(defaultIntro(def('tsim-sha-tsui'), cards('tsim-sha-tsui')).zh).toContain('喺尖沙咀有 2 間全自助 Party Room（尖沙咀店、尖沙咀 HART）');
    expect(defaultIntro(def('20-people'), cards('20-people')).zh).toMatch(/^20 人搞派對/);
    expect(defaultIntro(def('hotpot'), cards('hotpot')).zh).toContain('每間都有打邊爐設施');
    expect(defaultIntro(def('hotpot'), cards('hotpot')).en).toContain('hotpot facilities');
  });

  it('FAQ answers with the page\'s own numbers and as FAQPage-ready pairs', () => {
    const faq = landingFaq(def('wan-chai'), cards('wan-chai'));
    expect(faq.map((f) => f.id)).toEqual(['price', 'which', 'byo', 'book']);
    expect(faq[0].zh.a).toContain('平日每位 HK$50 起');
    expect(faq[0].zh.a).toContain('最少 6 人、4 小時起');
    expect(faq[1].zh.a).toBe('1 間：灣仔店。合共可容納 6–35 人。');
    const bbq = landingFaq(def('bbq'), cards('bbq'));
    expect(bbq.map((f) => f.id)).toEqual(['price', 'facility', 'byo', 'book']);
    const cap = landingFaq(def('30-people'), cards('30-people'));
    expect(cap[1].zh.q).toBe('30 人 Party Room 邊間最啱？');
  });
});

describe('related pages', () => {
  const live = liveLandingDefs(registry);
  it('a cross page links its district, its facility, then the district\'s other facilities', () => {
    const rel = relatedLanding(def('sheung-wan-bbq'), live).map((r) => r.slug);
    expect(rel.slice(0, 2)).toEqual(['sheung-wan', 'bbq']);
    expect(rel).toContain('sheung-wan-private-kitchen');
    expect(rel).not.toContain('sheung-wan-bbq');
    expect(rel).not.toContain('wan-chai-bbq');
  });
  it('a district page links its facility crosses then the other districts', () => {
    const rel = relatedLanding(def('wan-chai'), live).map((r) => r.slug);
    expect(rel[0]).toBe('wan-chai-mahjong');
    expect(rel).toContain('causeway-bay');
    expect(rel).not.toContain('wan-chai');
  });
  it('a capacity page links the other sizes then the districts', () => {
    const rel = relatedLanding(def('20-people'), live).map((r) => r.slug);
    expect(rel.slice(0, 4)).toEqual(['10-people', '30-people', '50-people', '70-people']);
  });
});

describe('streetOnly', () => {
  it('keeps the street and number, drops building / floor / unit', () => {
    expect(streetOnly('尖沙咀寶勒巷22-24號雲龍商業大廈17樓A1室', 'zh')).toBe('尖沙咀寶勒巷22-24號');
    expect(streetOnly('Unit A1, 17/F, Wan Loong Commercial Building, 22-24 Prat Avenue, Tsim Sha Tsui', 'en')).toBe('22-24 Prat Avenue, Tsim Sha Tsui');
    expect(streetOnly('', 'zh')).toBe('');
  });
});
