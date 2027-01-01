// Result of a round of an oracle series (contract v7.0), for display and bookkeeping: the CONTRACT decides from the same four prices; this file repeats its calculation, digit for digit, with whole numbers.
import { createHash } from 'node:crypto';
import { canonical } from './proof.js';
import type { Coin, Pair } from './coins.js';
/** prices as the oracle stores them (whole numbers, 14 decimals) */
export interface OraclePrices {
  start: string;
  end: string;
}
export interface OracleInput {
  startS: number;
  endS: number;
  oracle: { network: 'testnet'; contract: string };
  /** [YES, NO]; absent in the records of the first market = BTC, SOL */
  pair?: Pair;
  prices: Partial<Record<Coin, OraclePrices | null>>;
}
export const FIRST_PAIR: Pair = ['BTC', 'SOL'];
export const pairOf = (i: OracleInput): Pair => i.pair ?? FIRST_PAIR;
export type OracleVerdict =
  | { status: 'CONFIRMED'; outcome: Coin; reasons: string[] }
  | { status: 'TIE' | 'HOLD'; outcome: null; reasons: string[] };
export interface OracleProof {
  version: 2;
  kind: 'ORACLE';
  input: OracleInput;
  verdict: OracleVerdict;
  /** millionths, display only */
  returnPpm: Partial<Record<Coin, number>>;
  hash: string;
}
const good = (p: OraclePrices | null | undefined): p is OraclePrices =>
  !!p && /^[1-9]\d*$/.test(p.start) && /^[1-9]\d*$/.test(p.end);
export function decideOracle(i: OracleInput): OracleVerdict {
  const [y, n] = pairOf(i),
    Y = i.prices[y],
    N = i.prices[n];
  if (!good(Y) || !good(N)) return { status: 'HOLD', outcome: null, reasons: ['REFLECTOR_MISSING'] };
  const b = BigInt(Y.end) * BigInt(N.start),
    s = BigInt(N.end) * BigInt(Y.start);
  return b === s
    ? { status: 'TIE', outcome: null, reasons: ['EXACT_TIE'] }
    : { status: 'CONFIRMED', outcome: b > s ? y : n, reasons: [] };
}
const ppm = (p: OraclePrices | null | undefined) =>
  good(p) ? Number(((BigInt(p.end) - BigInt(p.start)) * 1_000_000n) / BigInt(p.start)) : 0;
export function makeOracleProof(input: OracleInput): OracleProof {
  const [y, n] = pairOf(input);
  const body = {
    version: 2 as const,
    kind: 'ORACLE' as const,
    input,
    verdict: decideOracle(input),
    returnPpm: { [y]: ppm(input.prices[y]), [n]: ppm(input.prices[n]) } as Partial<Record<Coin, number>>,
  };
  return { ...body, hash: createHash('sha256').update(canonical(body)).digest('hex') };
}
/** Checks a stored record; empty = fine. */
export function checkOracleProof(
  p: OracleProof,
  startS: number,
  endS: number,
  contract: string,
  pair: Pair = FIRST_PAIR,
): string[] {
  try {
    const bad: string[] = [];
    if (p.version !== 2 || p.kind !== 'ORACLE') bad.push('UNKNOWN_VERSION');
    if (p.input.startS !== startS || p.input.endS !== endS) bad.push('PROOF_OF_ANOTHER_ROUND');
    if (p.input.oracle.contract !== contract) bad.push('ANOTHER_ORACLE');
    if (pairOf(p.input).join() !== pair.join()) bad.push('ANOTHER_MARKET');
    if (canonical(makeOracleProof(p.input)) !== canonical(p)) bad.push('NOT_FROM_THE_PRICES');
    return bad;
  } catch (e) {
    return [`MALFORMED: ${String((e as Error).message).slice(0, 80)}`];
  }
}
export const oraclePayoutYes = ({ verdict: v, input }: Pick<OracleProof, 'verdict' | 'input'>): number => {
  if (v.status === 'HOLD') throw new Error('a round on hold has no result');
  return v.status === 'TIE' ? 500_000 : v.outcome === pairOf(input)[0] ? 1_000_000 : 0;
};
