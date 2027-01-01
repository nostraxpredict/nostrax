import { Engine, ceilDiv, type Ev, type Effect, type Fill, type Tif } from '../../src/clob/engine.js';
import {
  keyFromSeed,
  signOrder,
  signCancel,
  PAYOUT_SCALE as S,
  type Domain,
  type Order,
  type SignedOrder,
  type KeyPair,
} from '../../src/clob/message.js';
import { createHash } from 'node:crypto';

export const MARKET = '07'.repeat(32);
export const T0 = 1_000_000,
  CUT = T0 + 1000,
  EXP = BigInt(T0 + 10_000);
function strkeyContract(raw: Buffer): string {
  const payload = Buffer.concat([Buffer.from([2 << 3]), raw]);
  let crc = 0;
  for (const b of payload) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  const full = Buffer.concat([payload, Buffer.from([crc & 0xff, crc >> 8])]);
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0,
    val = 0,
    out = '';
  for (const b of full) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += A[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + A[(val << (5 - bits)) & 31] : out;
}
export const DOMAIN: Domain = {
  networkId: createHash('sha256').update('Test SDF Network ; September 2015').digest('hex'),
  contractId: strkeyContract(Buffer.alloc(32, 5)),
};
export const NAMES = ['alice', 'bob', 'carol', 'dave'];
export const KEYS: Record<string, KeyPair> = Object.fromEntries(
  NAMES.map((n, i) => [n, keyFromSeed(Buffer.alloc(32, i + 1).toString('hex'))]),
);

export class Harness {
  eng: Engine;
  ts = T0;
  nonce = 1n;
  fills: Fill[] = [];
  log: Effect[] = [];
  constructor(
    fund = true,
    readonly balance = 1_000_000n,
    readonly shares = 1000n,
    cfg: { takerFeeBps?: number; makerFeeBps?: number; softCloseS?: number } = {},
  ) {
    this.eng = new Engine({ domain: DOMAIN, marketId: MARKET, cutoff: CUT, ...cfg });
    if (fund) for (const n of NAMES) this.sync(n, balance, shares, shares);
  }
  sync(maker: string, bal: bigint, s0: bigint, s1: bigint) {
    return this.ev({
      t: 'SYNC',
      ts: this.ts,
      maker,
      key: KEYS[maker]!.publicKey,
      balance: String(bal),
      shares0: String(s0),
      shares1: String(s1),
    });
  }
  ev(ev: Ev): Effect[] {
    const eff = this.eng.apply(ev);
    this.log.push(...eff);
    for (const e of eff) if (e.e === 'FILL') this.fills.push(e.fill);
    return eff;
  }
  order(
    maker: string,
    outcome: 0 | 1,
    side: 0 | 1,
    price: bigint,
    qty: bigint,
    opts: {
      nonce?: bigint;
      expiry?: bigint;
      tif?: Tif;
      postOnly?: boolean;
      market?: string;
      maxFee?: bigint;
      flags?: number;
    } = {},
  ): { signed: SignedOrder; eff: Effect[] } {
    const o: Order = {
      marketId: opts.market ?? MARKET,
      maker,
      outcome,
      side,
      price,
      qty,
      expiry: opts.expiry ?? EXP,
      nonce: opts.nonce ?? this.nonce++,
      ...(opts.maxFee !== undefined ? { maxFee: opts.maxFee } : {}),
      ...(opts.flags !== undefined ? { flags: opts.flags } : {}),
    };
    const signed = signOrder(DOMAIN, KEYS[maker]!, o);
    return {
      signed,
      eff: this.ev({ t: 'ORDER', ts: this.ts, signed, tif: opts.tif ?? 'GTC', postOnly: opts.postOnly ?? false }),
    };
  }
  cancel(maker: string, hash: string, as = maker) {
    return this.ev({ t: 'CANCEL', ts: this.ts, hash, sig: signCancel(KEYS[as]!, hash) });
  }
  reasons(eff: Effect[]) {
    return eff.filter((e) => e.e === 'REJECTED' || e.e === 'CANCELLED').map((e) => (e as { reason: string }).reason);
  }
}
export const hashOf = (eff: Effect[]): string => (eff.find((e) => e.e === 'ACCEPTED') as { hash: string }).hash;

/** TS mirror of the contract's per-fill checks (price limits / pairing). The engine must never emit a fill this rejects. */
export function contractAccepts(f: Fill): string | null {
  const a = f.a.order,
    b = f.b.order,
    q = f.qty,
    p = f.price;
  if (q <= 0n || a.maker === b.maker || a.marketId !== b.marketId) return 'basic';
  if (f.kind === 'TRADE') {
    if (a.side !== 0 || b.side !== 1 || a.outcome !== b.outcome) return 'pairing';
    if (p > a.price || p < b.price) return 'price';
  } else if (f.kind === 'MINT') {
    if (a.side !== 0 || b.side !== 0 || a.outcome !== 0 || b.outcome !== 1) return 'pairing';
    if (p <= 0n || p > a.price || S - p > b.price) return 'price';
  } else {
    if (a.side !== 1 || b.side !== 1 || a.outcome !== 0 || b.outcome !== 1) return 'pairing';
    if (p < a.price || S - p < b.price) return 'price';
  }
  return null;
}
export { ceilDiv, S };
