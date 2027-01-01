import { cmpDecimal, toMicro } from './decimal.js';
import { MarketSpec, PAYOUT_SCALE, metadataHash } from '../market/model.js';
import { hashCanonical } from '../canonical.js';
import type { ProviderCategory, ProviderMarket } from '../provider/schemas.js';

export type QuarantineCode =
  | 'HASH_MISMATCH'
  | 'IDENTITY_MISMATCH'
  | 'OUTCOME_MAPPING_MISMATCH'
  | 'UNKNOWN_RULE_FLAG'
  | 'RULE_CONFLICT_STRICT'
  | 'PREMATURE_PROVIDER_RESOLUTION'
  | 'FUTURE_TIMESTAMP'
  | 'MISSING_PAYOUT'
  | 'INEXACT_PAYOUT'
  | 'NONCONSERVING_PAYOUT'
  | 'STATUS_PAYOUT_INCONSISTENT'
  | 'RESOLUTION_FIELD_CONFLICT'
  | 'EXACT_TIE_AMBIGUOUS'
  | 'EVIDENCE_CONFLICT'
  | 'NO_INDEPENDENT_EVIDENCE'
  | 'UNSUPPORTED_MARKET_TYPE'
  | 'PROVIDER_VOID_WITH_DECISIVE_EVIDENCE';

export type Decision =
  | { kind: 'WAIT'; reason: string }
  | { kind: 'RESOLVE'; payout: number[]; voidEquivalent: boolean; evidence: Evidence }
  | { kind: 'QUARANTINE'; code: QuarantineCode; reason: string };

export interface Evidence {
  evidenceHash: string;
  providerResolvedAt: string;
  providerPayout: number[];
  /** the same market on the other site gave the same answer */
  second?: {
    slug: string;
    payout: number[];
    evidenceHash: string;
  };
  independent:
    | { type: 'CRYPTO_PRICES'; start: number; end: number }
    | { type: 'NBA_SCORES'; scores: Record<string, number> }
    | { type: 'NONE' }
    | { type: 'OWNER_DECISION'; why: string }
    | { type: 'PROVIDER_FINAL'; resolvedInGroup: number; yesInGroup: number }
    | { type: 'CHAIN_PAYOUT'; chain: 'polygon'; conditionId: string; payout: number[] };
}

export interface EvalOptions {
  /** Provider must have been final for at least this long (ms) before we act. */
  finalityGraceMs: number;
  /** For missing independent evidence: wait this long after providerResolvedAt, then quarantine. */
  evidenceGraceMs: number;
  /** If true, ANY rule-conflict flag quarantines the whole market (literal reading). Default scopes it to the exact-tie case. */
  strictRuleQuarantine: boolean;
  clockSkewMs: number;
  /** Politics has no score to check against: wait this long after the provider's final (UMA) answer, so that a correction or a dispute can still show. */
  politicsGraceMs?: number;
}
export const DEFAULT_EVAL: EvalOptions = {
  finalityGraceMs: 30_000,
  evidenceGraceMs: 30 * 60_000,
  strictRuleQuarantine: false,
  clockSkewMs: 120_000,
};

const Q = (code: QuarantineCode, reason: string): Decision => ({ kind: 'QUARANTINE', code, reason });
const KNOWN_FLAG = /^TIE_RULE_CONFLICT:/;

/**
 * Pure resolution decision. Fails closed: anything unexpected is QUARANTINE (never auto-resolved) or WAIT.
 * Uses ONLY provider final-result fields and provider-reported underlying data (prices/scores); never trading prices.
 */
