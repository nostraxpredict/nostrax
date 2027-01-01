// Browser client of the Nostrax beta: everything the page needs except the design. No dependency besides @noble/ed25519 and @noble/hashes. Usage: docs/BETA_API.md
// The TRADING KEY lives only in this browser. It can place and cancel orders; it can not move money out. It is derived from a signature of the user's own wallet, so the same user gets the same key on every device. That signature must never be sent anywhere.
import * as ed from '@noble/ed25519';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
ed.hashes.sha512 = sha512;
const te = new TextEncoder();
export const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (h: string): Uint8Array => {
  const s = h.replace(/^0x/, '');
  if (s.length % 2 || /[^0-9a-fA-F]/.test(s)) throw new Error('not hex');
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const cat = (...p: Uint8Array[]): Uint8Array => {
  const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0));
  let i = 0;
  for (const x of p) {
    o.set(x, i);
    i += x.length;
  }
  return o;
};
const be = (v: bigint, n: number): Uint8Array => {
  const o = new Uint8Array(n);
  let x = BigInt.asUintN(n * 8, v);
  for (let i = n - 1; i >= 0; i--) {
    o[i] = Number(x & 255n);
    x >>= 8n;
  }
  return o;
};
/** 32 raw bytes of a Stellar contract address (C...) */
export function contractBytes(c: string): Uint8Array {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0,
    v = 0;
  const out: number[] = [];
  for (const ch of c) {
    const i = A.indexOf(ch);
    if (i < 0) throw new Error('bad address');
    v = (v << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((v >> bits) & 255);
      v &= (1 << bits) - 1;
    }
  }
  if (out.length !== 35 || out[0] !== 16) throw new Error('bad contract address');
  return Uint8Array.from(out.slice(1, 33));
}
/** Signed by the server for every accepted order: its place in the market's record, which is published at the end (src/check/). */
export interface Receipt {
  network: string;
  contract: string;
  roundId: string;
  orderHash: string;
  entry: number;
  entryHash: string;
  fills: string[];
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
/** the receipt is signed by the server's receipt key and is about this order */
export function receiptOk(
  c: { networkId: string; contract: string; receiptKey?: unknown },
  r: Receipt,
  orderHash: string,
): boolean {
  try {
    return (
      r.orderHash === orderHash &&
      r.network === c.networkId &&
      r.contract === c.contract &&
      ed.verify(unhex(r.sig), te.encode(receiptText(r)), unhex(String(c.receiptKey)))
    );
  } catch {
    return false;
  }
}
/** The receipts stay on this device, so that nobody can take them back: the newest 300 */
const RECEIPTS = 'nostrax-receipts';
export function receipts(): Receipt[] {
  try {
    return JSON.parse(localStorage.getItem(RECEIPTS) ?? '[]') as Receipt[];
  } catch {
    return [];
  }
}
export function keepReceipt(r: Receipt): void {
  try {
    localStorage.setItem(
      RECEIPTS,
      JSON.stringify([...receipts().filter((x) => x.orderHash !== r.orderHash), r].slice(-300)),
    );
  } catch {
    /* private window: nothing can be kept */
  }
}
/** YES = the first side of a market, NO = the second; their names are in `config.markets` */ export type Outcome =
  'YES' | 'NO';
export type Side = 'BUY' | 'SELL';
export interface Config {
  network: string;
  networkId: string;
  contract: string;
  takerFeeBps: number;
  privyAppId: string | null;
  grantUsd: number;
  closeLeadS: number;
  [k: string]: unknown;
}
export interface Key {
  seed: Uint8Array;
  publicKey: string;
}
export interface OrderInput {
  roundId: string;
  endS: number;
  maker: string;
  outcome: Outcome;
  side: Side;
  /** 0.001 .. 0.999 dollars per share */
  price: number;
  shares: number;
  tif?: 'IOC' | 'GTC';
  nonce?: bigint;
}
const U = 10_000_000;
/** the exact bytes the smart contract checks */
export function orderMessage(
  c: { networkId: string; contract: string },
  k: string,
  o: {
    roundId: string;
    outcome: 0 | 1;
    side: 0 | 1;
    price: bigint;
    qty: bigint;
    expiry: bigint;
    nonce: bigint;
    maxFee: bigint;
  },
): Uint8Array {
  return cat(
    te.encode('PMORDER3'),
    unhex(c.networkId),
    unhex('0000001200000001'),
    contractBytes(c.contract),
    unhex(o.roundId),
    unhex(k),
    Uint8Array.of(o.outcome, o.side),
    be(o.price, 8),
    be(o.qty, 16),
    be(o.expiry, 8),
    be(o.nonce, 8),
    be(o.maxFee, 16),
    Uint8Array.of(0, 0, 0, 0),
  );
}
let last = 0n;
const nextNonce = (): bigint => {
  const n = BigInt(Date.now()) * 1000n;
  last = n > last ? n : last + 1n;
  return last;
};
export function signOrder(c: Config, key: Key, i: OrderInput) {
  const o = {
    roundId: i.roundId,
    outcome: (i.outcome === 'YES' ? 0 : 1) as 0 | 1,
    side: (i.side === 'BUY' ? 0 : 1) as 0 | 1,
    price: BigInt(Math.round(i.price * 1e6)),
    qty: BigInt(Math.floor(i.shares * U + 1e-6)),
    expiry: BigInt(i.endS),
    nonce: i.nonce ?? nextNonce(),
    maxFee: 0n,
  };
  o.maxFee = (o.qty * BigInt(c.takerFeeBps) + 19_999n) / 20_000n;
  const sig = hex(ed.sign(orderMessage(c, key.publicKey, o), key.seed));
  return {
    clientOrderId: `web-${o.nonce}`,
    tif: i.tif ?? 'IOC',
    sig,
    order: {
      marketId: i.roundId,
      maker: i.maker,
      outcome: o.outcome,
      side: o.side,
      price: String(o.price),
      qty: String(o.qty),
      expiry: String(o.expiry),
      nonce: String(o.nonce),
      maxFee: String(o.maxFee),
    },
  };
}
/** What a wallet signature turns into: the same signature always gives the same trading key. */
export function keyFromSignature(sig: Uint8Array): Key {
  const seed = sha256(cat(te.encode('Nostrax trading key v1'), sig));
  return { seed, publicKey: hex(ed.getPublicKey(seed)) };
}
export const keyRequestHash = (c: { networkId: string; contract: string }): string =>
  '0x' + hex(sha256(te.encode(`Nostrax trading key request v1|${c.networkId}|${c.contract}`)));
export const bindHash = (network: string, userId: string, address: string, tradingKey: string): string =>
  '0x' + hex(sha256(te.encode(`Nostrax account link v1|${network}|${userId}|${address}|${tradingKey}`)));
export interface Level {
  price: number;
  shares: string;
}
/** Best way to spend `usd` now: walks the book (prices of the first side; buying the second takes the bids at 1 - price). Returns null when nothing is offered. */
export function quoteBuy(
  book: { bids: Level[]; asks: Level[] } | null,
  outcome: Outcome,
  usd: number,
  slippage = 0.02,
): { shares: number; avgPrice: number; limit: number; fee: number; payout: number } | null {
  const l = book
    ? outcome === 'YES'
      ? book.asks
      : book.bids.map((b) => ({ price: 1 - b.price, shares: b.shares }))
    : [];
  if (!l.length || !(usd > 0)) return null;
  const cap = Math.min(0.999, l[0]!.price + slippage);
  let left = usd,
    sh = 0,
    fee = 0,
    lim = l[0]!.price;
  for (const x of l) {
    if (x.price > cap + 1e-9 || left <= 1e-9) break;
    const f = 0.02 * Math.min(x.price, 1 - x.price),
      n = Math.min(Number(x.shares), left / (x.price + f));
    sh += n;
    fee += n * f;
    left -= n * (x.price + f);
    lim = x.price;
  }
  sh = Math.floor(sh * 100) / 100;
  return sh > 0
    ? {
        shares: sh,
        avgPrice: (usd - left - fee) / sh,
        limit: Math.ceil(Math.min(0.999, Math.max(lim, l[0]!.price) + 0.01) * 1000 - 1e-6) / 1000,
        fee,
        payout: sh,
      }
    : null;
}
export function quoteSell(
  book: { bids: Level[]; asks: Level[] } | null,
  outcome: Outcome,
  shares: number,
  slippage = 0.03,
): { limit: number; best: number } | null {
  const l = book ? (outcome === 'YES' ? book.bids.map((b) => b.price) : book.asks.map((a) => 1 - a.price)) : [];
  if (!l.length || !(shares > 0)) return null;
  return { best: l[0]!, limit: Math.max(0.001, Math.floor((l[0]! - slippage) * 1000 + 1e-6) / 1000) };
}
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
export interface Wallet {
  address: string;
  /** signs a 32-byte hash (0x...) and returns the 64-byte signature as hex */
  signHash(hash: string): Promise<string>;
}
export class Nostrax {
  config!: Config;
  key: Key | null = null;
  address: string | null = null;
  private stop: AbortController | null = null;
  constructor(
    private readonly base = '',
    private readonly getToken: () => Promise<string | null> = async () => null,
  ) {}
  async init(): Promise<Config> {
    this.config = await this.get('/api/config');
    return this.config;
  }
  private async req(path: string, body?: unknown): Promise<any> {
    const t = await this.getToken();
    const r = await fetch(this.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(t ? { authorization: `Bearer ${t}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const j = await r
      .json()
      .catch(() => ({ ok: false, code: 'BAD_ANSWER', message: 'the server did not answer correctly' }));
    if (!j.ok) throw new ApiError(j.code ?? 'ERROR', j.message ?? 'something went wrong', r.status);
    return j;
  }
  get(path: string): Promise<any> {
    return this.req(path);
  }
  post(path: string, body: unknown): Promise<any> {
    return this.req(path, body);
  }
  /** Unlocks trading: derives this user's trading key from the wallet (asks the wallet once per device). */
  async unlock(w: Wallet): Promise<Key> {
    const id = `nostrax:${this.config.contract}:${w.address}`;
    const saved = typeof localStorage === 'undefined' ? null : localStorage.getItem(id);
    if (saved && /^[0-9a-f]{64}$/.test(saved)) {
      const seed = unhex(saved);
      this.key = { seed, publicKey: hex(ed.getPublicKey(seed)) };
    } else {
      const h = keyRequestHash(this.config),
        sig = unhex(await w.signHash(h));
      if (sig.length !== 64) throw new Error('unexpected wallet signature');
      this.key = keyFromSignature(sig);
      if (typeof localStorage !== 'undefined') localStorage.setItem(id, hex(this.key.seed));
    }
    this.address = w.address;
    return this.key;
  }
  lock(): void {
    if (this.address && typeof localStorage !== 'undefined')
      localStorage.removeItem(`nostrax:${this.config.contract}:${this.address}`);
    this.key = null;
    this.address = null;
  }
  /** Opens the real Testnet account and puts the test dollars into it. `userId` = the Privy user id. Can be repeated after an interruption. */
  async onboard(w: Wallet, userId: string, progress: (step: string) => void = () => undefined): Promise<void> {
    const k = await this.unlock(w);
    progress('LINK');
    const proof = hex(unhex(await w.signHash(bindHash(this.config.network, userId, w.address, k.publicKey))));
    let s = await this.post('/api/onboard/start', { address: w.address, tradingKey: k.publicKey, proof });
    for (let i = 0; !s.done; i++) {
      if (i > 6) throw new Error('the account setup did not finish, please try again');
      progress(s.step);
      const signatures: Record<string, string> = {};
      for (const x of s.sign) signatures[x.id] = hex(unhex(await w.signHash('0x' + x.hash)));
      s = await this.post('/api/onboard/sign', { signatures });
    }
    progress('DONE');
  }
  /** One step of moving dollars between wallet and trading balance: the server prepares it, the wallet signs it. */
  async move(
    w: Wallet,
    move: 'DEPOSIT' | 'WITHDRAW' | 'FINISH' | 'CANCEL',
    amount?: string,
  ): Promise<{ amount: string; now: number; request: { amount: string; readyS: number } | null }> {
    const s = await this.post('/api/funds/start', { move, ...(amount ? { amount } : {}) });
    return this.post('/api/funds/sign', { id: s.id, signature: hex(unhex(await w.signHash('0x' + s.hash))) });
  }
  order(
    i: Omit<OrderInput, 'maker'>,
  ): Promise<{ hash: string; status: string; remaining: string; fills?: string[]; receipt?: Receipt }> {
    if (!this.key || !this.address) return Promise.reject(new Error('trading is locked'));
    const o = signOrder(this.config, this.key, { ...i, maker: this.address });
    return this.post('/api/orders', o).then(
      (r: { hash: string; status: string; remaining: string; fills?: string[]; receipt?: Receipt }) => {
        if (r.receipt && (r.receipt.roundId !== i.roundId || !receiptOk(this.config, r.receipt, r.hash)))
          delete r.receipt;
        if (r.receipt) keepReceipt(r.receipt);
        return r;
      },
    );
  }
  cancel(roundId: string, hash: string): Promise<unknown> {
    if (!this.key) return Promise.reject(new Error('trading is locked'));
    return this.post('/api/orders/cancel', {
      roundId,
      hash,
      sig: hex(ed.sign(cat(te.encode('PMCANCEL1'), unhex(hash)), this.key.seed)),
    });
  }
  /** Live events: price, book, round, result, trade and, when logged in, order and fill. Reconnects by itself; returns a stop function. */
  stream(on: (event: string, data: any) => void): () => void {
    this.stop?.abort();
    const ac = new AbortController();
    this.stop = ac;
    void (async () => {
      while (!ac.signal.aborted) {
        try {
          const t = await this.getToken();
          const r = await fetch(`${this.base}/api/stream`, {
            headers: t ? { authorization: `Bearer ${t}` } : {},
            signal: ac.signal,
          });
          if (r.status === 401) {
            await new Promise((z) => setTimeout(z, 3000));
            continue;
          }
          if (!r.ok) throw new Error('the server is away'); // a short update: tried again below
          const rd = r.body!.getReader(),
            d = new TextDecoder();
          let buf = '';
          on('connected', null);
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            buf += d.decode(value, { stream: true });
            let k;
            while ((k = buf.indexOf('\n\n')) >= 0) {
              const m = buf.slice(0, k);
              buf = buf.slice(k + 2);
              const ev = /^event: (.+)$/m.exec(m),
                da = /^data: (.+)$/m.exec(m);
              if (ev && da) on(ev[1]!, JSON.parse(da[1]!));
            }
          }
        } catch {
          /* reconnect */
        }
        if (!ac.signal.aborted) {
          on('disconnected', null);
          await new Promise((z) => setTimeout(z, 1500));
        }
      }
    })();
    return () => ac.abort();
  }
}
