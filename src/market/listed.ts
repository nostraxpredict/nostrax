// Listed markets (contract v6.8): the market id is the fingerprint of its rules. Showing a market needs no transaction; the first trade carries the rules and the contract opens the market only if they give exactly this id.
import { createHash } from 'node:crypto';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
export interface ListedRules {
  metadataHash: string;
  marketType: number;
  cutoff: number;
  resolveNotBefore: number;
  voidAfter: number;
  voidPayoutYes: number;
  takerFeeBps: number;
  makerFeeBps: number;
  /** 0 = permanent storage (politics), 30..90 = temporary (sports) */
  keepDays: number;
}
/** The contract's `ListedRules` struct: a map with its field names in ascending order. */
export function listedRulesSc(r: ListedRules): xdr.ScVal {
  if (!/^[0-9a-f]{64}$/.test(r.metadataHash)) throw new Error('metadata hash must be 32 bytes of lower-case hex');
  const u32 = (n: number) => nativeToScVal(n, { type: 'u32' }),
    u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
  const f: Record<string, xdr.ScVal> = {
    cutoff: u64(r.cutoff),
    keep_days: u32(r.keepDays),
    maker_fee_bps: u32(r.makerFeeBps),
    market_type: u32(r.marketType),
    metadata_hash: xdr.ScVal.scvBytes(Buffer.from(r.metadataHash, 'hex')),
    resolve_not_before: u64(r.resolveNotBefore),
    taker_fee_bps: u32(r.takerFeeBps),
    void_after: u64(r.voidAfter),
    void_payout_yes: u32(r.voidPayoutYes),
  };
  return xdr.ScVal.scvMap(
    Object.keys(f)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: f[k]! })),
  );
}
/** Must equal the contract's `listed_id` (checked live and by a shared vector). */
export function listedId(r: ListedRules): string {
  const day = Math.ceil(r.voidAfter / 86_400);
  if (day > 0xffff || r.keepDays > 90) throw new Error('rules out of range');
  const b = Buffer.alloc(32);
  b.write('PMLISTED', 0, 'ascii');
  b.writeUInt8(r.keepDays, 8);
  b.writeUInt16BE(day, 9);
  createHash('sha256').update(listedRulesSc(r).toXDR()).digest().copy(b, 11, 0, 21);
  return b.toString('hex');
}
const PREFIX = Buffer.from('PMLISTED').toString('hex');
export const isListedId = (id: string): boolean => id.startsWith(PREFIX);
