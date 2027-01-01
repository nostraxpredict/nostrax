import { CategoryPage, ProviderCategory } from './schemas.js';
import { RequestScheduler } from './scheduler.js';
import { log, redact } from '../redact.js';

export interface CategoryQuery {
  status?: 'OPEN' | 'RESOLVED';
  tagIds?: string[];
  first?: number;
}

/** Read-only Predict.fun client. Output is schema-validated; invalid items are returned separately, never silently dropped. */
export class PredictClient {
  private cache = new Map<string, { at: number; value: unknown }>();
  constructor(
    private readonly sched: RequestScheduler,
    private readonly now: () => number = Date.now,
  ) {}

  private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttlMs) return hit.value as T;
    const value = await fn();
    this.cache.set(key, { at: this.now(), value });
    return value;
  }

  /** Cached metadata. */
  tags(): Promise<{ id: string; name: string; level: number | null; parentId: string | null }[]> {
    return this.cached('tags', 6 * 3600_000, async () => (await this.sched.get<{ data: any[] }>('/v1/tags')).data);
  }

  series(): Promise<{ slug: string; symbol: string; intervalSeconds: number; marketVariant: string }[]> {
    return this.cached('series', 3600_000, async () => (await this.sched.get<{ data: any[] }>('/v1/series')).data);
  }

  /** Paginates until the cursor is exhausted or maxItems reached. `onPage` lets callers persist the cursor for crash recovery. */
  async paginate(
    path: string,
    opts: {
      maxItems?: number;
      startCursor?: string | null;
      onPage?: (cursor: string | null, items: number) => Promise<void> | void;
    } = {},
  ): Promise<{
    categories: ProviderCategory[];
    invalid: { index: number; error: string }[];
    nextCursor: string | null;
  }> {
    const categories: ProviderCategory[] = [];
    const invalid: { index: number; error: string }[] = [];
    let cursor: string | null = opts.startCursor ?? null;
    const seenCursors = new Set<string>();
    let idx = 0;
    for (;;) {
      const sep = path.includes('?') ? '&' : '?';
      const page = CategoryPage.parse(
        await this.sched.get(path + (cursor ? `${sep}after=${encodeURIComponent(cursor)}` : '')),
      );
      for (const raw of page.data) {
        const p = ProviderCategory.safeParse(raw);
        if (p.success) categories.push(p.data);
        else
          invalid.push({
            index: idx,
            error: redact(
              p.error.issues
                .slice(0, 3)
                .map((i) => `${i.path.join('.')}: ${i.message}`)
                .join('; '),
            ),
          });
        idx++;
      }
      cursor = page.cursor ?? null;
      await opts.onPage?.(cursor, page.data.length);
      if (!cursor || page.data.length === 0) break;
      if (seenCursors.has(cursor)) {
        log('error', 'pagination cursor repeated; stopping');
        break;
      }
      seenCursors.add(cursor);
      if (opts.maxItems && categories.length >= opts.maxItems) break;
    }
    return { categories, invalid, nextCursor: cursor };
  }

  seriesRounds(slug: string, o: { ended?: boolean; first?: number } = {}) {
    const q = new URLSearchParams();
    if (o.ended) q.set('status', 'ENDED');
    if (o.first) q.set('first', String(o.first));
    return this.paginate(`/v1/series/${encodeURIComponent(slug)}/rounds${q.size ? '?' + q : ''}`, {
      maxItems: o.first,
    });
  }

  /** Best offers of a market's first side and when the source last changed them; null where the answer has no usable value. */
  async orderbook(marketId: string): Promise<{ mid: number | null; atMs: number | null }> {
    const d = (
      await this.sched.get<{ data?: { updateTimestampMs?: unknown; bids?: unknown[][]; asks?: unknown[][] } }>(
        `/v1/markets/${encodeURIComponent(marketId)}/orderbook`,
      )
    ).data;
    const ps = (x: unknown[][] | undefined) =>
        Array.isArray(x) ? x.map((l) => Number(l?.[0])).filter((p) => p > 0 && p < 1) : [],
      b = ps(d?.bids),
      a = ps(d?.asks),
      at = Number(d?.updateTimestampMs);
    return { mid: b.length && a.length ? (Math.max(...b) + Math.min(...a)) / 2 : null, atMs: at > 1e12 ? at : null };
  }
  /** Single category by slug (the final-result read used by the resolver). Strictly schema-validated; throws on shape errors. */
  async category(slug: string, tag?: string): Promise<{ cat: ProviderCategory; raw: unknown }> {
    const j = (await this.sched.get<{ data: unknown }>(`/v1/categories/${encodeURIComponent(slug)}`, tag)).data;
    return { cat: ProviderCategory.parse(j), raw: j };
  }

  /** The most traded categories of the last 24 hours, with their volume. Small pages: a game has dozens of markets, and one huge answer would hold up everything else in this program. */
  async trending(tagIds: string[], max = 30): Promise<ProviderCategory[]> {
    const p = new URLSearchParams({
      status: 'OPEN',
      sort: 'VOLUME_24H_DESC',
      includeStats: 'true',
      first: '5',
      tagIds: tagIds.join(','),
    });
    return (await this.paginate(`/v1/categories?${p}`, { maxItems: max })).categories;
  }
  categories(q: CategoryQuery = {}) {
    const p = new URLSearchParams();
    if (q.status) p.set('status', q.status);
    if (q.tagIds?.length) p.set('tagIds', q.tagIds.join(','));
    if (q.first) p.set('first', String(q.first));
    return this.paginate(`/v1/categories${p.size ? '?' + p : ''}`, { maxItems: q.first });
  }
}
