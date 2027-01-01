// Politics: yes/no markets that may be decided at any time. Only markets decided through the UMA process (THREE_PO) are taken; markets the provider decides alone are not.
import { COLLATERAL_ASSET, normText, type AdapterOutput, type CategoryAdapter } from './types.js';
import { easternToUtcIso } from './time.js';
import { iso, type MarketSpec, type RejectedMarket } from '../market/model.js';
import type { ProviderCategory } from '../provider/schemas.js';
const DAY = 86_400_000,
  MONTHS = [
    'january',
    'february',
    'march',
    'april',
    'may',
    'june',
    'july',
    'august',
    'september',
    'october',
    'november',
    'december',
  ];
const DATE =
  /\b(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})\b/g;
/** Every calendar date named in the text, as the END of that day in New York (the convention of these rules: "11:59 PM ET"). */
export function datesIn(text: string): number[] {
  return [...text.matchAll(DATE)]
    .map((m) => Date.parse(easternToUtcIso(Number(m[3]), MONTHS.indexOf(m[1]!.toLowerCase()), Number(m[2]), 23, 59)))
    .filter((x) => Number.isFinite(x));
}
/** After the last date the rules know, the UMA process and disputes still need time; only then may anybody end the market 50-50. */
export const POLITICS_VOID_GRACE_MS = 60 * DAY;
const MAX_VOID_DELAY_MS = 400 * DAY;
export const politicsAdapter: CategoryAdapter = {
  id: 'politics',
  supports: (c) => c.marketVariant === 'DEFAULT' && (c.tags ?? []).some((t) => t.id === '1' && t.name === 'Politics'),
  normalize(cat: ProviderCategory): AdapterOutput {
    const poly = (cat as { source?: unknown }).source === 'polymarket';
    const specs: MarketSpec[] = [],
      rejected: RejectedMarket[] = [];
    const opens = Date.parse(cat.publishedAt ?? cat.createdAt ?? cat.startsAt),
      catEnd = Date.parse(cat.endsAt);
    for (const m of cat.markets) {
      const fail = (reason: string) =>
        rejected.push({ providerMarketId: String(m.id), providerCategorySlug: cat.slug, reason });
      if (cat.resolutionProvider !== 'THREE_PO') {
        fail(`decided by '${cat.resolutionProvider}' alone, not through the UMA process`);
        continue;
      }
      const o = [...m.outcomes].sort((a, b) => a.indexSet - b.indexSet);
      if (
        o.length !== 2 ||
        o[0]!.indexSet !== 1 ||
        o[1]!.indexSet !== 2 ||
        o[0]!.name !== 'Yes' ||
        o[1]!.name !== 'No'
      ) {
        fail('outcomes must be Yes/No');
        continue;
      }
      const rules = normText(m.description ?? cat.description);
      if (rules.length < 20 || !/resolve/i.test(rules)) {
        fail('no usable rules text');
        continue;
      }
      if (!(catEnd > opens)) {
        fail('invalid times');
        continue;
      }
      // "... by January 31, 2027?" ends trading on that day, even if the group of markets runs longer
      const own =
        /\bby ((?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4})\b/.exec(
          m.question,
        );
      const ownEnd = own ? datesIn(own[1]!)[0]! + 60_000 : null;
      const cutoff = ownEnd !== null ? Math.min(ownEnd, catEnd) : catEnd;
      if (cutoff <= opens) {
        fail('the market ends before it opens');
        continue;
      }
      const last = Math.max(cutoff, ...datesIn(rules));
      const voidAt = last + POLITICS_VOID_GRACE_MS;
      if (voidAt - cutoff > MAX_VOID_DELAY_MS) {
        fail('the rules name a date too far after the end of trading');
        continue;
      }
      specs.push({
        specVersion: 1,
        provider: poly ? 'polymarket' : 'predict.fun',
        providerMarketId: String(m.id),
        providerCategoryId: String(cat.id),
        providerCategorySlug: cat.slug,
        category: 'POLITICS',
        marketType: 'POLITICS_BINARY',
        question: m.question,
        rulesText: rules,
        outcomes: o.map((x, i) => ({
          index: i,
          label: x.name,
          providerOutcomeId: x.onChainId ?? undefined,
          ref: { indexSet: x.indexSet },
        })),
        voidPayout: [500_000, 500_000],
        timing: {
          publishedAt: cat.publishedAt ? iso(cat.publishedAt) : undefined,
          opensAt: iso(new Date(opens)),
          tradingCutoff: iso(new Date(cutoff)),
          noResultDeadline: iso(new Date(voidAt)),
        },
        resolutionSource: poly
          ? { provider: 'UMA', config: { process: 'UMA_OPTIMISTIC_ORACLE', check: 'POLYGON_PAYOUT' } }
          : { provider: 'THREE_PO', config: { process: 'UMA_OPTIMISTIC_ORACLE' } },
        collateral: { asset: COLLATERAL_ASSET },
        details: {
          group: cat.slug,
          groupTitle: cat.title,
          option: m.title,
          exclusive: cat.isNegRisk === true,
          providerRefs: { conditionId: m.conditionId, oracleQuestionId: m.oracleQuestionId ?? null },
        },
        ruleFlags: [],
      });
    }
    return { specs, rejected };
  },
};
