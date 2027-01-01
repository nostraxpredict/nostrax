// The up/down market series (D-081): BTC and ETH in 5- and 15-minute rounds, XLM in 1-hour rounds. Rounds start on exact UTC marks, back to back: the end price of one round is the start price of the next.
import type { Asset } from './proof.js';
export interface Series {
  asset: Asset;
  lengthS: number;
  /** stake limits in USDC (null = the platform's normal limits; owner decision D-085: no special limit for XLM). NOT enforced anywhere yet. */
  maxStakePerUser: number | null;
  maxOpenInterest: number | null;
}
export const SERIES: readonly Series[] = [
  { asset: 'BTC', lengthS: 300, maxStakePerUser: null, maxOpenInterest: null },
  { asset: 'BTC', lengthS: 900, maxStakePerUser: null, maxOpenInterest: null },
  { asset: 'ETH', lengthS: 300, maxStakePerUser: null, maxOpenInterest: null },
  { asset: 'ETH', lengthS: 900, maxStakePerUser: null, maxOpenInterest: null },
  { asset: 'XLM', lengthS: 3600, maxStakePerUser: null, maxOpenInterest: null },
];
export function roundAt(s: Series, nowS: number): { startS: number; endS: number } {
  const startS = Math.floor(nowS / s.lengthS) * s.lengthS;
  return { startS, endS: startS + s.lengthS };
}
/** On-chain market id of a round (contract v6.7): prefix | series number (u32 BE) | keepDays (1 byte: 0 = permanent storage) | v6.8: slots (1 byte) and round length in minutes (u16 BE), both 0 without reused storage | 4 zero bytes | start second (u64 BE). Must equal the contract's `round_id`. */
/** Slot a round uses when its series reuses storage, or null. */
export function slotOf(id: string): { series: number; slot: number; startS: number } | null {
  const b = Buffer.from(id, 'hex');
  if (b.subarray(0, 12).toString('ascii') !== 'PMUPDOWNRND1' || b[17] === 0) return null;
  const len = b.readUInt16BE(18) * 60,
    startS = Number(b.readBigUInt64BE(24));
  return len ? { series: b.readUInt32BE(12), slot: Math.floor(startS / len) % b[17]!, startS } : null;
}
export function roundId(
  series: number,
  startS: number,
  keepDays = 0,
  reuse?: { slots: number; lengthS: number },
): string {
  if (!Number.isInteger(series) || series < 0 || series > 0xffffffff || !Number.isSafeInteger(startS) || startS < 0)
    throw new Error('bad round');
  const b = Buffer.alloc(32);
  b.write('PMUPDOWNRND1', 0, 'ascii');
  b.writeUInt32BE(series, 12);
  b.writeUInt8(keepDays, 16);
  if (reuse && reuse.slots > 0) {
    if (reuse.lengthS % 60 !== 0) throw new Error('bad round');
    b.writeUInt8(reuse.slots, 17);
    b.writeUInt16BE(reuse.lengthS / 60, 18);
  }
  b.writeBigUInt64BE(BigInt(startS), 24);
  return b.toString('hex');
}
