import {
  OrderEntryService,
  type SettlementPort,
  type ChainView,
  type MarketCfg,
} from '../../src/orderentry/service.js';
import { AdmissionController, LatencyModel, DEFAULT_ADMISSION, type AdmissionCfg } from '../../src/clob/admission.js';
import { MockReservations } from '../../src/orderentry/reservations.js';
import {
  signOrder,
  signCancel,
  signWalletOrder,
  signWalletCancel,
  keyFromSeed,
  orderHash,
  type Order,
  type SignedOrder,
  type KeyPair,
} from '../../src/clob/message.js';
import type { Fill } from '../../src/clob/engine.js';
import { feeAmount } from '../../src/clob/fees.js';
import { DOMAIN } from '../clob/helpers.js';

export const U = 10_000_000n;
export class Clock {
  t = 1_800_000_000_000;
  now = () => this.t;
  adv(ms: number) {
    this.t += ms;
  }
  get s() {
    return Math.floor(this.t / 1000);
  }
}
/** Settlement port whose outcome the test controls (settle everything, refuse, or hold). */
export class FakeSettlement implements SettlementPort {
  queue: { f: Fill; m: string }[] = [];
  svc!: OrderEntryService;
  auto: 'hold' | 'settle' = 'hold';
  /** test hook: per-call delay (ms) to emulate a slow durable insert; later calls may finish first unless the service serialises them */
  delays: number[] = [];
  /** durable settlement table (clob_fills): survives a simulated restart together with the queue */
  durable = new Map<string, { state: string; order: number; reason: string | null }>();
  private ord = 0;
  failEnqueueAfterJournal: number | null = null;
  /** test hook: the next N enqueues are LOST (crash between the journal append and the durable insert) */
  loseEnqueues = 0;
  mark(id: string, state: string, reason: string | null = null) {
    const d = this.durable.get(id);
    if (d) {
      d.state = state;
      d.reason = reason;
    }
  }
  async durableStates(ids: string[]) {
    const o = new Map<string, { state: string; order: number; reason: string | null }>();
    for (const i of ids) {
      const d = this.durable.get(i);
      if (d) o.set(i, { ...d });
    }
    return o;
  }
  async enqueue(f: Fill, m: string) {
    const d = this.delays.shift();
    if (d) await new Promise((r) => setTimeout(r, d));
    if (this.failEnqueueAfterJournal !== null && this.failEnqueueAfterJournal-- <= 0) {
      this.failEnqueueAfterJournal = null;
      throw new Error('simulated crash before the durable insert');
    }
    if (this.loseEnqueues > 0) {
      this.loseEnqueues--;
      return;
    }
    if (!this.durable.has(f.fillId)) this.durable.set(f.fillId, { state: 'MATCHED', order: ++this.ord, reason: null });
    this.queue.push({ f, m });
    if (this.auto === 'settle') this.settleAll();
  }
  marketBacklog(m: string) {
    return this.queue.filter((x) => x.m === m).length;
  }
  totalBacklog() {
    return this.queue.length;
  }
  activeMarkets() {
    return new Set(this.queue.map((x) => x.m)).size;
  }
  async cancel(id: string, note = 'cancelled') {
    const i = this.queue.findIndex((x) => x.f.fillId === id);
    if (i < 0) return false;
    this.queue.splice(i, 1);
    this.mark(id, 'FAILED', note);
    return true;
  }
  /** settle the first queued fill whose provisional parents are final (what the real dispatcher does) */
  settleNext(): boolean {
    for (let i = 0; i < this.queue.length; i++) {
      const x = this.queue[i]!;
      if (this.svc.provReady(x.f.fillId, new Set())) {
        this.queue.splice(i, 1);
        this.svc.onSubmitted([x.f.fillId]);
        this.chain.apply(x.f);
        this.svc.onSettled(x.f, 'tx');
        return true;
      }
    }
    return false;
  }
  /** Phase 4.4.1: settle the first ready fill of ONE market (FIFO inside the market, markets independent) - what concurrent submitters do. Returns false if that market has nothing ready. */
  settleNextOfMarket(market: string): boolean {
    for (let i = 0; i < this.queue.length; i++) {
      const x = this.queue[i]!;
      if (x.m !== market) continue;
      if (this.svc.provReady(x.f.fillId, new Set())) {
        this.queue.splice(i, 1);
        this.svc.onSubmitted([x.f.fillId]);
        this.chain.apply(x.f);
        this.svc.onSettled(x.f, 'tx');
        return true;
      }
      return false;
    }
    return false;
  }
  failNext(reason = 'InsufficientBalance'): boolean {
    const x = this.queue.shift();
    if (!x) return false;
    this.svc.onSubmitted([x.f.fillId]);
    this.svc.onFailed(x.f, reason);
    return true;
  }
  settleAll() {
    const q = this.queue.splice(0);
    for (const x of q) {
      this.chain.apply(x.f);
      this.svc.onSettled(x.f, 'tx');
    }
  }
  failAll(reason: string) {
    const q = this.queue.splice(0);
    for (const x of q) this.svc.onFailed(x.f, reason);
  }
  chain!: FakeChain;
}
/** Chain mirror: balances and shares change only when a fill is applied (= confirmed on-chain). */
export class FakeChain implements ChainView {
  bal = new Map<string, bigint>();
  sh = new Map<string, bigint>();
  async balance(m: string) {
    return this.bal.get(m) ?? 0n;
  }
  async shares(mk: string, m: string, o: 0 | 1) {
    return this.sh.get(`${mk}|${m}|${o}`) ?? 0n;
  }
  fund(m: string, units: bigint) {
    this.bal.set(m, (this.bal.get(m) ?? 0n) + units);
  }
  giveShares(mk: string, m: string, o: 0 | 1, n: bigint) {
    this.sh.set(`${mk}|${m}|${o}`, (this.sh.get(`${mk}|${m}|${o}`) ?? 0n) + n);
  }
  takerBps = 0;
  makerBps = 0;
  /** Independent re-implementation of the contract's settle_trade/mint/merge arithmetic (a cross-check of the engine's own bookkeeping). */
  apply(f: Fill) {
    const S = 1_000_000n,
      q = f.qty,
      cd = (a: bigint, b: bigint) => (a + b - 1n) / b;
    const ta = (f.taker ?? 0) === 0;
    const rateA = ta ? this.takerBps : this.makerBps,
      rateB = ta ? this.makerBps : this.takerBps;
    const A = f.a.order.maker,
      B = f.b.order.maker;
    const cash = (m: string, d: bigint) => this.bal.set(m, (this.bal.get(m) ?? 0n) + d);
    const sh = (m: string, o: 0 | 1, d: bigint) => this.giveShares(f.a.order.marketId, m, o, d);
    if (f.kind === 'TRADE') {
      const cost = cd(q * f.price, S);
      const fa = feeAmount(rateA, f.price, q),
        fb = feeAmount(rateB, f.price, q);
      const o = f.a.order.outcome;
      cash(A, -(cost + fa));
      cash(B, cost - fb);
      sh(A, o, q);
      sh(B, o, -q);
    } else if (f.kind === 'MINT') {
      const py = cd(q * f.price, S);
      cash(A, -(py + feeAmount(rateA, f.price, q)));
      cash(B, -(q - py + feeAmount(rateB, S - f.price, q)));
      sh(A, 0, q);
      sh(B, 1, q);
    } else {
      const ry = cd(q * f.price, S);
      cash(A, ry - feeAmount(rateA, f.price, q));
      cash(B, q - ry - feeAmount(rateB, S - f.price, q));
      sh(A, 0, -q);
      sh(B, 1, -q);
    }
  }
}
export const keys: Record<string, KeyPair> = Object.fromEntries(
  ['alice', 'bob', 'carol', 'dave', 'mm1', 'mm2', 'eve', 'mm', 'wal', 'wal2'].map((n, i) => [
    n,
    keyFromSeed(Buffer.alloc(32, 40 + i).toString('hex')),
  ]),
);

