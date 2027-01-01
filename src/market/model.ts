import { z } from 'zod';
import { hashCanonical, sha256Hex } from '../canonical.js';

/** All on-chain/accounting payouts are integers summing to PAYOUT_SCALE (1.000000 collateral unit per complete set). */
export const PAYOUT_SCALE = 1_000_000;

export const CATEGORIES = ['CRYPTO', 'SPORTS', 'CUSTOM', 'POLITICS'] as const;
export const MARKET_TYPES = [
  'CRYPTO_UP_DOWN',
  'SPORTS_MONEYLINE',
  'SPORTS_SPREADS',
  'SPORTS_TOTALS',
  'CUSTOM_BINARY',
  'POLITICS_BINARY',
] as const;
export type MarketType = (typeof MARKET_TYPES)[number];

const isoMs = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'must be canonical UTC ISO-8601 with ms');

export const PayoutVector = z.array(z.number().int().min(0).max(PAYOUT_SCALE)).min(2);

export const OutcomeSpec = z
  .object({
    index: z.number().int().min(0),
    label: z.string().min(1).max(120),
    providerOutcomeId: z.string().optional(),
    ref: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const TimingSpec = z
  .object({
    publishedAt: isoMs.optional(),
    opensAt: isoMs,
    tradingCutoff: isoMs,
    observationStart: isoMs.optional(),
    observationEnd: isoMs.optional(),
    /** If the event has not produced a result by this time the void payout applies. */
    noResultDeadline: isoMs.optional(),
  })
  .strict();

export const MarketSpec = z
  .object({
    specVersion: z.literal(1),
    provider: z.enum(['predict.fun', 'admin', 'polymarket']),
    providerMarketId: z.string().min(1),
    providerCategoryId: z.string().min(1),
    providerCategorySlug: z.string().min(1),
    category: z.enum(CATEGORIES),
    marketType: z.enum(MARKET_TYPES),
    question: z.string().min(3).max(500),
    rulesText: z.string().min(20),
    outcomes: z.array(OutcomeSpec).min(2).max(32),
    voidPayout: PayoutVector,
    timing: TimingSpec,
    resolutionSource: z.object({ provider: z.string().min(1), config: z.record(z.string(), z.unknown()) }).strict(),
    collateral: z.object({ asset: z.string().min(1) }).strict(),
    details: z.record(z.string(), z.unknown()),
    /** Known provider-side rule ambiguities. Their presence forces manual-review semantics at resolution. */
    ruleFlags: z.array(z.string()),
  })
  .strict()
  .superRefine((m, ctx) => {
    const t = m.timing;
    const bad = (msg: string, path: (string | number)[]) => ctx.addIssue({ code: 'custom', message: msg, path });
    if (!(t.opensAt < t.tradingCutoff)) bad('opensAt must precede tradingCutoff', ['timing', 'opensAt']);
    if (t.observationStart && !(t.tradingCutoff <= t.observationStart))
      bad('trading must cease before the observation window', ['timing', 'tradingCutoff']);
    if (t.observationStart && t.observationEnd && !(t.observationStart < t.observationEnd))
      bad('observation window empty', ['timing', 'observationEnd']);
    if (t.noResultDeadline && !(t.tradingCutoff < t.noResultDeadline))
      bad('noResultDeadline must follow the cutoff', ['timing', 'noResultDeadline']);
    m.outcomes.forEach((o, i) => {
      if (o.index !== i) bad('outcome indexes must be 0..n-1 in order', ['outcomes', i, 'index']);
    });
    if (new Set(m.outcomes.map((o) => o.label)).size !== m.outcomes.length)
      bad('duplicate outcome labels', ['outcomes']);
    if (m.voidPayout.length !== m.outcomes.length) bad('voidPayout length must equal outcome count', ['voidPayout']);
    else if (m.voidPayout.reduce((a, b) => a + b, 0) !== PAYOUT_SCALE)
      bad('voidPayout must sum to PAYOUT_SCALE', ['voidPayout']);
  });
export type MarketSpec = z.infer<typeof MarketSpec>;

export function validatePayoutVector(outcomeCount: number, v: readonly number[]): string | null {
  if (v.length !== outcomeCount) return `payout length ${v.length} != outcomes ${outcomeCount}`;
  let sum = 0;
  for (const x of v) {
    if (!Number.isSafeInteger(x) || x < 0 || x > PAYOUT_SCALE) return `payout entry out of bounds: ${x}`;
    sum += x;
  }
  return sum === PAYOUT_SCALE ? null : `payout vector sums to ${sum}, expected ${PAYOUT_SCALE}`;
}

/** Deterministic identity: the external (provider, id) pair, never the content. */
export function marketId(spec: Pick<MarketSpec, 'provider' | 'providerMarketId'>): string {
  return 'mkt_' + sha256Hex(`${spec.provider}:${spec.providerMarketId}`).slice(0, 32);
}

/** Integrity hash over the complete immutable spec. 32 bytes, hex. This is also what goes on-chain. */
export function metadataHash(spec: MarketSpec): string {
  return hashCanonical(MarketSpec.parse(spec));
}

export interface RejectedMarket {
  providerMarketId: string;
  providerCategorySlug: string;
  reason: string;
}

export function iso(d: string | Date): string {
  const t = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(t.getTime())) throw new Error(`invalid timestamp: ${String(d)}`);
  return t.toISOString();
}
