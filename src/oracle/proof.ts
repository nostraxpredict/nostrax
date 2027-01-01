// Up/down results from Binance prices, cross-checked with Reflector, as a reproducible proof record (D-080). Pure and deterministic: no I/O, integers only.
// WHAT THE PROOF SHOWS: which public Binance 1-second candles and which on-chain Reflector prices the result was computed from, that the rule was applied correctly, and (by its hash) that the record was not changed later.
// WHAT IT DOES NOT SHOW: a signature by Binance. Binance prices are unsigned; anyone can re-query the same second and compare (`scripts/oracle-proof.ts verify`).
import { createHash } from 'node:crypto';
export type Asset = 'BTC' | 'ETH' | 'XLM' | 'SOL';
export const PRICE_SCALE = 100_000_000n; // 8 decimals
export interface PricePoint {
  atS: number;
  /** price x 1e8 (for an average: rounded down, for display and the Reflector comparison) */
  e8: string;
}
/** Mean price over the WINDOW seconds before `atS`. Compared through the exact SUM, never the rounded mean. */
export interface AvgPoint extends PricePoint {
  sumE8: string;
  closes: string[];
}
export const WINDOW = 60;
export const RULE = 'mean of the 60 one-second closes before the given time' as const;
export interface ProofInput {
  asset: Asset;
  startS: number;
  endS: number;
  binance: { symbol: string; rule: typeof RULE; start: AvgPoint; end: AvgPoint };
  reflector: {
    network: 'mainnet' | 'testnet';
    contract: string;
    start: PricePoint | null;
    end: PricePoint | null;
    readAtLedger: number | null;
  };
  toleranceBps: number;
}
/** CONFIRMED: Reflector moved the same way. CLOSE: Reflector's direction differs or is flat, but both sources agree on both prices within the tolerance and the move is smaller than it (normal for close finishes).
 *  TIE: both averages are exactly equal and both sources are plausible: the market is voided (50/50 payout on-chain).
 *  HOLD: do not pay out automatically: a source is missing or the sources disagree by more than the tolerance. */
export type Verdict =
  | { status: 'CONFIRMED' | 'CLOSE'; outcome: 'UP' | 'DOWN'; reasons: string[] }
  | { status: 'TIE' | 'HOLD'; outcome: null; reasons: string[] };
export interface Proof {
  version: 2;
  input: ProofInput;
  verdict: Verdict;
  startDiffBps: number | null;
  endDiffBps: number | null;
  hash: string;
}

/** Exact decimal string -> integer x 1e8. Refuses anything that is not a plain positive decimal; extra digits must be zero-safe truncated only beyond 1e-8. */
export function toE8(s: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(s);
  if (!m) throw new Error(`not a price: ${s.slice(0, 40)}`);
  const v = BigInt(m[1]!) * PRICE_SCALE + BigInt((m[2] ?? '').padEnd(8, '0').slice(0, 8));
  if (v <= 0n) throw new Error('price must be positive');
  return v;
}
const abs = (x: bigint) => (x < 0n ? -x : x);
/** |a - b| in basis points of b, rounded UP (a difference is never understated). */
export function diffBps(a: bigint, b: bigint): number {
  return Number((abs(a - b) * 10_000n + b - 1n) / b);
}