export function evaluateResolution(
  row: { id: string; spec: MarketSpec; metadata_hash: string },
  cat: ProviderCategory,
  now: number,
  opt: EvalOptions = DEFAULT_EVAL,
): Decision {
  const spec = row.spec;
  // 1. integrity of our own record
  let h: string;
  try {
    h = metadataHash(spec);
  } catch (e) {
    return Q('HASH_MISMATCH', `stored spec invalid: ${String(e)}`);
  }
  if (h !== row.metadata_hash) return Q('HASH_MISMATCH', 'stored spec does not match its anchored metadata hash');
  // 2. identity
  if (String(cat.id) !== spec.providerCategoryId || cat.slug !== spec.providerCategorySlug)
    return Q('IDENTITY_MISMATCH', 'provider category id/slug differ from the registry');
  const ms = cat.markets.filter((m) => String(m.id) === spec.providerMarketId);
  if (ms.length !== 1)
    return Q('IDENTITY_MISMATCH', `provider market ${spec.providerMarketId} found ${ms.length} times`);
  const m = ms[0]!;
  const refs = spec.details['providerRefs'] as { conditionId?: string } | undefined;
  if (refs?.conditionId && m.conditionId !== refs.conditionId)
    return Q('IDENTITY_MISMATCH', 'provider conditionId differs from the registry');
  // 3. outcome order and mapping
  const o = [...m.outcomes].sort((a, b) => a.indexSet - b.indexSet);
  if (
    o.length !== spec.outcomes.length ||
    o.some(
      (x, i) =>
        x.name !== spec.outcomes[i]!.label ||
        x.indexSet !== (spec.outcomes[i]!.ref as { indexSet?: number } | undefined)?.indexSet ||
        (spec.outcomes[i]!.providerOutcomeId && x.onChainId !== spec.outcomes[i]!.providerOutcomeId),
    )
  )
    return Q('OUTCOME_MAPPING_MISMATCH', 'provider outcome order/labels/ids differ from the immutable spec');
  // 4. rule flags (market text vs provider documentation)
  for (const f of spec.ruleFlags) if (!KNOWN_FLAG.test(f)) return Q('UNKNOWN_RULE_FLAG', `unrecognized rule flag ${f}`);
  if (spec.ruleFlags.length && opt.strictRuleQuarantine)
    return Q('RULE_CONFLICT_STRICT', 'market rules conflict with provider documentation (strict mode)');
  // 5. finality
  if (m.status !== 'RESOLVED') return { kind: 'WAIT', reason: `provider status ${m.status}` };
  if (!m.resolvedAt) return { kind: 'WAIT', reason: 'provider has not stamped resolvedAt' };
  const resolvedMs = Date.parse(m.resolvedAt);
  if (Number.isNaN(resolvedMs)) return Q('PREMATURE_PROVIDER_RESOLUTION', 'unparseable resolvedAt');
  if (resolvedMs > now + opt.clockSkewMs) return Q('FUTURE_TIMESTAMP', 'resolvedAt is in the future');
  const floor = Date.parse(
    spec.category === 'POLITICS' ? spec.timing.opensAt : (spec.timing.observationEnd ?? spec.timing.tradingCutoff),
  ); // a political event can be decided at any time after opening
  if (resolvedMs < floor)
    return Q(
      'PREMATURE_PROVIDER_RESOLUTION',
      `resolvedAt ${m.resolvedAt} precedes the event floor ${new Date(floor).toISOString()}`,
    );
  if (now < resolvedMs + (spec.category === 'POLITICS' ? (opt.politicsGraceMs ?? 3_600_000) : opt.finalityGraceMs))
    return { kind: 'WAIT', reason: 'inside finality grace period' };
  // 6. payout vector: exact integers, conservation, status consistency
  const payout: number[] = [];
  for (const x of o) {
    if (x.payoutPerShare == null || !x.settlementStatus)
      return Q('MISSING_PAYOUT', `outcome ${x.name} lacks settlementStatus/payoutPerShare`);
    const p = toMicro(x.payoutPerShare);
    if (p === null)
      return Q(
        'INEXACT_PAYOUT',
        `payoutPerShare ${String(x.payoutPerShare)} is not exactly representable in 1e-6 units`,
      );
    const ok =
      x.settlementStatus === 'WON'
        ? p === PAYOUT_SCALE
        : x.settlementStatus === 'LOST'
          ? p === 0
          : x.settlementStatus === 'DRAW'
            ? p === PAYOUT_SCALE / 2
            : x.settlementStatus === 'PARTIAL'
              ? p > 0 && p < PAYOUT_SCALE
              : false;
    if (!ok) return Q('STATUS_PAYOUT_INCONSISTENT', `outcome ${x.name}: ${x.settlementStatus} with payout ${p}`);
    payout.push(p);
  }
  if (payout.reduce((a, b) => a + b, 0) !== PAYOUT_SCALE)
    return Q('NONCONSERVING_PAYOUT', `payouts ${JSON.stringify(payout)} do not sum to ${PAYOUT_SCALE}`);
  // the provider's own "resolution" pointer must agree when there is a single winner
  const winners = o.map((x, i) => (payout[i] === PAYOUT_SCALE ? i : -1)).filter((i) => i >= 0);
  const res = (m as ProviderMarket & { resolution?: { indexSet?: number } | null }).resolution;
  if (res && winners.length === 1 && res.indexSet !== o[winners[0]!]!.indexSet)
    return Q('RESOLUTION_FIELD_CONFLICT', 'market.resolution disagrees with per-outcome payouts');
  if (res && winners.length === 0 && payout.some((p) => p > 0 && p < PAYOUT_SCALE) === false)
    return Q('RESOLUTION_FIELD_CONFLICT', 'market.resolution set but no winning outcome');
  // 7. independent evidence by market type
  const isVoidPayout = payout.every((p, i) => p === spec.voidPayout[i]);
  let evidence: Evidence['independent'];
  if (spec.marketType === 'CRYPTO_UP_DOWN') {
    const c = (
      cat.variantDetails as { crypto?: { startPrice?: number | null; endPrice?: number | null } } | null | undefined
    )?.crypto;
    if (c?.startPrice == null || c?.endPrice == null)
      return missingEvidence(now, resolvedMs, opt, 'provider did not report start/end prices');
    const cmp = cmpDecimal(c.endPrice, c.startPrice);
    // OWNER DECISION D-023: an exact tie follows the market's own text (50-50). The provider's reported payout must agree; if it
    // deviates (e.g. pays Up per the provider documentation) the contradiction is quarantined, never auto-resolved.
    const expected = cmp === 0 ? [PAYOUT_SCALE / 2, PAYOUT_SCALE / 2] : cmp > 0 ? [PAYOUT_SCALE, 0] : [0, PAYOUT_SCALE];
    if (cmp === 0 && (payout[0] !== expected[0] || payout[1] !== expected[1]))
      return Q(
        'EXACT_TIE_AMBIGUOUS',
        `start equals end (${c.startPrice}); market text requires 50-50 but provider paid ${JSON.stringify(payout)}`,
      );
    if (payout[0] !== expected[0] || payout[1] !== expected[1])
      return Q(
        'EVIDENCE_CONFLICT',
        `provider payout ${JSON.stringify(payout)} contradicts its own prices (start ${c.startPrice}, end ${c.endPrice})`,
      );
    evidence = { type: 'CRYPTO_PRICES', start: c.startPrice, end: c.endPrice };
  } else if (spec.category === 'SPORTS' && spec.provider === 'polymarket') {
    // the second source: its answer and the payout stored on Polygon must agree; anything but one winner only where the market's own text allows it
    if (cat.resolutionProvider !== 'THREE_PO')
      return Q('IDENTITY_MISMATCH', `resolution provider changed to ${String(cat.resolutionProvider)}`);
    const cp = (m as { chainPayout?: unknown }).chainPayout;
    if (!Array.isArray(cp) || cp.length !== 2)
      return Q('NO_INDEPENDENT_EVIDENCE', 'no payout read from the Polygon chain');
    if (cp[0] !== payout[0] || cp[1] !== payout[1])
      return Q(
        'EVIDENCE_CONFLICT',
        `the source says ${JSON.stringify(payout)}, the Polygon chain ${JSON.stringify(cp)}`,
      );
    const rule = spec.details['noResult'];
    if (winners.length !== 1 && !(rule === 'LAST_FAIR_PRICE' || (rule === 'SPLIT' && isVoidPayout)))
      return Q('NO_INDEPENDENT_EVIDENCE', `the rules do not allow the payout ${JSON.stringify(payout)}`);
    evidence = { type: 'CHAIN_PAYOUT', chain: 'polygon', conditionId: m.conditionId, payout: cp as number[] };
  } else if (spec.category === 'SPORTS') {
    const sb = (
      cat.variantDetails as
        | { sports?: { scoreboard?: { finished?: boolean; score?: { teamId: number | string; score: number }[] } } }
        | null
        | undefined
    )?.sports?.scoreboard;
    const finished = sb?.finished === true && Array.isArray(sb.score) && sb.score.length === 2;
    if (!finished) {
      // Soccer: a match without a result resolves to the last fair market price BY ITS OWN TEXT. That price is the provider's; it is accepted only if the text says so and no final score exists.
      if (
        spec.details['noResult'] === 'LAST_FAIR_PRICE' &&
        /last fair market price/i.test(spec.rulesText) &&
        sb?.finished !== true &&
        payout.every((p) => p > 0 && p < PAYOUT_SCALE)
      ) {
        const ev: Evidence = {
          evidenceHash: '',
          providerResolvedAt: m.resolvedAt,
          providerPayout: payout,
          independent: { type: 'NONE' },
        };
        ev.evidenceHash = hashCanonical({ id: row.id, ...ev });
        return { kind: 'RESOLVE', payout, voidEquivalent: true, evidence: ev };
      }
      if (isVoidPayout && payout.every((p) => p === PAYOUT_SCALE / 2) && sb?.finished !== true) {
        const ev: Evidence = {
          evidenceHash: '',
          providerResolvedAt: m.resolvedAt,
          providerPayout: payout,
          independent: { type: 'NONE' },
        };
        ev.evidenceHash = hashCanonical({ id: row.id, ...ev });
        return { kind: 'RESOLVE', payout, voidEquivalent: true, evidence: ev }; // provider no-result 50-50, game not finished
      }
      return missingEvidence(now, resolvedMs, opt, 'no finished scoreboard to corroborate a decisive result');
    }
    const scores: Record<string, number> = {};
    for (const s of sb!.score!) scores[String(s.teamId)] = s.score;
    const expected = expectedSports(spec, scores);
    if (typeof expected === 'string') return Q('EVIDENCE_CONFLICT', expected);
    if (expected[0] !== PAYOUT_SCALE / 2 && isVoidPayout && payout.every((p) => p === PAYOUT_SCALE / 2))
      return Q(
        'PROVIDER_VOID_WITH_DECISIVE_EVIDENCE',
        'provider reports 50-50 although the scoreboard is final and decisive',
      );
    if (payout[0] !== expected[0] || payout[1] !== expected[1])
      return Q(
        'EVIDENCE_CONFLICT',
        `provider payout ${JSON.stringify(payout)} contradicts final scores ${JSON.stringify(scores)}`,
      );
    evidence = { type: 'NBA_SCORES', scores };
  } else if (spec.category === 'POLITICS') {
    if (cat.resolutionProvider !== 'THREE_PO')
      return Q('IDENTITY_MISMATCH', `resolution provider changed to ${String(cat.resolutionProvider)}`);
    if (winners.length !== 1)
      return Q(
        'NO_INDEPENDENT_EVIDENCE',
        `a political market must end Yes or No, provider paid ${JSON.stringify(payout)}`,
      );
    // The only cross-check there is: in a group where one option can win, two winners are impossible.
    const yes = cat.markets.filter(
      (x) => x.status === 'RESOLVED' && x.outcomes.some((y) => y.indexSet === 1 && y.payoutPerShare === 1),
    ).length;
    if (spec.details['exclusive'] === true && yes > 1)
      return Q('EVIDENCE_CONFLICT', `${yes} winners in a group in which only one can win`);
    if (spec.provider === 'polymarket') {
      // a real second source: the payout stored on Polygon
      const cp = (m as { chainPayout?: unknown }).chainPayout;
      if (!Array.isArray(cp) || cp.length !== 2)
        return Q('NO_INDEPENDENT_EVIDENCE', 'no payout read from the Polygon chain');
      if (cp[0] !== payout[0] || cp[1] !== payout[1])
        return Q(
          'EVIDENCE_CONFLICT',
          `the source says ${JSON.stringify(payout)}, the Polygon chain ${JSON.stringify(cp)}`,
        );
      evidence = { type: 'CHAIN_PAYOUT', chain: 'polygon', conditionId: m.conditionId, payout: cp as number[] };
    } else
      evidence = {
        type: 'PROVIDER_FINAL',
        resolvedInGroup: cat.markets.filter((x) => x.status === 'RESOLVED').length,
        yesInGroup: yes,
      };
  } else {
    return Q('UNSUPPORTED_MARKET_TYPE', `no resolution evidence rules for ${spec.marketType}`);
  }
  const ev: Evidence = {
    evidenceHash: '',
    providerResolvedAt: m.resolvedAt,
    providerPayout: payout,
    independent: evidence,
  };
  ev.evidenceHash = hashCanonical({ id: row.id, ...ev });
  return { kind: 'RESOLVE', payout, voidEquivalent: false, evidence: ev };
}

