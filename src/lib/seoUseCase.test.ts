// Use-case landing pages (Phase 2, Heidi 2026-12-10): which article tag
// attaches what, which branches each use case lists, and what the
// /party-room/ pages show under 相關文章.

import { describe, it, expect } from 'vitest';
import {
  USE_CASES, findUseCase, landingTagsOf, articleAttachment, useCaseCards, attachmentCards,
  useCaseArticle, liveUseCases, relatedArticles, type ArticleSummary,
} from './seoUseCase';
import { findLandingDef } from './seoLanding';
import type { Venue } from '@/types';

const room = (over: Partial<Venue> & Pick<Venue, 'id' | 'slug'>): Venue => ({
  name: { zh: over.id, en: over.id }, subtitle: { zh: '', en: '' }, description: { zh: '', en: '' },
  address: { zh: '', en: '' }, branch: '', capacity: { min: 6, max: 40 }, size: '', vibes: [], amenities: [],
  images: [], pricing: { weekday: { perHead: 50 }, weekend: { perHead: 58 } },
  minHours: { weekday: 4, weekend: 4 }, minGuests: { weekday: 6, weekend: 8 }, active: true, ...over,
});

const venues: Venue[] = [
  room({ id: 'cwb', slug: 'causeway-bay', branchKey: 'cwb', sortOrder: 1, name: { zh: '銅鑼灣店', en: 'Causeway Bay' },
    address: { zh: '銅鑼灣禮頓道26號', en: '26 Leighton Road, Causeway Bay' },
    capacity: { min: 15, max: 70 }, vibes: ['corporate', 'poker'], amenities: ['bbq'], bbqAvailable: true }),
  room({ id: 'wanchai', slug: 'wan-chai', branchKey: 'wanchai', sortOrder: 2, name: { zh: '灣仔店', en: 'Wan Chai' },
    address: { zh: '灣仔吉安街一號', en: '1 Kat On Street, Wan Chai' },
    capacity: { min: 6, max: 35 }, vibes: ['chill'], amenitiesText: { zh: '麻將、Poker枱', en: 'Mahjong, Poker table' } }),
  room({ id: 'tst', slug: 'tsim-sha-tsui', branchKey: 'tst', sortOrder: 3, name: { zh: '尖沙咀店', en: 'Tsim Sha Tsui' },
    address: { zh: '尖沙咀寶勒巷22號', en: '22 Prat Avenue, Tsim Sha Tsui' },
    capacity: { min: 20, max: 70 }, vibes: ['family'] }),
];

const art = (slug: string, tags: string[], publishedAt = '2026-12-01T00:00:00.000Z'): ArticleSummary => ({
  slug, title: { zh: slug, en: slug }, excerpt: { zh: '', en: '' }, heroImage: null, tags, publishedAt,
});

describe('use-case definitions', () => {
  it('has the six use cases Heidi chose, each with its landing: tag', () => {
    expect(USE_CASES.map((u) => u.slug)).toEqual(['birthday', 'team-building', 'christmas', 'farewell', 'bridal-shower', 'poker-night']);
    for (const u of USE_CASES) expect(u.tag).toBe(`landing:${u.slug}`);
  });

  it('every related /party-room/ slug is a real landing page', () => {
    for (const u of USE_CASES) for (const slug of u.related) expect(findLandingDef(slug), `${u.slug} → ${slug}`).toBeTruthy();
  });
});

describe('tags → attachment', () => {
  it('reads landing: tags case-insensitively and ignores the rest', () => {
    expect(landingTagsOf(['生日', 'Landing:birthday', ' landing:bbq ', 'bbq'])).toEqual(['birthday', 'bbq']);
    expect(landingTagsOf(undefined)).toEqual([]);
  });

  it('a use-case tag attaches the use case; a page slug attaches the page', () => {
    expect(articleAttachment(['landing:birthday'])).toMatchObject({ kind: 'use-case', useCase: { slug: 'birthday' } });
    expect(articleAttachment(['landing:bbq'])).toMatchObject({ kind: 'landing', def: { slug: 'bbq' } });
    expect(articleAttachment(['landing:nonsense', 'landing:wan-chai'])).toMatchObject({ kind: 'landing', def: { slug: 'wan-chai' } });
    expect(articleAttachment(['tips'])).toBeUndefined();
  });
});

describe('branches per use case', () => {
  it('birthday / christmas / farewell list every branch', () => {
    for (const slug of ['birthday', 'christmas', 'farewell']) {
      expect(useCaseCards(venues, findUseCase(slug)!).map((c) => c.key)).toEqual(['cwb', 'wanchai', 'tst']);
    }
  });

  it('team building lists branches with the 商業活動 vibe', () => {
    expect(useCaseCards(venues, findUseCase('team-building')!).map((c) => c.key)).toEqual(['cwb']);
  });

  it('poker night lists the poker vibe or a Poker 枱 in the facility text', () => {
    expect(useCaseCards(venues, findUseCase('poker-night')!).map((c) => c.key)).toEqual(['cwb', 'wanchai']);
  });

  it('bridal shower lists branches with a room from 10 or fewer', () => {
    expect(useCaseCards(venues, findUseCase('bridal-shower')!).map((c) => c.key)).toEqual(['wanchai']);
  });

  it('falls back to every branch when the filter matches none', () => {
    const noVibes = venues.map((v) => ({ ...v, vibes: [], amenitiesText: undefined }));
    expect(useCaseCards(noVibes, findUseCase('team-building')!).map((c) => c.key)).toEqual(['cwb', 'wanchai', 'tst']);
  });

  it('a landing-page attachment lists that page\'s branches', () => {
    const a = articleAttachment(['landing:bbq'])!;
    expect(attachmentCards(venues, a).map((c) => c.key)).toEqual(['cwb']);
  });
});

describe('articles', () => {
  const articles = [
    art('bday-old', ['landing:birthday'], '2026-01-01T00:00:00.000Z'),
    art('bday-new', ['landing:birthday', '生日'], '2026-12-01T00:00:00.000Z'),
    art('xmas', ['landing:christmas']),
    art('bbq-guide', ['landing:bbq', 'BBQ'], '2026-11-01T00:00:00.000Z'),
    art('plain', ['tips']),
  ];

  it('a use case redirects to its newest tagged article', () => {
    expect(useCaseArticle(articles, findUseCase('birthday')!)?.slug).toBe('bday-new');
    expect(useCaseArticle(articles, findUseCase('poker-night')!)).toBeUndefined();
  });

  it('only use cases with an article are live', () => {
    expect(liveUseCases(articles).map((x) => x.useCase.slug)).toEqual(['birthday', 'christmas']);
  });

  it('a page lists its own tagged articles first, then one per use case', () => {
    expect(relatedArticles(articles, findLandingDef('bbq')!).map((a) => a.slug)).toEqual(['bbq-guide', 'bday-new', 'xmas']);
    expect(relatedArticles(articles, findLandingDef('wan-chai')!).map((a) => a.slug)).toEqual(['bday-new', 'xmas']);
    expect(relatedArticles(articles, findLandingDef('bbq')!, 1).map((a) => a.slug)).toEqual(['bbq-guide']);
  });
});
