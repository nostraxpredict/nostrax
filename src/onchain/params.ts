import { MarketSpec, marketId, metadataHash, type MarketType } from '../market/model.js';
import { sha256Hex } from '../canonical.js';

export const MARKET_TYPE_CODE: Record<MarketType, number> = {
  CRYPTO_UP_DOWN: 1,
  SPORTS_MONEYLINE: 2,
  SPORTS_SPREADS: 3,
  SPORTS_TOTALS: 4,
  CUSTOM_BINARY: 5,
  POLITICS_BINARY: 6,
};
const CRYPTO_VOID_GRACE_S = 24 * 3600;

export interface OnchainParams {
  id: string;
  metadataHash: string;
  marketType: number;
  outcomeCount: number;
  opensAt: number;
  tradingCutoff: number;
  resolveNotBefore: number;
  voidAfter: number;
  voidPayout: number[];
}

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * Deterministic mapping of an immutable spec to contract arguments.
 * resolve_not_before: earliest the resolver may finalize (observation end / nominal event end).
 * void_after: after this, anyone may void at the pre-committed payout (crypto: end+24h; sports: provider's no-result deadline).
 */
export function onchainParams(input: MarketSpec): OnchainParams {
  const s = MarketSpec.parse(input);
  const t = s.timing;
  let resolveNotBefore: number, voidAfter: number;
  if (s.category === 'CRYPTO') {
    if (!t.observationEnd) throw new Error('crypto market without observationEnd');
    resolveNotBefore = secs(t.observationEnd);
    voidAfter = resolveNotBefore + CRYPTO_VOID_GRACE_S;
  } else if (s.category === 'SPORTS') {
    const end = s.details['nominalEventEnd'];
    if (typeof end !== 'string' || !t.noResultDeadline)
      throw new Error('sports market without nominalEventEnd/noResultDeadline');
    resolveNotBefore = secs(end);
    voidAfter = secs(t.noResultDeadline);
  } else if (s.category === 'POLITICS') {
    if (!t.noResultDeadline) throw new Error('politics market without noResultDeadline');
    resolveNotBefore = secs(t.opensAt); // contract v6.9: such an event can be decided at any time; the result ends trading
    voidAfter = secs(t.noResultDeadline);
  } else {
    if (!t.noResultDeadline) throw new Error('custom market without noResultDeadline');
    resolveNotBefore = secs(t.tradingCutoff);
    voidAfter = secs(t.noResultDeadline);
  }
  const p: OnchainParams = {
    id: sha256Hex(marketId(s)),
    metadataHash: metadataHash(s),
    marketType: MARKET_TYPE_CODE[s.marketType],
    outcomeCount: s.outcomes.length,
    opensAt: secs(t.opensAt),
    tradingCutoff: secs(t.tradingCutoff),
    resolveNotBefore,
    voidAfter,
    voidPayout: s.voidPayout,
  };
  if (!(
    p.opensAt < p.tradingCutoff &&
    (s.category === 'POLITICS' || p.tradingCutoff <= p.resolveNotBefore) &&
    p.resolveNotBefore < p.voidAfter &&
    p.tradingCutoff < p.voidAfter
  )) {
    throw new Error(
      `timing not representable on-chain: ${JSON.stringify({ o: p.opensAt, c: p.tradingCutoff, r: p.resolveNotBefore, v: p.voidAfter })}`,
    );
  }
  return p;
}