/** A market that both sites have (D-098): `details.twin` holds the complete rules of the same market on the other site and whether its two sides are swapped. It is part of the fingerprint, so it cannot be added or removed later. */
export interface Twin {
  spec: MarketSpec;
  flip: boolean;
}
export const twinOf = (s: MarketSpec): Twin | null => {
  const t = s.details['twin'] as Partial<Twin> | undefined;
  return t && t.spec && typeof t.flip === 'boolean' ? (t as Twin) : null;
};
/** Decides from one record, or from two that must give the same answer. Paid only when both are final and equal: one missing = wait, one refused or different = nothing is paid by itself. */
export function evaluateMarket(
  row: { id: string; spec: MarketSpec; metadata_hash: string },
  cat: ProviderCategory | null,
  other: ProviderCategory | null,
  now: number,
  opt: EvalOptions = DEFAULT_EVAL,
): Decision {
  if (!cat) return { kind: 'WAIT', reason: 'the provider cannot be reached' };
  const a = evaluateResolution(row, cat, now, opt),
    t = twinOf(row.spec);
  if (!t) return row.spec.details['twin'] === undefined ? a : Q('HASH_MISMATCH', 'unreadable second source');
  if (a.kind === 'QUARANTINE') return a;
  if (!other) return { kind: 'WAIT', reason: 'the second source cannot be reached' };
  let h: string;
  try {
    h = metadataHash(t.spec);
  } catch (e) {
    return Q('HASH_MISMATCH', `stored second spec invalid: ${String(e)}`);
  }
  const b = evaluateResolution({ id: row.id, spec: t.spec, metadata_hash: h }, other, now, opt);
  if (b.kind === 'QUARANTINE') return Q(b.code, `second source: ${b.reason}`);
  if (a.kind === 'WAIT') return a;
  if (b.kind === 'WAIT') return { kind: 'WAIT', reason: `second source: ${b.reason}` };
  const p = t.flip ? [...b.payout].reverse() : b.payout;
  if (p.length !== a.payout.length || p.some((x, i) => x !== a.payout[i]))
    return Q(
      'EVIDENCE_CONFLICT',
      `the two sources contradict each other: ${JSON.stringify(a.payout)} and ${JSON.stringify(p)}`,
    );
  const ev: Evidence = {
    ...a.evidence,
    evidenceHash: '',
    second: { slug: t.spec.providerCategorySlug, payout: p, evidenceHash: b.evidence.evidenceHash },
  };
  ev.evidenceHash = hashCanonical({ id: row.id, ...ev });
  return { ...a, evidence: ev };
}

