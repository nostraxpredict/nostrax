// The receipt of an order: the server signs "your order is entry N of this market's record, with this fingerprint, and it matched these trades". The record is published when the market is finished; an entry that was
// changed, moved or left out afterwards no longer fits the receipt, and the receipt proves it.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
export interface Receipt {
  network: string;
  contract: string;
  roundId: string;
  orderHash: string;
  /** number and fingerprint of the entry in the market's record */
  entry: number;
  entryHash: string;
  /** trades this order made at once */
  fills: string[];
  /** milliseconds */
  at: number;
  sig: string;
}
export const receiptText = (r: Omit<Receipt, 'sig'>): string =>
  [
    'NOSTRAXRECEIPT1',
    r.network,
    r.contract,
    r.roundId,
    r.orderHash,
    r.entry,
    r.entryHash,
    r.fills.join(','),
    r.at,
  ].join('|');
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex'),
  SPKI = Buffer.from('302a300506032b6570032100', 'hex');
/** a key of its own: it signs receipts and nothing else, it holds no money and no rights */
export const receiptSeed = (seed: string, tag = ''): string =>
  createHash('sha256').update(`Nostrax receipt key v1|${tag}|${seed}`).digest('hex');
export function receiptSigner(seedHex: string): { publicKey: string; sign(r: Omit<Receipt, 'sig'>): Receipt } {
  const key = createPrivateKey({
      key: Buffer.concat([PKCS8, Buffer.from(seedHex, 'hex')]),
      format: 'der',
      type: 'pkcs8',
    }),
    publicKey = (createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer)
      .subarray(SPKI.length)
      .toString('hex');
  return { publicKey, sign: (r) => ({ ...r, sig: sign(null, Buffer.from(receiptText(r)), key).toString('hex') }) };
}
export function receiptOk(publicKey: string, r: Receipt): boolean {
  try {
    return verify(
      null,
      Buffer.from(receiptText(r)),
      createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(publicKey, 'hex')]), format: 'der', type: 'spki' }),
      Buffer.from(r.sig, 'hex'),
    );
  } catch {
    return false;
  }
}
