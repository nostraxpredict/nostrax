// Soccer: three yes/no markets per match (team A wins, draw, team B wins). What a match without a result pays is read from each market's own text.
import { COLLATERAL_ASSET, normText, type AdapterOutput, type CategoryAdapter } from './types.js';
import { iso, type MarketSpec, type RejectedMarket } from '../market/model.js';
import type { ProviderCategory } from '../provider/schemas.js';
import type { Team } from './nba.js';
const DAY = 86_400_000;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const soccerAdapter: CategoryAdapter = {
  id: 'sports-soccer',
  supports: (c) => c.marketVariant === 'SPORTS_MATCH' && (c.tags ?? []).some((t) => t.name === 'Soccer'),
  normalize(cat: ProviderCategory): AdapterOutput {
    const specs: MarketSpec[] = [],
      rejected: RejectedMarket[] = [];
    const all = (reason: string) => {
      for (const m of cat.markets)
        rejected.push({ providerMarketId: String(m.id), providerCategorySlug: cat.slug, reason });
      return { specs, rejected };
    };
    if (cat.resolutionProvider !== 'THREE_PO')
      return all(`unsupported resolution provider '${cat.resolutionProvider}'`);
    const sp = (cat.variantDetails as { sports?: { providerEventId?: unknown; teams?: Team[] } } | null | undefined)
        ?.sports,
      teams = sp?.teams;
    if (typeof sp?.providerEventId !== 'string' || !sp.providerEventId) return all('missing providerEventId');
    if (
      !Array.isArray(teams) ||
      teams.length !== 2 ||
      teams.some((t) => !t.name || !t.abbreviation || t.id == null) ||
      String(teams[0]!.id) === String(teams[1]!.id)
    )
      return all('expected exactly two identified teams');
    const start = Date.parse(cat.startsAt),
      end = Date.parse(cat.endsAt);
    if (!(end > start)) return all('invalid times');
    for (const m of cat.markets) {
      const fail = (reason: string) =>
        rejected.push({ providerMarketId: String(m.id), providerCategorySlug: cat.slug, reason });
      const rules = normText(m.description ?? '');
      if (m.marketType !== 'SPORTS_MONEYLINE') {
        fail(`unsupported marketType '${String(m.marketType)}'`);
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
      if (!/Otherwise, this market will resolve to "No"/.test(rules)) {
        fail('rules do not state the No case');
        continue;
      }
      // Three versions of the no-result rule are in use (checked on 366 real matches, 2026-12-24): last fair price; 50-50; or a fixed answer (no result counts as a draw).
      const fixed = /no official result by that time, this market will resolve to "(Yes|No)"/.exec(rules)?.[1];
      const noResult = /last fair market price/i.test(rules)
        ? 'LAST_FAIR_PRICE'
        : fixed
          ? `FIXED_${fixed.toUpperCase()}`
          : /resolve 50-50/i.test(rules)
            ? 'SPLIT'
            : null;
      if (!noResult) {
        fail('no-result provision missing');
        continue;
      }
      const scope = /within (?:90 minutes|the first 90 minutes of regular play) plus stoppage time/i.test(rules)
        ? 'NINETY_MINUTES'
        : /based on the final score of the match, regardless of format/i.test(rules)
          ? 'FINAL_SCORE'
          : null;
      if (!scope) {
        fail('the rules do not say which part of the match counts');
        continue;
      }
      const draw = m.title.trim() === 'Draw';
      const team = draw
        ? null
        : (teams.find((t) => t.abbreviation.toLowerCase() === m.title.trim().toLowerCase()) ?? null);
      if (!draw && !team) {
        fail('market title is neither a team nor Draw');
        continue;
      }
      if (
        draw
          ? !/If the (?:match|game) ends in a draw, this market will resolve to "Yes"/.test(rules)
          : !new RegExp(`If ${esc(team!.name)} wins, this market will resolve to "Yes"`).test(rules)
      ) {
        fail('rules do not match the market title');
        continue;
      }
      specs.push({
        specVersion: 1,
        provider: 'predict.fun',
        providerMarketId: String(m.id),
        providerCategoryId: String(cat.id),
        providerCategorySlug: cat.slug,
        category: 'SPORTS',
        marketType: 'SPORTS_MONEYLINE',
        question: m.question,
        rulesText: rules,
        outcomes: o.map((x, i) => ({
          index: i,
          label: x.name,
          providerOutcomeId: x.onChainId ?? undefined,
          ref: { indexSet: x.indexSet },
        })),
        voidPayout: [500_000, 500_000],
        // The deadline is only the backstop that returns 50-50 if no result is EVER recorded. The provider decides cancelled matches (48 h) at the last fair price long before.
        timing: {
          publishedAt: cat.publishedAt ? iso(cat.publishedAt) : undefined,
          opensAt: iso(cat.publishedAt ?? cat.createdAt ?? cat.startsAt),
          tradingCutoff: iso(new Date(start)),
          observationStart: iso(new Date(start)),
          noResultDeadline: iso(
            new Date(
              end +
                (/postponed, this market will remain open until the game has been completed/i.test(rules) ? 59 : 14) *
                  DAY,
            ),
          ),
        },
        resolutionSource: {
          provider: 'THREE_PO',
          config: { providerEventId: sp.providerEventId, scoreboardProvider: 'PROVIDER_SCOREBOARD', scope },
        },
        collateral: { asset: COLLATERAL_ASSET },
        details: {
          sport: 'SOCCER',
          providerEventId: sp.providerEventId,
          gameSlug: cat.slug,
          teams: teams.map((t) => ({
            name: t.name,
            abbreviation: t.abbreviation.toUpperCase(),
            providerTeamId: t.providerTeamId,
            isHome: t.isHome,
            scoreTeamId: String(t.id),
          })),
          nominalEventEnd: iso(cat.endsAt),
          soccer: draw ? { event: 'DRAW' } : { event: 'WIN', team: team!.abbreviation.toUpperCase() },
          scope,
          noResult,
          line: null,
          providerRefs: { conditionId: m.conditionId, oracleQuestionId: m.oracleQuestionId ?? null },
        },
        ruleFlags: [],
      });
    }
    return { specs, rejected };
  },
};