function missingEvidence(now: number, resolvedMs: number, opt: EvalOptions, why: string): Decision {
  return now < resolvedMs + opt.evidenceGraceMs
    ? { kind: 'WAIT', reason: `awaiting independent evidence: ${why}` }
    : Q('NO_INDEPENDENT_EVIDENCE', why);
}

/** Expected [outcome0, outcome1] payout from final NBA scores, or an explanation string if indeterminate. */
export function expectedSports(spec: MarketSpec, scores: Record<string, number>): number[] | string {
  const teams = spec.details['teams'] as { abbreviation: string; providerTeamId: string; scoreTeamId?: string }[];
  const sid = (t: { providerTeamId: string; scoreTeamId?: string }) => t.scoreTeamId ?? t.providerTeamId;
  const score = (abbr: string): number | null => {
    const t = teams.find((x) => x.abbreviation === abbr);
    const v = t ? scores[sid(t)] : undefined;
    return typeof v === 'number' ? v : null;
  };
  const win = (first: boolean) => (first ? [PAYOUT_SCALE, 0] : [0, PAYOUT_SCALE]);
  if (spec.marketType === 'SPORTS_TOTALS') {
    const vals = teams.map((t) => scores[sid(t)]);
    if (vals.some((v) => typeof v !== 'number')) return 'scoreboard team ids do not match the event teams';
    const total = vals.reduce((a, b) => a! + b!, 0)!;
    const line = Number(spec.details['line']);
    if (total === line) return 'total equals the line (push) which this market does not define';
    return win(total > line);
  }
  const soccer = spec.details['soccer'] as { event: 'WIN' | 'DRAW'; team?: string } | undefined;
  if (soccer) {
    const [x, y] = teams.map((t) => score(t.abbreviation));
    if (x == null || y == null) return 'scoreboard team ids do not match the event teams';
    if (soccer.event === 'DRAW') return win(x === y);
    const own = teams[0]!.abbreviation === soccer.team ? x > y : teams[1]!.abbreviation === soccer.team ? y > x : null;
    return own === null ? "the market's team is not in this match" : win(own);
  }
  const a = score(String((spec.outcomes[0]!.ref as { team?: string }).team)),
    b = score(String((spec.outcomes[1]!.ref as { team?: string }).team));
  if (a === null || b === null) return 'scoreboard team ids do not match the event teams';
  if (spec.marketType === 'SPORTS_MONEYLINE')
    return a !== b
      ? win(a > b)
      : spec.details['tieRule'] === 'SPLIT'
        ? [PAYOUT_SCALE / 2, PAYOUT_SCALE / 2]
        : 'moneyline game tied in the scoreboard';
  if (spec.marketType === 'SPORTS_SPREADS') {
    const line = Number(spec.details['line']);
    const adj = a + line;
    return adj === b ? 'spread lands exactly on the line (push) which this market does not define' : win(adj > b);
  }
  return `no sports rule for ${spec.marketType}`;
}
