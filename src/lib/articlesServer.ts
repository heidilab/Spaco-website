// Published articles for server components that are not the article page
// itself: the /party-room/ pages (相關文章, use-case redirects), the hub and
// llms.txt. Admin SDK, one query, cached a minute; [] when Firestore
// cannot be read so those pages still render.
import { adminDb } from './firebaseAdmin';
import type { Article } from '@/types';
import type { ArticleSummary } from './seoUseCase';

const TTL_MS = 60_000;
let cache: { at: number; list: ArticleSummary[] } | null = null;

function iso(v: unknown): string | null {
  const t = v as { toDate?: () => Date; seconds?: number } | undefined;
  const d = t?.toDate?.() ?? (typeof t?.seconds === 'number' ? new Date(t.seconds * 1000) : undefined);
  return d ? d.toISOString() : null;
}

export async function listPublishedArticleSummaries(): Promise<ArticleSummary[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.list;
  try {
    const snap = await adminDb.collection('articles').where('status', '==', 'published').get();
    const list: ArticleSummary[] = snap.docs.map((d) => {
      const a = d.data() as Omit<Article, 'id'>;
      return {
        slug: a.slug,
        title: { zh: a.title?.zh || '', en: a.title?.en || a.title?.zh || '' },
        excerpt: { zh: a.excerpt?.zh || '', en: a.excerpt?.en || a.excerpt?.zh || '' },
        heroImage: a.heroImage || null,
        tags: a.tags || [],
        publishedAt: iso(a.publishedAt) || iso(a.updatedAt),
      };
    }).filter((a) => !!a.slug);
    cache = { at: Date.now(), list };
    return list;
  } catch {
    return cache?.list || [];
  }
}
