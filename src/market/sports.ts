// From a normalized provider market to a listed on-chain market, and the launch selection (D-087): "who wins" plus the MAIN spread and the MAIN total of each game.
import { onchainParams } from '../onchain/params.js'; import type { MarketSpec } from './model.js'; import { listedId, type ListedRules } from './listed.js'; import type { ProviderCategory } from '../provider/schemas.js';
const DAY = 86_400;
/** Temporary storage must outlive the last deadline by 30 days and the contract caps a lifetime at 170 days: markets that end later than this use permanent storage. */
export const MAX_TEMP_HORIZON_S = 120 * DAY;
export function rulesFromSpec(spec: MarketSpec, nowS: number, fees: { takerBps: number; makerBps: number } = { takerBps: 200, makerBps: 0 }): { id: string; rules: ListedRules } {
  if (spec.outcomes.length !== 2) throw new Error('only two-outcome markets can be listed'); const p = onchainParams(spec); const delay = p.voidAfter - p.tradingCutoff;
  const temporary = spec.category === 'SPORTS' && p.voidAfter - nowS <= MAX_TEMP_HORIZON_S && delay <= 60 * DAY; if (delay > 400 * DAY) throw new Error('the void deadline is more than 400 days after the cutoff');
  const rules: ListedRules = { metadataHash: p.metadataHash, marketType: p.marketType, cutoff: p.tradingCutoff, resolveNotBefore: p.resolveNotBefore, voidAfter: p.voidAfter, voidPayoutYes: p.voidPayout[0]!, takerFeeBps: fees.takerBps, makerFeeBps: fees.makerBps, keepDays: temporary ? 30 : 0 }; return { id: listedId(rules), rules };
}
/** Distance of a provider market from 50/50 (0 = perfectly balanced), or null without a two-sided price. */
function imbalance(cat: ProviderCategory, providerMarketId: string): number | null {
  const m = cat.markets.find((x) => String(x.id) === providerMarketId); const o = m?.outcomes.find((x) => x.indexSet === 1) as { bestBid?: { price?: number } | null; bestAsk?: { price?: number } | null } | undefined; const b = o?.bestBid?.price, a = o?.bestAsk?.price;
  return typeof a === 'number' && typeof b === 'number' && a > b && b > 0 && a < 1 && a - b <= 0.2 ? Math.abs((a + b) / 2 - 0.5) : null;
}
/** One line per type: the best balanced one; without usable prices the middle line. Deterministic: ties go to the smaller line, then the smaller market id. The choice is made ONCE, when the game is listed. */
export function selectLaunchMarkets(cat: ProviderCategory, specs: MarketSpec[]): MarketSpec[] {
  const out = specs.filter((s) => s.marketType === 'SPORTS_MONEYLINE'); const line = (s: MarketSpec) => Number(s.details['line']);
  for (const t of ['SPORTS_SPREADS', 'SPORTS_TOTALS'] as const) {
    const g = specs.filter((s) => s.marketType === t).sort((a, b) => line(a) - line(b) || Number(a.providerMarketId) - Number(b.providerMarketId)); if (!g.length) continue;
    const priced = g.map((s) => ({ s, d: imbalance(cat, s.providerMarketId) })).filter((x): x is { s: MarketSpec; d: number } => x.d !== null).sort((a, b) => a.d - b.d); out.push(priced[0]?.s ?? g[Math.floor((g.length - 1) / 2)]!);
  } return out;
}