export function mkService(
  over: {
    takerHoldMs?: (m: string) => number;
    sleep?: (ms: number) => Promise<void>;
    dropOnRestart?: (accountId: string) => boolean;
    minOrderValue?: bigint;
    admission?: Partial<AdmissionCfg>;
    ratePerSec?: number;
    burst?: number;
    markets?: Partial<MarketCfg>[];
    fees?: { taker: number; maker: number };
    wallet?: boolean;
    maxOpenWalletOrders?: number;
    provisional?: import('../../src/prov/ledger.js').ProvCfg | true;
    /** Phase 4.4: persist engine journals here and/or share the clock, chain and durable settlement table with an earlier instance (restart tests) */
    journalDir?: string;
    /** force every entry to the disk, as in production */
    journalFsync?: boolean;
    shared?: { clock: Clock; chain: FakeChain; settle: FakeSettlement };
    locks?: import('../../src/orderentry/service.js').LockStore;
  } = {},
) {
  const reservations = new MockReservations(DOMAIN);
  const clock = over.shared?.clock ?? new Clock();
  const chain = over.shared?.chain ?? new FakeChain();
  const settle = over.shared?.settle ?? new FakeSettlement();
  settle.chain = chain;
  const model = new LatencyModel(64, 5_000);
  const adm = new AdmissionController({ ...DEFAULT_ADMISSION, ...(over.admission ?? {}) }, model, {
    market: (m) => ({ backlog: settle.marketBacklog(m) }),
    totalBacklog: () => settle.totalBacklog(),
    activeMarkets: () => settle.activeMarkets(),
  });
  const svc = new OrderEntryService({
    domain: DOMAIN,
    now: clock.now,
    ...(over.minOrderValue !== undefined ? { minOrderValue: over.minOrderValue } : {}),
    admission: adm,
    settlement: settle,
    chain,
    ratePerSec: over.ratePerSec ?? 1000,
    burst: over.burst ?? 1000,
    cancelsPerSec: 1000,
    ...(over.provisional ? { provisional: over.provisional } : {}),
    ...(over.locks ? { locks: over.locks } : {}),
    ...(over.takerHoldMs ? { takerHoldMs: over.takerHoldMs } : {}),
    ...(over.sleep ? { sleep: over.sleep } : {}),
    ...(over.dropOnRestart ? { dropOnRestart: over.dropOnRestart } : {}),
    ...(over.wallet ? { reservations: reservations, maxOpenWalletOrders: over.maxOpenWalletOrders ?? 40 } : {}),
  });
  settle.svc = svc;
  {
    const os = svc.onSettled,
      of = svc.onFailed;
    svc.onSettled = (f, tx) => {
      settle.mark(f.fillId, 'SETTLED');
      os(f, tx);
    };
    svc.onFailed = (f, r) => {
      settle.mark(f.fillId, 'FAILED', r);
      of(f, r);
    };
  }
  const mids = over.markets ?? [{}];
  chain.takerBps = over.fees?.taker ?? 0;
  chain.makerBps = over.fees?.maker ?? 0;
  const markets = mids.map((x, i) => {
    const id = x.id ?? mid(String(i + 1));
    const cfg: MarketCfg = {
      id,
      opensAtS: clock.s - 10,
      cutoffS: clock.s + 3600,
      takerFeeBps: over.fees?.taker ?? 0,
      makerFeeBps: over.fees?.maker ?? 0,
      ...(over.journalDir
        ? { journalPath: `${over.journalDir}/${id.slice(0, 12)}.jsonl`, journalNoFsync: !over.journalFsync }
        : {}),
      ...x,
    };
    svc.addMarket(cfg);
    return cfg;
  });
  svc.tick();
  const apiKeys: Record<string, string> = {};
  const addUser = (name: string, usdc: bigint, opts: { group?: string } = {}) => {
    apiKeys[name] = `key-${name}-0123456789`;
    svc.registerAccount({
      accountId: name,
      maker: name,
      tradingKey: keys[name]!.publicKey,
      apiKey: apiKeys[name]!,
      ...(opts.group ? { group: opts.group } : {}),
    });
    chain.fund(name, usdc * U);
  };
  const addWallet = (name: string) => {
    apiKeys[name] = `key-${name}-0123456789`;
    svc.registerAccount({
      accountId: name,
      maker: name,
      tradingKey: keys[name]!.publicKey,
      apiKey: apiKeys[name]!,
      kind: 'wallet',
    });
  };
  return { clock, chain, settle, svc, markets, apiKeys, addUser, addWallet, reservations };
}
let nonce = 1n;
export const order = (
  maker: string,
  marketId: string,
  outcome: 0 | 1,
  side: 0 | 1,
  price: bigint,
  qtyShares: bigint,
  extra: Partial<Order> = {},
): SignedOrder => {
  const o: Order = {
    marketId,
    maker,
    outcome,
    side,
    price,
    qty: qtyShares * U,
    expiry: 2_000_000_000n,
    nonce: nonce++,
    ...extra,
  };
  return signOrder(DOMAIN, keys[maker]!, o);
};
export const hashOf = (maker: string, so: SignedOrder) => orderHash(DOMAIN, so.order, keys[maker]!.publicKey);
export const cancelSig = (maker: string, hash: string) => signCancel(keys[maker]!, hash);
import { createHash } from 'node:crypto';
export const mid = (n: string) => createHash('sha256').update(`market-${n}`).digest('hex');
export const M1 = mid('1'),
  M2 = mid('2');

export const walletOrder = (
  maker: string,
  marketId: string,
  outcome: 0 | 1,
  side: 0 | 1,
  price: bigint,
  qtyShares: bigint,
  extra: Partial<Order> = {},
): SignedOrder =>
  signWalletOrder(DOMAIN, keys[maker]!, {
    marketId,
    maker,
    outcome,
    side,
    price,
    qty: qtyShares * U,
    expiry: 2_000_000_000n,
    nonce: nonce++,
    ...extra,
  });
export const walletCancelSig = (maker: string, hash: string) => signWalletCancel(keys[maker]!, hash);
