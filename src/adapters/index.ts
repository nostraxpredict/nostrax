import type { CategoryAdapter, AdapterOutput } from './types.js';
import { cryptoAdapter } from './crypto.js';
import { nbaAdapter, nflAdapter } from './nba.js';
import { soccerAdapter } from './soccer.js';
import { politicsAdapter } from './politics.js';
import { polyGameAdapter } from './polygame.js';
import type { ProviderCategory } from '../provider/schemas.js';

export const ADAPTERS: readonly CategoryAdapter[] = [
  cryptoAdapter,
  nbaAdapter,
  nflAdapter,
  soccerAdapter,
  politicsAdapter,
  polyGameAdapter,
];

export function normalizeCategory(cat: ProviderCategory): AdapterOutput {
  const a = ADAPTERS.find((x) => x.supports(cat));
  if (!a)
    return {
      specs: [],
      rejected: [
        {
          providerMarketId: String(cat.id),
          providerCategorySlug: cat.slug,
          reason: `no adapter for variant '${cat.marketVariant}'`,
        },
      ],
    };
  return a.normalize(cat);
}
export { cryptoAdapter, nbaAdapter, nflAdapter, soccerAdapter, politicsAdapter, polyGameAdapter };
