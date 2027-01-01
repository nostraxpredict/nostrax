import { COLLATERAL_ASSET, normText, type AdapterOutput, type CategoryAdapter } from './types.js';
import { parseEasternDateTime } from './time.js';
import { iso, type MarketSpec, type RejectedMarket } from '../market/model.js';
import type { ProviderCategory, ProviderMarket } from '../provider/schemas.js';

export interface Team {
  id?: number | string;
  name: string;
  abbreviation: string;
  providerTeamId: string;
  isHome: boolean;
}

/** Sport-specific configuration. Adding a sport = a new config + resolver, not new core code. */
export const NBA_CONFIG = {
  sport: 'BASKETBALL',
  league: 'NBA',
  marketVariant: 'SPORTS_NBA',
  resolutionProvider: 'THREE_PO',
  slugRe: /^nba-([a-z]{2,4})-([a-z]{2,4})-(\d{4}-\d{2}-\d{2})$/, // slug tokens (away-home order) can differ from team records (gsw/GS, phx/PHO)
  requiredRuleClauses: [
    { re: /including any overtime/i, why: 'overtime treatment not stated' },
    { re: /resolve 50-50/i, why: 'no-result (50-50) provision missing' },
  ],
} as const;

export const NFL_CONFIG = {
  sport: 'FOOTBALL',
  league: 'NFL',
  marketVariant: 'SPORTS_TEAM_MATCH',
  resolutionProvider: 'THREE_PO',
  slugRe: /^nfl-([a-z]{2,4})-([a-z]{2,4})-(\d{4}-\d{2}-\d{2})$/,
  requiredRuleClauses: [
    { re: /overtime is included if played/i, why: 'overtime treatment not stated' },
    { re: /resolve 50-50/i, why: 'no-result (50-50) provision missing' },
  ],
} as const;
type LeagueConfig = typeof NBA_CONFIG | typeof NFL_CONFIG;

const HALF = /^\d+\.5$/;
const num = (s: string) => Number(s);

