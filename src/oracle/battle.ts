// Crypto Battles (D-092): which of two coins has the higher percentage return over a round. Pure and deterministic, integers only.
// Each coin is proven exactly like an up/down round (Binance 60-second averages, Reflector check, src/oracle/proof.ts); the winner follows from comparing end/start of both by cross-multiplying the exact sums, never rounded returns.
import { createHash } from 'node:crypto';
import { average, canonical, decide, type AvgPoint, type PricePoint, type ProofInput, RULE } from './proof.js';
export type Coin = 'BTC' | 'SOL';
export const PAIR = ['BTC', 'SOL'] as const;
export interface Leg {
  symbol: string;
  rule: typeof RULE;
  start: AvgPoint;
  end: AvgPoint;
  reflectorStart: PricePoint | null;
  reflectorEnd: PricePoint | null;
}
export interface BattleInput {
  startS: number;
  endS: number;
  legs: Record<Coin, Leg>;
  reflector: { network: 'mainnet' | 'testnet'; contract: string; readAtLedger: number | null };
  toleranceBps: number;
}
/** CONFIRMED: Reflector sees the same winner. CLOSE: Reflector sees another winner or a tie, but all prices agree within the tolerance and the difference between the coins is smaller than it (normal for a close finish).
 *  TIE: exactly equal returns, 50/50. HOLD: do not pay automatically: a source is missing or contradicts Binance by more than the tolerance. */
export type BattleVerdict =
  | { status: 'CONFIRMED' | 'CLOSE'; outcome: Coin; reasons: string[] }
  | { status: 'TIE' | 'HOLD'; outcome: null; reasons: string[] };
export interface BattleProof {
  version: 1;
  kind: 'BATTLE';
  input: BattleInput;
  verdict: BattleVerdict;
  /** return of each coin in millionths (1e-6), rounded toward zero: DISPLAY ONLY */
  returnPpm: Record<Coin, number>;
  hash: string;
}
const abs = (x: bigint) => (x < 0n ? -x : x);
/** |a/b - 1| in basis points, rounded up */
const gapBps = (a: bigint, b: bigint) => Number((abs(a - b) * 10_000n + b - 1n) / b);
const legInput = (i: BattleInput, c: Coin): ProofInput => {
  const l = i.legs[c];
  return {
    asset: c,
    startS: i.startS,
    endS: i.endS,
    binance: { symbol: l.symbol, rule: l.rule, start: l.start, end: l.end },
    reflector: { ...i.reflector, start: l.reflectorStart, end: l.reflectorEnd },
    toleranceBps: i.toleranceBps,
  };
};
export function decideBattle(i: BattleInput): BattleVerdict {
  const hold: string[] = [];
  for (const c of PAIR) {
    const v = decide(legInput(i, c)).verdict;
    if (v.status === 'HOLD') hold.push(...v.reasons);
  }
  if (hold.length) return { status: 'HOLD', outcome: null, reasons: [...new Set(hold)] };
  const B = i.legs.BTC,
    S = i.legs.SOL;
  const btc = BigInt(B.end.sumE8) * BigInt(S.start.sumE8),
    sol = BigInt(S.end.sumE8) * BigInt(B.start.sumE8); // btc > sol <=> BTC end/start > SOL end/start
  if (btc === sol) return { status: 'TIE', outcome: null, reasons: ['EXACT_TIE'] };
  const outcome: Coin = btc > sol ? 'BTC' : 'SOL';
  const rb = BigInt(B.reflectorEnd!.e8) * BigInt(S.reflectorStart!.e8),
    rs = BigInt(S.reflectorEnd!.e8) * BigInt(B.reflectorStart!.e8);
  if (outcome === 'BTC' ? rb > rs : rb < rs) return { status: 'CONFIRMED', outcome, reasons: [] };
  if (gapBps(btc, sol) > i.toleranceBps || gapBps(rb, rs) > i.toleranceBps)
    return { status: 'HOLD', outcome: null, reasons: ['WINNERS_CONTRADICT'] };
  return { status: 'CLOSE', outcome, reasons: ['DIFFERENCE_SMALLER_THAN_TOLERANCE'] };
}
export const returnPpm = (start: AvgPoint, end: AvgPoint): number => {
  const s = BigInt(start.sumE8),
    e = BigInt(end.sumE8);
  return s > 0n ? Number(((e - s) * 1_000_000n) / s) : 0;
};
export function makeBattleProof(input: BattleInput): BattleProof {
  const body = {
    version: 1 as const,
    kind: 'BATTLE' as const,
    input,
    verdict: decideBattle(input),
    returnPpm: {
      BTC: returnPpm(input.legs.BTC.start, input.legs.BTC.end),
      SOL: returnPpm(input.legs.SOL.start, input.legs.SOL.end),
    },
  };
  return { ...body, hash: createHash('sha256').update(canonical(body)).digest('hex') };
}
/** Checks a stored proof without trusting it (hash, averages from the raw closes, rule, round). Returns the problems; empty = valid. */
export function checkBattleProof(p: BattleProof, startS: number, endS: number): string[] {
  const bad: string[] = [];
  try {
    const { hash, ...body } = p;
    if (createHash('sha256').update(canonical(body)).digest('hex') !== hash) bad.push('HASH_MISMATCH');
    if (p.version !== 1 || p.kind !== 'BATTLE') bad.push('UNKNOWN_VERSION');
    if (p.input.startS !== startS || p.input.endS !== endS) bad.push('PROOF_OF_ANOTHER_ROUND');
    for (const c of PAIR) {
      const l = p.input.legs[c];
      if (l.symbol !== `${c}USDT`) bad.push('WRONG_SYMBOL');
      for (const pt of [l.start, l.end]) {
        const a = average(pt.closes, pt.atS);
        if (a.sumE8 !== pt.sumE8 || a.e8 !== pt.e8) bad.push('PRICE_NOT_FROM_CLOSES');
      }
    }
    const again = makeBattleProof(p.input);
    if (canonical(again.verdict) !== canonical(p.verdict) || canonical(again.returnPpm) !== canonical(p.returnPpm))
      bad.push('VERDICT_NOT_FROM_RULE');
  } catch (e) {
    bad.push(`MALFORMED: ${String((e as Error).message).slice(0, 80)}`);
  }
  return [...new Set(bad)];
}
/** What one "BTC wins" share pays, in millionths. */
export const battlePayoutYes = (v: BattleVerdict): number => {
  if (v.status === 'HOLD') throw new Error('a round on hold has no result');
  return v.status === 'TIE' ? 500_000 : v.outcome === 'BTC' ? 1_000_000 : 0;
};
