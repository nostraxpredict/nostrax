import { z } from 'zod';

/**
 * Provider payload schemas. Only fields we depend on are required; unknown fields pass through so a
 * provider adding fields does not break ingestion, while a missing/renamed required field fails closed.
 */
const Outcome = z.looseObject({
  name: z.string(),
  indexSet: z.number().int(),
  onChainId: z.string().nullish(),
  status: z.string().nullish(),
  settlementStatus: z.string().nullish(),
  payoutPerShare: z.number().nullish(),
  variantData: z.looseObject({}).nullish(),
});

export const ProviderMarket = z.looseObject({
  id: z.number().int(),
  title: z.string(),
  question: z.string(),
  description: z.string().nullish(),
  marketType: z.string().nullish(),
  marketVariant: z.string().nullish(),
  status: z.string(),
  tradingStatus: z.string().nullish(),
  conditionId: z.string(),
  oracleQuestionId: z.string().nullish(),
  decimalPrecision: z.number().int().nullish(),
  feeRateBps: z.number().nullish(),
  resolvedAt: z.string().nullish(),
  categorySlug: z.string().nullish(),
  outcomes: z.array(Outcome).min(2),
});
export type ProviderMarket = z.infer<typeof ProviderMarket>;

export const ProviderCategory = z.looseObject({
  id: z.number().int(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  status: z.string(),
  marketVariant: z.string(),
  resolutionProvider: z.string().nullish(),
  seriesSlug: z.string().nullish(),
  startsAt: z.string(),
  endsAt: z.string(),
  publishedAt: z.string().nullish(),
  createdAt: z.string().nullish(),
  isNegRisk: z.boolean().nullish(),
  variantData: z.looseObject({}).nullish(),
  variantDetails: z.looseObject({}).nullish(),
  tags: z.array(z.looseObject({ id: z.string(), name: z.string() })).nullish(),
  markets: z.array(ProviderMarket),
});
export type ProviderCategory = z.infer<typeof ProviderCategory>;

export const CategoryPage = z.looseObject({
  cursor: z.string().nullish(),
  data: z.array(z.unknown()),
});