const twoTeamAdapter = (id: string, CFG: LeagueConfig): CategoryAdapter => ({
  id,
  supports: (c) => c.marketVariant === CFG.marketVariant && (CFG === NBA_CONFIG || CFG.slugRe.test(c.slug)),
  normalize(cat: ProviderCategory): AdapterOutput {
    const specs: MarketSpec[] = [];
    const rejected: RejectedMarket[] = [];
    const rejectAll = (reason: string) => {
      for (const m of cat.markets)
        rejected.push({ providerMarketId: String(m.id), providerCategorySlug: cat.slug, reason });
      if (cat.markets.length === 0)
        rejected.push({ providerMarketId: String(cat.id), providerCategorySlug: cat.slug, reason });
    };

    if (cat.resolutionProvider !== CFG.resolutionProvider)
      return (rejectAll(`unsupported resolution provider '${cat.resolutionProvider}'`), { specs, rejected });
    if (cat.isNegRisk) return (rejectAll('negative-risk category not supported'), { specs, rejected });
    const slug = CFG.slugRe.exec(cat.slug);
    if (!slug) return (rejectAll(`unrecognized ${CFG.league} slug '${cat.slug}'`), { specs, rejected });

    const sports = (
      cat.variantDetails as { sports?: { providerEventId?: unknown; teams?: unknown } } | null | undefined
    )?.sports;
    const teams = sports?.teams as Team[] | undefined;
    const eventId = sports?.providerEventId;
    if (typeof eventId !== 'string' || !eventId) return (rejectAll('missing providerEventId'), { specs, rejected });
    if (
      !Array.isArray(teams) ||
      teams.length !== 2 ||
      teams.some((t) => !t.name || !t.abbreviation || !t.providerTeamId || (CFG !== NBA_CONFIG && t.id == null))
    )
      return (rejectAll('expected exactly two identified teams'), { specs, rejected });
    if (teams[0]!.providerTeamId === teams[1]!.providerTeamId)
      return (rejectAll('duplicate team identity'), { specs, rejected });

    const catRules = normText(cat.description);
    const start = new Date(cat.startsAt);
    if (Number.isNaN(start.getTime())) return (rejectAll('invalid startsAt'), { specs, rejected });
    const opensAt = iso(cat.publishedAt ?? cat.createdAt ?? cat.startsAt);

    for (const m of cat.markets) {
      const mid = String(m.id);
      const fail = (reason: string) => rejected.push({ providerMarketId: mid, providerCategorySlug: cat.slug, reason });
      const rules = normText(m.description ?? cat.description);
      const clause = (CFG.requiredRuleClauses as readonly { re: RegExp; why: string }[]).find(
        (c) => !c.re.test(rules) && !c.re.test(catRules),
      );
      if (clause) {
        fail(clause.why);
        continue;
      }
      const nr = parseEasternDateTime(rules) ?? null;
      const deadline = /does not start by ([^,]+,[^,]+,[^,]+, \d{1,2}:\d{2} [AP]M ET)/i.exec(rules);
      const deadlineParsed = deadline ? parseEasternDateTime(deadline[1]!) : null;
      if (!deadlineParsed) {
        fail('no-result deadline not found in rules');
        continue;
      }
      void nr;
      if (!(deadlineParsed.iso > iso(start))) {
        fail('no-result deadline precedes game start');
        continue;
      }

      const built = buildMarket(cat, m, teams, rules, [slug[1]!, slug[2]!]);
      if (typeof built === 'string') {
        fail(built);
        continue;
      }
      specs.push({
        specVersion: 1,
        provider: 'predict.fun',
        providerMarketId: mid,
        providerCategoryId: String(cat.id),
        providerCategorySlug: cat.slug,
        category: 'SPORTS',
        marketType: built.marketType,
        question: m.question,
        rulesText: rules,
        outcomes: built.outcomes,
        voidPayout: [500_000, 500_000],
        timing: {
          publishedAt: cat.publishedAt ? iso(cat.publishedAt) : undefined,
          opensAt,
          tradingCutoff: iso(start),
          observationStart: iso(start),
          noResultDeadline: deadlineParsed.iso,
        },
        resolutionSource: {
          provider: 'THREE_PO',
          config: {
            providerEventId: eventId,
            scoreboardProvider: CFG === NBA_CONFIG ? 'PREDICT_SPORTS' : 'PROVIDER_SCOREBOARD',
            includesOvertime: true,
          },
        },
        collateral: { asset: COLLATERAL_ASSET },
        details: {
          sport: CFG.sport,
          league: CFG.league,
          providerEventId: eventId,
          gameSlug: cat.slug,
          teams: teams.map((t) => ({
            name: t.name,
            abbreviation: t.abbreviation.toUpperCase(),
            providerTeamId: t.providerTeamId,
            isHome: t.isHome,
            ...(CFG === NBA_CONFIG ? {} : { scoreTeamId: String(t.id) }),
          })), // outside the NBA the scoreboard uses the team's `id`, not providerTeamId
          ...(CFG === NFL_CONFIG && built.marketType === 'SPORTS_MONEYLINE' ? { tieRule: 'SPLIT' } : {}),
          nominalEventEnd: iso(cat.endsAt),
          ...built.details,
          providerRefs: { conditionId: m.conditionId, oracleQuestionId: m.oracleQuestionId ?? null },
        },
        ruleFlags: [],
      });
    }
    return { specs, rejected };
  },
});
export const nbaAdapter = twoTeamAdapter('sports-nba', NBA_CONFIG);
export const nflAdapter = twoTeamAdapter('sports-nfl', NFL_CONFIG);

interface Built {
  marketType: MarketSpec['marketType'];
  outcomes: MarketSpec['outcomes'];
  details: Record<string, unknown>;
}

/** Resolve an outcome to a team: by provider team id when present, else by label against {team abbreviation, slug token}. */
function teamOfOutcome(o: ProviderMarket['outcomes'][number], teams: Team[], slugTokens: string[]): Team | null {
  const t = (o.variantData as { team?: { abbreviation?: string; providerTeamId?: string } } | null | undefined)?.team;
  if (t?.providerTeamId) return teams.find((x) => x.providerTeamId === t.providerTeamId) ?? null;
  const label = o.name.trim().toLowerCase();
  const hits = teams.filter((x, i) => x.abbreviation.toLowerCase() === label || slugTokens[i] === label);
  return hits.length === 1 ? hits[0]! : null;
}