export function decide(i: ProofInput): { verdict: Verdict; startDiffBps: number | null; endDiffBps: number | null } {
  const hold = (reasons: string[], s: number | null = null, e: number | null = null) => ({
    verdict: { status: 'HOLD' as const, outcome: null, reasons },
    startDiffBps: s,
    endDiffBps: e,
  });
  if (!Number.isInteger(i.startS) || !Number.isInteger(i.endS) || i.endS <= i.startS) return hold(['INVALID_WINDOW']);
  if (!Number.isInteger(i.toleranceBps) || i.toleranceBps < 1 || i.toleranceBps > 1000)
    return hold(['INVALID_TOLERANCE']);
  const bs = BigInt(i.binance.start.e8),
    be = BigInt(i.binance.end.e8);
  if (bs <= 0n || be <= 0n) return hold(['BINANCE_PRICE_INVALID']);
  if (i.binance.start.atS !== i.startS || i.binance.end.atS !== i.endS) return hold(['BINANCE_WRONG_SECOND']);
  if (!i.reflector.start || !i.reflector.end) return hold(['REFLECTOR_MISSING']);
  if (i.reflector.start.atS !== i.startS || i.reflector.end.atS !== i.endS) return hold(['REFLECTOR_WRONG_TIME']);
  const rs = BigInt(i.reflector.start.e8),
    re = BigInt(i.reflector.end.e8);
  if (rs <= 0n || re <= 0n) return hold(['REFLECTOR_PRICE_INVALID']);
  const ds = diffBps(bs, rs),
    de = diffBps(be, re);
  const far: string[] = [];
  if (ds > i.toleranceBps) far.push('START_PRICES_TOO_FAR_APART');
  if (de > i.toleranceBps) far.push('END_PRICES_TOO_FAR_APART');
  if (far.length) return hold(far, ds, de);
  const ss = BigInt(i.binance.start.sumE8),
    se = BigInt(i.binance.end.sumE8);
  if (ss / BigInt(WINDOW) !== bs || se / BigInt(WINDOW) !== be) return hold(['AVERAGE_INCONSISTENT']);
  if (se === ss)
    return { verdict: { status: 'TIE', outcome: null, reasons: ['EXACT_TIE'] }, startDiffBps: ds, endDiffBps: de };
  const outcome = se > ss ? ('UP' as const) : ('DOWN' as const);
  const same = se > ss ? re > rs : re < rs;
  if (same) return { verdict: { status: 'CONFIRMED', outcome, reasons: [] }, startDiffBps: ds, endDiffBps: de };
  if (diffBps(be, bs) > i.toleranceBps || (re !== rs && diffBps(re, rs) > i.toleranceBps))
    return hold(['DIRECTIONS_CONTRADICT'], ds, de); // a clear move that the other source does not see
  return {
    verdict: { status: 'CLOSE', outcome, reasons: ['MOVE_SMALLER_THAN_TOLERANCE'] },
    startDiffBps: ds,
    endDiffBps: de,
  };
}
/** Key-sorted JSON: the same record always gives the same bytes. */
export function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object')
    return `{${Object.keys(x)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((x as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(x);
}
export function makeProof(input: ProofInput): Proof {
  const body = { version: 2 as const, input, ...decide(input) };
  return { ...body, hash: createHash('sha256').update(canonical(body)).digest('hex') };
}
/** Checks a stored proof without trusting it: hash, prices against the raw candles, and the rule. Returns the problems (empty = valid). */
export function checkProof(p: Proof): string[] {
  const bad: string[] = [];
  try {
    const { hash, ...body } = p;
    if (createHash('sha256').update(canonical(body)).digest('hex') !== hash) bad.push('HASH_MISMATCH');
    for (const pt of [p.input.binance.start, p.input.binance.end]) {
      const c = average(pt.closes, pt.atS);
      if (c.sumE8 !== pt.sumE8 || c.e8 !== pt.e8) bad.push('PRICE_NOT_FROM_CLOSES');
    }
    if (p.version !== 2) bad.push('UNKNOWN_VERSION');
    if (canonical(makeProof(p.input).verdict) !== canonical(p.verdict)) bad.push('VERDICT_NOT_FROM_RULE');
  } catch (e) {
    bad.push(`MALFORMED: ${String((e as Error).message).slice(0, 80)}`);
  }
  return bad;
}
export function average(closes: string[], atS: number): AvgPoint {
  if (closes.length !== WINDOW) throw new Error(`need ${WINDOW} closes, got ${closes.length}`);
  const sum = closes.reduce((a, c) => a + toE8(c), 0n);
  return { atS, e8: (sum / BigInt(WINDOW)).toString(), sumE8: sum.toString(), closes };
}
/** The closes of exactly the WINDOW one-second candles in [atS - WINDOW, atS), from Binance's raw kline JSON. A gap, another second or another count is refused. */
export function parseWindow(raw: string, atS: number): AvgPoint {
  const j = JSON.parse(raw) as unknown;
  if (!Array.isArray(j) || j.length !== WINDOW) throw new Error('unexpected candle count');
  const closes = j.map((k: unknown, i) => {
    if (!Array.isArray(k) || typeof k[0] !== 'number' || typeof k[4] !== 'string' || typeof k[6] !== 'number')
      throw new Error('unexpected candle format');
    const t = (atS - WINDOW + i) * 1000;
    if (k[0] !== t || k[6] !== t + 999) throw new Error(`candle is for another second (${k[0]})`);
    return k[4];
  });
  return average(closes, atS);
}
