// Games of the second source (Polymarket, read-only): "who wins" with the two names as answers, or "will X win" (Yes/No) where a draw is possible. What a game without a result pays is read from the market's own text.
import { COLLATERAL_ASSET, normText, type AdapterOutput, type CategoryAdapter } from './types.js';
import { datesIn } from './politics.js';
import { iso, type MarketSpec } from '../market/model.js';
import type { ProviderCategory } from '../provider/schemas.js';
const DAY = 86_400_000;
export const polyGameAdapter: CategoryAdapter = {
  id: 'sports-poly',
  supports: (c) => c.marketVariant === 'POLY_GAME',
  normalize(cat: ProviderCategory): AdapterOutput {
    const m = cat.markets[0],
      no = (reason: string): AdapterOutput => ({
        specs: [],
        rejected: [{ providerMarketId: String(m?.id ?? cat.id), providerCategorySlug: cat.slug, reason }],
      });
    if (!m || cat.markets.length !== 1) return no('expected exactly one market');
    if (cat.resolutionProvider !== 'THREE_PO') return no(`decided by '${cat.resolutionProvider}'`);
    const o = [...m.outcomes].sort((a, b) => a.indexSet - b.indexSet),
      rules = normText(m.description ?? ''),
      start = Date.parse(cat.startsAt),
      opens = Date.parse(cat.publishedAt ?? ''),
      names = o.map((x) => x.name);
    if (!(opens < start)) return no('invalid times');
    if (names[0] === names[1] || names.some((n) => !n || n === '?')) return no('unclear answers');
    const spread = m.marketType === 'SPORTS_SPREADS',
      q = spread ? /^Spread: (.+) \((-\d{1,3}\.5)\)$/.exec(m.question) : null,
      line = q ? Number(q[2]) : null;
    if (spread) {
      const w =
        /resolve to "([^"]+)" if (?:the )?(.+?) wins? the (?:game|match) by (\d+) or more (?:points|goals|runs)\b/.exec(
          rules,
        );
      if (!q || q[1] !== names[0]) return no('unclear spread');
      if (
        !w ||
        w[1] !== names[0] ||
        w[2] !== names[0] ||
        Number(w[3]) !== Math.ceil(-line!) ||
        !rules.includes(`Otherwise, this market will resolve to "${names[1]}"`)
      )
        return no('the rules do not match the spread');
    }
    const yesNo = names.join() === 'Yes,No';
    if (
      yesNo
        ? !/this market will resolve to "Yes"/i.test(rules) ||
          !/Otherwise, this market will resolve to "No"/i.test(rules)
        : !names.every((n) => rules.includes(`resolve to "${n}"`))
    )
      return no('the rules do not say what each answer means');
    const noResult = /last fair market price/i.test(rules)
      ? 'LAST_FAIR_PRICE'
      : /50-50/.test(rules)
        ? 'SPLIT'
        : /no official result by that time, this market will resolve to "(Yes|No)"/.test(rules)
          ? 'FIXED'
          : null;
    if (!noResult) return no('the rules do not say what a game without a result pays');
    const last = Math.max(start + 2 * DAY, ...datesIn(rules)) + 14 * DAY;
    if (last - start > 59 * DAY) return no('the rules name a date too far after the game');
    const league = String((cat as { league?: unknown }).league ?? 'Sports');
    const spec: MarketSpec = {
      specVersion: 1,
      provider: 'polymarket',
      providerMarketId: String(m.id),
      providerCategoryId: String(cat.id),
      providerCategorySlug: cat.slug,
      category: 'SPORTS',
      marketType: spread ? 'SPORTS_SPREADS' : 'SPORTS_MONEYLINE',
      question: m.question,
      rulesText: rules,
      outcomes: o.map((x, i) => ({ index: i, label: x.name, ref: { indexSet: x.indexSet } })),
      voidPayout: [500_000, 500_000],
      timing: {
        publishedAt: iso(new Date(opens)),
        opensAt: iso(new Date(opens)),
        tradingCutoff: iso(new Date(start)),
        observationStart: iso(new Date(start)),
        noResultDeadline: iso(new Date(last)),
      },
      resolutionSource: { provider: 'UMA', config: { process: 'UMA_OPTIMISTIC_ORACLE', check: 'POLYGON_PAYOUT' } },
      collateral: { asset: COLLATERAL_ASSET },
      details: {
        league,
        ...(spread ? { line } : {}),
        gameTitle: cat.title,
        noResult,
        nominalEventEnd: iso(new Date(start + 3_600_000)),
        providerRefs: { conditionId: m.conditionId, oracleQuestionId: null },
      },
      ruleFlags: [],
    };
    return { specs: [spec], rejected: [] };
  },
};