function buildMarket(
  _cat: ProviderCategory,
  m: ProviderMarket,
  teams: Team[],
  rules: string,
  slugTokens: string[],
): Built | string {
  const o = [...m.outcomes].sort((a, b) => a.indexSet - b.indexSet);
  if (o.length !== 2 || o[0]!.indexSet !== 1 || o[1]!.indexSet !== 2) return 'outcomes must be indexSet 1 and 2';
  const toOutcomes = (extra: (i: number) => Record<string, unknown>): MarketSpec['outcomes'] =>
    o.map((x, i) => ({
      index: i,
      label: x.name,
      providerOutcomeId: x.onChainId ?? undefined,
      ref: { indexSet: x.indexSet, ...extra(i) },
    }));

  switch (m.marketType) {
    case 'SPORTS_MONEYLINE': {
      const t0 = teamOfOutcome(o[0]!, teams, slugTokens),
        t1 = teamOfOutcome(o[1]!, teams, slugTokens);
      if (!t0 || !t1 || t0 === t1) return 'moneyline outcomes do not map to the two event teams';
      if (!/will resolve to/i.test(rules)) return 'moneyline rules do not state the winner mapping';
      return {
        marketType: 'SPORTS_MONEYLINE',
        outcomes: toOutcomes((i) => ({ team: [t0, t1][i]!.abbreviation.toUpperCase() })),
        details: { line: null },
      };
    }
    case 'SPORTS_SPREADS': {
      const q = /^Spread: (.+) \(([+-]\d+(?:\.\d+)?)\)$/.exec(m.question);
      const ti = /^Spread ([+-]?\d+(?:\.\d+)?)$/.exec(m.title);
      if (!q || !ti) return 'spread question/title not in the expected format';
      const lineStr = q[2]!.replace(/^\+/, '');
      if (num(ti[1]!) !== num(lineStr) && Math.abs(num(ti[1]!)) !== Math.abs(num(lineStr)))
        return 'spread title line disagrees with question line';
      if (!HALF.test(String(Math.abs(num(lineStr))))) return 'integer spread lines (push semantics) are not supported';
      const t0 = teamOfOutcome(o[0]!, teams, slugTokens),
        t1 = teamOfOutcome(o[1]!, teams, slugTokens);
      if (!t0 || !t1 || t0 === t1) return 'spread outcomes do not map to the two event teams';
      const short = q[1]!;
      if (t0.name !== short && !t0.name.endsWith(` ${short}`)) return 'spread line subject is not outcome 0'; // "New York Giants" is written "Giants" in the rules
      const line = num(lineStr);
      const covers = `${t0.name} wins by more than ${-line}`;
      if (line < 0 && !new RegExp(`${short}[^.]*win the game by ${Math.ceil(-line)} or more`, 'i').test(rules))
        return 'spread rules do not match line';
      return {
        marketType: 'SPORTS_SPREADS',
        outcomes: toOutcomes((i) => ({ team: [t0, t1][i]!.abbreviation.toUpperCase(), line: i === 0 ? line : -line })),
        details: {
          line,
          lineSubject: t0.abbreviation.toUpperCase(),
          semantics: line < 0 ? covers : `${t0.name} loses by less than ${line} or wins`,
        },
      };
    }
    case 'SPORTS_TOTALS': {
      const q = /: O\/U (\d+(?:\.\d+)?)$/.exec(m.question);
      const ti = /^O\/U (\d+(?:\.\d+)?)$/.exec(m.title);
      if (!q || !ti || q[1] !== ti[1]) return 'totals question/title not in the expected format or disagree';
      const line = q[1]!;
      if (!HALF.test(line)) return 'integer totals lines (push semantics) are not supported';
      if (o[0]!.name !== `Over ${line}` || o[1]!.name !== `Under ${line}`)
        return 'totals outcomes must be "Over X"/"Under X" matching the line';
      return {
        marketType: 'SPORTS_TOTALS',
        outcomes: toOutcomes((i) => ({ side: i === 0 ? 'OVER' : 'UNDER', line: num(line) })),
        details: { line: num(line) },
      };
    }
    default:
      return `unsupported marketType '${String(m.marketType)}'`;
  }
}
