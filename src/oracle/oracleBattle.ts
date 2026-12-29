// Result of a round of an oracle series (contract v7.0), for display and bookkeeping: the CONTRACT decides from the same four prices; this file repeats its calculation, digit for digit, with whole numbers.
import { createHash } from 'node:crypto'; import { canonical } from './proof.js'; import type { Coin } from './battle.js';
/** prices as the oracle stores them (whole numbers, 14 decimals) */
export interface OraclePrices { start: string; end: string }
export interface OracleInput { startS: number; endS: number; oracle: { network: 'testnet'; contract: string }; prices: Record<Coin, OraclePrices | null> }
export type OracleVerdict = { status: 'CONFIRMED'; outcome: Coin; reasons: string[] } | { status: 'TIE' | 'HOLD'; outcome: null; reasons: string[] };
export interface OracleProof { version: 2; kind: 'ORACLE'; input: OracleInput; verdict: OracleVerdict; /** millionths, display only */ returnPpm: Record<Coin, number>; hash: string }
const good = (p: OraclePrices | null): p is OraclePrices => !!p && /^[1-9]\d*$/.test(p.start) && /^[1-9]\d*$/.test(p.end);
export function decideOracle(i: OracleInput): OracleVerdict { const { BTC, SOL } = i.prices; if (!good(BTC) || !good(SOL)) return { status: 'HOLD', outcome: null, reasons: ['REFLECTOR_MISSING'] }; const b = BigInt(BTC.end) * BigInt(SOL.start), s = BigInt(SOL.end) * BigInt(BTC.start); return b === s ? { status: 'TIE', outcome: null, reasons: ['EXACT_TIE'] } : { status: 'CONFIRMED', outcome: b > s ? 'BTC' : 'SOL', reasons: [] }; }
const ppm = (p: OraclePrices | null) => (good(p) ? Number(((BigInt(p.end) - BigInt(p.start)) * 1_000_000n) / BigInt(p.start)) : 0);
export function makeOracleProof(input: OracleInput): OracleProof { const body = { version: 2 as const, kind: 'ORACLE' as const, input, verdict: decideOracle(input), returnPpm: { BTC: ppm(input.prices.BTC), SOL: ppm(input.prices.SOL) } }; return { ...body, hash: createHash('sha256').update(canonical(body)).digest('hex') }; }
/** Checks a stored record; empty = fine. */
export function checkOracleProof(p: OracleProof, startS: number, endS: number, contract: string): string[] { try { const bad: string[] = []; if (p.version !== 2 || p.kind !== 'ORACLE') bad.push('UNKNOWN_VERSION'); if (p.input.startS !== startS || p.input.endS !== endS) bad.push('PROOF_OF_ANOTHER_ROUND'); if (p.input.oracle.contract !== contract) bad.push('ANOTHER_ORACLE'); if (canonical(makeOracleProof(p.input)) !== canonical(p)) bad.push('NOT_FROM_THE_PRICES'); return bad; } catch (e) { return [`MALFORMED: ${String((e as Error).message).slice(0, 80)}`]; } }
export const oraclePayoutYes = (v: OracleVerdict): number => { if (v.status === 'HOLD') throw new Error('a round on hold has no result'); return v.status === 'TIE' ? 500_000 : v.outcome === 'BTC' ? 1_000_000 : 0; };
