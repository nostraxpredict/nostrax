import { feeAmount, maxPossibleFee, type FeeModel } from './fees.js';
import { createHash } from 'node:crypto';
import {
  PAYOUT_SCALE as S,
  orderHash,
  verifyOrder,
  verifyCancel,
  verifyWalletCancel,
  isWalletOrder,
  type Domain,
  type Order,
  type SignedOrder,
  type Outcome,
} from './message.js';

/**
 * Deterministic central limit order book for ONE binary market.
 *
 * Pure: state changes only through apply(event). Time, sequence numbers and account balances are INPUTS carried by the events
 * (so a journal replays to the identical state). Integer (bigint) arithmetic only.
 *
 * Unified Yes-book: Buy0@p -> bid p ; Sell0@p -> ask p ; Buy1@p -> ask S-p ; Sell1@p -> bid S-p.
 *   bid Buy0  x ask Sell0 -> TRADE(outcome 0)      bid Buy0  x ask Buy1  -> MINT
 *   bid Sell1 x ask Sell0 -> MERGE                 bid Sell1 x ask Buy1  -> TRADE(outcome 1)
 * Priority: price, then arrival sequence. Execution price = the resting order's price.
 */
export type Tif = 'GTC' | 'IOC' | 'FOK';
export type Ev =
  | { t: 'SYNC'; ts: number; maker: string; key?: string; balance: string; shares0: string; shares1: string }
  | { t: 'ORDER'; ts: number; signed: SignedOrder; tif: Tif; postOnly: boolean }
  | { t: 'CANCEL'; ts: number; hash: string; sig: string }
  | { t: 'CANCEL_ALL'; ts: number; maker: string; beforeNonce: string; sig: string }
  | { t: 'TICK'; ts: number }
  | { t: 'DROP'; ts: number; hash: string; reason: string } // operator/relayer: remove an order the chain refused (journaled like any input)
  | { t: 'CLOSE'; ts: number };

export type FillKind = 'TRADE' | 'MINT' | 'MERGE';
/** What one fill changed for one maker: cash (base units, signed) and shares of outcome 0 / 1 (signed). */
export interface FillDelta {
  maker: string;
  cash: bigint;
  sh0: bigint;
  sh1: bigint;
}
export interface Fill {
  taker?: 0 | 1 /* (engine always sets it) which of a/b crossed the book: only it pays the taker fee */;
  fillId: string;
  kind: FillKind;
  qty: bigint;
  price: bigint /* contract price argument: outcome price (TRADE) or Yes price (MINT/MERGE) */;
  a: SignedOrder;
  b: SignedOrder /* TRADE: a=buy b=sell ; MINT: a=buyYes b=buyNo ; MERGE: a=sellYes b=sellNo */;
  seq: number;
}
export type Effect =
  | { e: 'ACCEPTED'; hash: string }
  | { e: 'REJECTED'; hash?: string; reason: string }
  | {
      e: 'FILL';
      fill: Fill;
      deltas?: FillDelta[]; /* balance/share change this fill applied to each maker (pending until the chain confirms it) */
    }
  | { e: 'CANCELLED'; hash: string; reason: string; rem: bigint }
  | { e: 'RESTING'; hash: string; rem: bigint };

interface Resting {
  hash: string;
  signed: SignedOrder;
  side: 'bid' | 'ask';
  uPrice: bigint;
  rem: bigint;
  seq: number;
  tif: Tif;
  feePaid: bigint;
}
interface Acct {
  balance: bigint;
  shares: [bigint, bigint];
  key?: string;
}

/** everything an engine knows, for a saved state (checkpoint.ts); `orders` in the order of arrival */
export interface EngineState {
  orders: { hash: string; signed: SignedOrder; rem: bigint; seq: number; tif: Tif; feePaid: bigint }[];
  seen: [string, number][];
  seenPrunedAt: number;
  accts: [string, Acct][];
  minNonce: [string, bigint][];
  seq: number;
  fillSeq: number;
  closed: boolean;
  now: number;
  feePool: bigint;
}
export const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const unify = (o: Order): { side: 'bid' | 'ask'; price: bigint } =>
  o.outcome === 0
    ? o.side === 0
      ? { side: 'bid', price: o.price }
      : { side: 'ask', price: o.price }
    : o.side === 0
      ? { side: 'ask', price: S - o.price }
      : { side: 'bid', price: S - o.price };

export interface EngineCfg {
  domain: Domain;
  marketId: string;
  feeModel?: FeeModel /* default 'min' (approved D-074); 'pq' only for v6..v6.3 markets */;
  takerFeeBps?: number;
  makerFeeBps?: number /* must equal the on-chain market's immutable fee parameters */;
  cutoff: number /* unix s: the IMMUTABLE on-chain trading cutoff */;
  groupOf?: (
    maker: string,
  ) => string /* accounts under common control share a group: they can never trade with each other */;
  softCloseS?: number; /* stop matching this many seconds BEFORE the cutoff so queued fills can still settle; 0/undefined = none */
}

export class Engine {
  readonly bids: Resting[] = []; // best first: price desc, seq asc
  readonly asks: Resting[] = []; // best first: price asc,  seq asc
  readonly orders = new Map<string, Resting>();
  /** accepted order hash -> its signed expiry (unix s). An entry is dropped once the order has expired: `onOrder` refuses an expired order BEFORE it looks here and time never
   *  runs backwards, so a dropped hash can never be accepted again. Dropping depends on journaled TICK events only, so a replay drops the same entries. */
  readonly seen = new Map<string, number>();
  private seenPrunedAt = 0;
  readonly accts = new Map<string, Acct>();
  readonly minNonce = new Map<string, bigint>();
  seq = 0;
  fillSeq = 0;
  closed = false;
  now = 0;
  feePool = 0n;
  constructor(readonly cfg: EngineCfg) {}

  dump(): EngineState {
    return {
      orders: [...this.orders.values()].map((r) => ({
        hash: r.hash,
        signed: r.signed,
        rem: r.rem,
        seq: r.seq,
        tif: r.tif,
        feePaid: r.feePaid,
      })),
      seen: [...this.seen],
      seenPrunedAt: this.seenPrunedAt,
      accts: [...this.accts],
      minNonce: [...this.minNonce],
      seq: this.seq,
      fillSeq: this.fillSeq,
      closed: this.closed,
      now: this.now,
      feePool: this.feePool,
    };
  }
  static restore(cfg: EngineCfg, s: EngineState): Engine {
    const e = new Engine(cfg);
    for (const r of s.orders) {
      const u = unify(r.signed.order);
      e.insert({ ...r, side: u.side, uPrice: u.price });
    }
    for (const [h, x] of s.seen) e.seen.set(h, x);
    for (const [m, a] of s.accts) e.accts.set(m, a);
    for (const [m, n] of s.minNonce) e.minNonce.set(m, n);
    e.seenPrunedAt = s.seenPrunedAt;
    e.seq = s.seq;
    e.fillSeq = s.fillSeq;
    e.closed = s.closed;
    e.now = s.now;
    e.feePool = s.feePool;
    return e;
  }
  private group(m: string): string {
    return this.cfg.groupOf?.(m) ?? m;
  }
  // ---------- accounts / reservations ----------
  private acct(m: string): Acct {
    let a = this.accts.get(m);
    if (!a) {
      a = { balance: 0n, shares: [0n, 0n] };
      this.accts.set(m, a);
    }
    return a;
  }
  private reserve(r: Resting): { cash: bigint; sh: bigint } {
    const o = r.signed.order;
    return o.side === 0 ? { cash: ceilDiv(r.rem * o.price, S) + this.feeReserve(r), sh: 0n } : { cash: 0n, sh: r.rem };
  }
  private get topBps() {
    return Math.max(this.cfg.takerFeeBps ?? 0, this.cfg.makerFeeBps ?? 0);
  }
  /** Cash held back for the fee a BUY may still owe (worst case at any price, bounded by what the user signed). Sell-side fees come out of proceeds. */
  private feeReserve(r: Resting): bigint {
    const o = r.signed.order;
    if (o.side !== 0 || this.topBps === 0) return 0n;
    const b = maxPossibleFee(this.topBps, r.rem, this.cfg.feeModel),
      left = (o.maxFee ?? 0n) - r.feePaid;
    return b < left ? b : left < 0n ? 0n : left;
  }
  available(maker: string): { cash: bigint; sh: [bigint, bigint] } {
    const a = this.acct(maker);
    let cash = a.balance;
    const sh: [bigint, bigint] = [a.shares[0], a.shares[1]];
    for (const r of this.orders.values())
      if (r.signed.order.maker === maker) {
        const x = this.reserve(r);
        cash -= x.cash;
        sh[r.signed.order.outcome] -= x.sh;
      }
    return { cash, sh };
  }

  /** a SYNC with these values would change nothing: the same key, money and shares, and every waiting order is covered */
  upToDate(maker: string, key: string, balance: bigint, sh0: bigint, sh1: bigint): boolean {
    const a = this.accts.get(maker);
    if (!a || a.key !== key || a.balance !== balance || a.shares[0] !== sh0 || a.shares[1] !== sh1) return false;
    const v = this.available(maker);
    return v.cash >= 0n && v.sh[0] >= 0n && v.sh[1] >= 0n;
  }
  // ---------- book helpers ----------
  private book(side: 'bid' | 'ask') {
    return side === 'bid' ? this.bids : this.asks;
  }
  private better(side: 'bid' | 'ask', a: Resting, b: Resting): boolean {
    // is a ahead of b in priority?
    if (a.uPrice !== b.uPrice) return side === 'bid' ? a.uPrice > b.uPrice : a.uPrice < b.uPrice;
    return a.seq < b.seq;
  }
  private insert(r: Resting) {
    const arr = this.book(r.side);
    let lo = 0,
      hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.better(r.side, arr[mid]!, r)) lo = mid + 1;
      else hi = mid;
    }
    arr.splice(lo, 0, r);
    this.orders.set(r.hash, r);
  }
  private remove(r: Resting) {
    const arr = this.book(r.side);
    const i = arr.indexOf(r);
    if (i >= 0) arr.splice(i, 1);
    this.orders.delete(r.hash);
  }
  private crosses(taker: { side: 'bid' | 'ask'; price: bigint }, r: Resting) {
    return taker.side === 'bid' ? taker.price >= r.uPrice : taker.price <= r.uPrice;
  }

  // ---------- apply ----------
  apply(ev: Ev): Effect[] {
    if (ev.ts < this.now) throw new Error(`non-monotonic time ${ev.ts} < ${this.now}`); // caller bug; journals are written in order
    this.now = ev.ts;
    const out: Effect[] = [];
    switch (ev.t) {
      case 'SYNC':
        this.onSync(ev, out);
        break;
      case 'ORDER':
        this.onOrder(ev, out);
        break;
      case 'CANCEL':
        this.onCancel(ev, out);
        break;
      case 'CANCEL_ALL':
        this.onCancelAll(ev, out);
        break;
      case 'TICK':
        this.expire(out);
        this.dropExpiredSeen();
        break;
      case 'DROP': {
        const r = this.orders.get(ev.hash);
        if (r) {
          this.remove(r);
          out.push({ e: 'CANCELLED', hash: r.hash, reason: ev.reason, rem: r.rem });
        }
        break;
      }
      case 'CLOSE':
        this.closed = true;
        for (const r of [...this.orders.values()]) {
          this.remove(r);
          out.push({ e: 'CANCELLED', hash: r.hash, reason: 'MARKET_CLOSED', rem: r.rem });
        }
        break;
    }
    return out;
  }

  /** Would a TICK at `ts` change anything (an order expires, trading ends, old hashes can be forgotten)? A TICK that changes nothing need not be journaled:
   *  every event carries its own time, so book, fills and refusals are the same with or without it. */
  tickNeeded(ts: number): boolean {
    if (!this.closed && ts >= this.cfg.cutoff - (this.cfg.softCloseS ?? 0)) return true;
    for (const r of this.orders.values()) if (BigInt(ts) >= r.signed.order.expiry) return true;
    if (ts - this.seenPrunedAt >= 60) for (const x of this.seen.values()) if (ts >= x) return true;
    return false;
  }
  private dropExpiredSeen() {
    if (this.now - this.seenPrunedAt < 60) return;
    this.seenPrunedAt = this.now;
    for (const [h, x] of this.seen) if (this.now >= x) this.seen.delete(h);
  }

  private expire(out: Effect[]) {
    for (const r of [...this.orders.values()])
      if (BigInt(this.now) >= r.signed.order.expiry) {
        this.remove(r);
        out.push({ e: 'CANCELLED', hash: r.hash, reason: 'EXPIRED', rem: r.rem });
      }
    if (this.now >= this.cfg.cutoff - (this.cfg.softCloseS ?? 0) && !this.closed) {
      this.closed = true;
      for (const r of [...this.orders.values()]) {
        this.remove(r);
        out.push({ e: 'CANCELLED', hash: r.hash, reason: 'MARKET_CLOSED', rem: r.rem });
      }
    }
  }

  private onSync(ev: Extract<Ev, { t: 'SYNC' }>, out: Effect[]) {
    const a = this.acct(ev.maker);
    a.balance = BigInt(ev.balance);
    a.shares = [BigInt(ev.shares0), BigInt(ev.shares1)];
    if (ev.key !== undefined) a.key = ev.key;
    // withdrawals / transfers may leave resting orders uncovered: cancel newest first until covered
    const mine = [...this.orders.values()]
      .filter((r) => r.signed.order.maker === ev.maker)
      .sort((x, y) => y.seq - x.seq);
    for (const r of mine) {
      const av = this.available(ev.maker);
      if (av.cash >= 0n && av.sh[0] >= 0n && av.sh[1] >= 0n) break;
      this.remove(r);
      out.push({ e: 'CANCELLED', hash: r.hash, reason: 'UNFUNDED', rem: r.rem });
    }
  }

  private reject(out: Effect[], reason: string, hash?: string) {
    out.push({ e: 'REJECTED', reason, ...(hash ? { hash } : {}) });
  }

  private onOrder(ev: Extract<Ev, { t: 'ORDER' }>, out: Effect[]) {
    const so = ev.signed,
      o = so.order;
    if (this.closed || ev.ts >= this.cfg.cutoff - (this.cfg.softCloseS ?? 0)) return this.reject(out, 'MARKET_CLOSED');
    if (o.marketId !== this.cfg.marketId) return this.reject(out, 'WRONG_MARKET');
    if (
      (o.outcome !== 0 && o.outcome !== 1) ||
      (o.side !== 0 && o.side !== 1) ||
      o.qty <= 0n ||
      o.price <= 0n ||
      o.price >= S
    )
      return this.reject(out, 'BAD_ORDER');
    if (BigInt(ev.ts) >= o.expiry) return this.reject(out, 'EXPIRED');
    const key = this.acct(o.maker).key;
    if (!key) return this.reject(out, 'NO_TRADING_KEY');
    if (!verifyOrder(this.cfg.domain, so, key)) return this.reject(out, 'BAD_SIGNATURE');
    const hash = orderHash(this.cfg.domain, o, key);
    if (this.seen.has(hash)) return this.reject(out, 'DUPLICATE', hash);
    if (o.nonce < (this.minNonce.get(o.maker) ?? 0n)) return this.reject(out, 'CANCELLED_BY_NONCE', hash);
    const av = this.available(o.maker);
    if (o.side === 0 ? av.cash < ceilDiv(o.qty * o.price, S) : av.sh[o.outcome] < o.qty)
      return this.reject(out, 'INSUFFICIENT_FUNDS', hash);
    if (this.topBps > 0 && (o.maxFee ?? 0n) < maxPossibleFee(this.topBps, o.qty, this.cfg.feeModel))
      return this.reject(out, 'FEE_CAP_TOO_LOW', hash);
    const u = unify(o);
    const makerOnly = ((o.flags ?? 0) & 1) === 1;
    if ((ev.postOnly || makerOnly) && this.wouldCross(u)) return this.reject(out, 'POST_ONLY_WOULD_CROSS', hash);
    if (ev.tif === 'FOK' && this.fillable(u, o) < o.qty) return this.reject(out, 'FOK_NOT_FILLABLE', hash);
    this.seen.set(hash, Number(o.expiry));
    out.push({ e: 'ACCEPTED', hash });
    const taker: Resting = {
      hash,
      signed: so,
      side: u.side,
      uPrice: u.price,
      rem: o.qty,
      seq: ++this.seq,
      tif: ev.tif,
      feePaid: 0n,
    };
    this.match(taker, out);
    if (taker.rem > 0n) {
      if (ev.tif === 'GTC' && !out.some((e) => e.e === 'CANCELLED' && e.hash === hash)) {
        this.insert(taker);
        out.push({ e: 'RESTING', hash, rem: taker.rem });
      } else if (!out.some((e) => e.e === 'CANCELLED' && e.hash === hash))
        out.push({ e: 'CANCELLED', hash, reason: ev.tif === 'IOC' ? 'IOC_REMAINDER' : 'UNFILLED', rem: taker.rem });
    }
  }

  private liveOpposite(u: { side: 'bid' | 'ask' }): Resting[] {
    return (u.side === 'bid' ? this.asks : this.bids).filter((r) => BigInt(this.now) < r.signed.order.expiry);
  }
  private wouldCross(u: { side: 'bid' | 'ask'; price: bigint }): boolean {
    const b = this.liveOpposite(u)[0];
    return !!b && this.crosses(u, b);
  }
  /** Quantity an incoming order could fill without mutating anything (stops at the first self-trade, like the matcher). */
  private fillable(u: { side: 'bid' | 'ask'; price: bigint }, o: Order): bigint {
    let q = 0n;
    for (const r of this.liveOpposite(u)) {
      if (!this.crosses(u, r)) break;
      if (this.group(r.signed.order.maker) === this.group(o.maker)) break;
      q += r.rem;
      if (q >= o.qty) return o.qty;
    }
    return q;
  }

  private match(t: Resting, out: Effect[]) {
    const opp = t.side === 'bid' ? this.asks : this.bids;
    const to = t.signed.order;
    while (t.rem > 0n && opp.length > 0) {
      const r = opp[0]!;
      const ro = r.signed.order;
      if (BigInt(this.now) >= ro.expiry) {
        this.remove(r);
        out.push({ e: 'CANCELLED', hash: r.hash, reason: 'EXPIRED', rem: r.rem });
        continue;
      }
      if (!this.crosses({ side: t.side, price: t.uPrice }, r)) break;
      if (this.group(ro.maker) === this.group(to.maker)) {
        out.push({ e: 'CANCELLED', hash: t.hash, reason: 'SELF_TRADE_PREVENTED', rem: t.rem });
        return;
      }
      // resting order must still be funded at its maker (chain re-checks; this keeps the book honest between SYNCs)
      const av = this.available(ro.maker); // reservation includes r itself, so >= 0 means covered
      if (av.cash < 0n || av.sh[0] < 0n || av.sh[1] < 0n) {
        this.remove(r);
        out.push({ e: 'CANCELLED', hash: r.hash, reason: 'UNFUNDED', rem: r.rem });
        continue;
      }
      const q = t.rem < r.rem ? t.rem : r.rem;
      const bid = t.side === 'bid' ? t : r,
        ask = t.side === 'bid' ? r : t;
      const e = r.uPrice; // yes-price of execution
      const bo = bid.signed.order,
        ao = ask.signed.order;
      let fill: Fill;
      let ra: Resting, rb: Resting, kind: FillKind, pa: bigint, pb: bigint; // pa/pb: the outcome price each of a/b trades at (fee curve input)
      if (bo.side === 0 && ao.side === 1) {
        kind = 'TRADE';
        ra = bid;
        rb = ask;
        pa = e;
        pb = e;
      } else if (bo.side === 0 && ao.side === 0) {
        kind = 'MINT';
        ra = bid;
        rb = ask;
        pa = e;
        pb = S - e;
      } else if (bo.side === 1 && ao.side === 1) {
        kind = 'MERGE';
        ra = ask;
        rb = bid;
        pa = e;
        pb = S - e;
      } else {
        kind = 'TRADE';
        ra = ask;
        rb = bid;
        pa = S - e;
        pb = S - e;
      }
      const taIsA = ra === t,
        rateA = taIsA ? (this.cfg.takerFeeBps ?? 0) : (this.cfg.makerFeeBps ?? 0),
        rateB = taIsA ? (this.cfg.makerFeeBps ?? 0) : (this.cfg.takerFeeBps ?? 0);
      let feeA = feeAmount(rateA, pa, q, this.cfg.feeModel),
        feeB = feeAmount(rateB, pb, q, this.cfg.feeModel);
      if (kind === 'TRADE') {
        const cost = ceilDiv(q * pa, S);
        if (ra.signed.order.side === 1 ? feeA > cost : false) feeA = cost;
        if (rb.signed.order.side === 1 && feeB > cost) feeB = cost;
      }
      if (kind === 'MERGE') {
        const ry = ceilDiv(q * e, S);
        if (feeA > ry) feeA = ry;
        if (feeB > q - ry) feeB = q - ry;
      }
      // the signed cumulative max fee is a hard cap: an order that cannot pay this fill's fee leaves the book (the chain would refuse the fill)
      const capA = (ra.signed.order.maxFee ?? 0n) - ra.feePaid,
        capB = (rb.signed.order.maxFee ?? 0n) - rb.feePaid;
      if (feeA > capA || feeB > capB) {
        const offender = feeA > capA ? ra : rb;
        if (offender === t) {
          out.push({ e: 'CANCELLED', hash: t.hash, reason: 'FEE_CAP', rem: t.rem });
          t.rem = 0n;
          return;
        }
        this.remove(r);
        out.push({ e: 'CANCELLED', hash: r.hash, reason: 'FEE_CAP', rem: r.rem });
        continue;
      }
      this.fillSeq++;
      fill = this.mk(kind, ra.signed, rb.signed, q, e, taIsA ? 0 : 1);
      ra.feePaid += feeA;
      rb.feePaid += feeB;
      this.feePool += feeA + feeB;
      const ma = ra.signed.order.maker,
        mb = rb.signed.order.maker;
      const sa = this.acct(ma),
        sb = this.acct(mb);
      const before = [
        [sa.balance, sa.shares[0], sa.shares[1]],
        [sb.balance, sb.shares[0], sb.shares[1]],
      ] as const;
      if (kind === 'TRADE') this.settleTrade(ma, mb, ra.signed.order.outcome, q, pa, feeA, feeB);
      else if (kind === 'MINT') this.settleMint(ma, mb, q, e, feeA, feeB);
      else this.settleMerge(ma, mb, q, e, feeA, feeB);
      const deltas: FillDelta[] = [
        {
          maker: ma,
          cash: sa.balance - before[0][0],
          sh0: sa.shares[0] - before[0][1],
          sh1: sa.shares[1] - before[0][2],
        },
        {
          maker: mb,
          cash: sb.balance - before[1][0],
          sh0: sb.shares[0] - before[1][1],
          sh1: sb.shares[1] - before[1][2],
        },
      ];
      out.push({ e: 'FILL', fill, deltas });
      t.rem -= q;
      r.rem -= q;
      if (r.rem === 0n) this.remove(r);
    }
  }

  private mk(kind: FillKind, a: SignedOrder, b: SignedOrder, qty: bigint, e: bigint, taker: 0 | 1 = 0): Fill {
    const ha = orderHash(this.cfg.domain, a.order, this.acct(a.order.maker).key!),
      hb = orderHash(this.cfg.domain, b.order, this.acct(b.order.maker).key!);
    const price = kind === 'TRADE' ? (a.order.outcome === 0 ? e : S - e) : e;
    const fillId = sha(`PMFILL1|${this.cfg.marketId}|${this.fillSeq}|${ha}|${hb}|${qty}|${price}`);
    return { fillId, kind, qty, price, a, b, seq: this.fillSeq, taker };
  }
  /** Buyer pays cost + fee on top; the seller's fee is deducted from the proceeds (mirrors the contract exactly). */
  private settleTrade(
    buyer: string,
    seller: string,
    o: Outcome,
    q: bigint,
    price: bigint,
    feeBuyer: bigint,
    feeSeller: bigint,
  ) {
    const cost = ceilDiv(q * price, S);
    const b = this.acct(buyer),
      s = this.acct(seller);
    b.balance -= cost + feeBuyer;
    s.balance += cost - feeSeller;
    s.shares[o] -= q;
    b.shares[o] += q;
  }
  private settleMint(yes: string, no: string, q: bigint, e: bigint, feeYes: bigint, feeNo: bigint) {
    const py = ceilDiv(q * e, S);
    const y = this.acct(yes),
      n = this.acct(no);
    y.balance -= py + feeYes;
    n.balance -= q - py + feeNo;
    y.shares[0] += q;
    n.shares[1] += q;
  }
  private settleMerge(yes: string, no: string, q: bigint, e: bigint, feeYes: bigint, feeNo: bigint) {
    const ry = ceilDiv(q * e, S);
    const y = this.acct(yes),
      n = this.acct(no);
    y.shares[0] -= q;
    n.shares[1] -= q;
    y.balance += ry - feeYes;
    n.balance += q - ry - feeNo;
  }

  private onCancel(ev: Extract<Ev, { t: 'CANCEL' }>, out: Effect[]) {
    const r = this.orders.get(ev.hash);
    if (!r) return this.reject(out, 'UNKNOWN_ORDER', ev.hash);
    const key = this.acct(r.signed.order.maker).key;
    if (
      !key ||
      !(isWalletOrder(r.signed.order) ? verifyWalletCancel(key, ev.hash, ev.sig) : verifyCancel(key, ev.hash, ev.sig))
    )
      return this.reject(out, 'BAD_CANCEL_SIGNATURE', ev.hash);
    this.remove(r);
    out.push({ e: 'CANCELLED', hash: r.hash, reason: 'USER_CANCEL', rem: r.rem });
  }
  private onCancelAll(ev: Extract<Ev, { t: 'CANCEL_ALL' }>, out: Effect[]) {
    const key = this.acct(ev.maker).key;
    const msg = createHash('sha256')
      .update(`PMCANCELALL1|${this.cfg.marketId}|${ev.maker}|${ev.beforeNonce}`)
      .digest('hex');
    if (!key || !verifyCancel(key, msg, ev.sig)) return this.reject(out, 'BAD_CANCEL_SIGNATURE');
    const n = BigInt(ev.beforeNonce);
    if (n > (this.minNonce.get(ev.maker) ?? 0n)) this.minNonce.set(ev.maker, n);
    for (const r of [...this.orders.values()])
      if (r.signed.order.maker === ev.maker && r.signed.order.nonce < n) {
        this.remove(r);
        out.push({ e: 'CANCELLED', hash: r.hash, reason: 'CANCEL_ALL', rem: r.rem });
      }
  }

  /** Canonical digest of the whole state; equal digests <=> identical books, accounts and counters. */
  stateHash(): string {
    const accts = [...this.accts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([m, a]) => `${m}:${a.balance}:${a.shares[0]}:${a.shares[1]}:${a.key ?? ''}`);
    const book = (arr: Resting[]) => arr.map((r) => `${r.hash}:${r.rem}:${r.seq}`);
    const mn = [...this.minNonce.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([m, n]) => `${m}:${n}`);
    return sha(
      JSON.stringify({
        seq: this.seq,
        fillSeq: this.fillSeq,
        closed: this.closed,
        now: this.now,
        accts,
        bids: book(this.bids),
        asks: book(this.asks),
        mn,
        seen: this.seen.size,
      }),
    );
  }
  /** Would this order match something right now (marketable)? Used by the order-entry service to treat aggressive orders differently under congestion. */
  marketable(o: Order): boolean {
    const u = unify(o);
    return this.wouldCross(u);
  }
  /** Cash / shares an order would reserve if it rested in full (incl. the worst-case fee a buy may owe). */
  requirement(so: SignedOrder): { cash: bigint; sh: bigint } {
    return this.reserve({
      hash: '',
      signed: so,
      side: 'bid',
      uPrice: 0n,
      rem: so.order.qty,
      seq: 0,
      tif: 'GTC',
      feePaid: 0n,
    });
  }
  /** Cash and shares currently held back by one maker's resting orders. */
  reserved(maker: string): { cash: bigint; sh: [bigint, bigint] } {
    let cash = 0n;
    const sh: [bigint, bigint] = [0n, 0n];
    for (const r of this.orders.values())
      if (r.signed.order.maker === maker) {
        const x = this.reserve(r);
        cash += x.cash;
        sh[r.signed.order.outcome] += x.sh;
      }
    return { cash, sh };
  }
  /** The maker's raw account in this engine (pending-inclusive: fills are applied at match time, before the chain confirms them). */
  account(maker: string): { balance: bigint; shares: [bigint, bigint] } | undefined {
    const a = this.accts.get(maker);
    return a ? { balance: a.balance, shares: [a.shares[0], a.shares[1]] } : undefined;
  }
  /** What one resting order holds back: cash (with the fee it may still owe) for a buy, shares for a sale. */
  held(hash: string): { cash: bigint; sh: bigint } | null {
    const r = this.orders.get(hash);
    return r ? this.reserve(r) : null;
  }
  openOrders(maker: string): { hash: string; order: Order; rem: bigint; seq: number; feePaid: bigint }[] {
    const out = [];
    for (const r of this.orders.values())
      if (r.signed.order.maker === maker)
        out.push({ hash: r.hash, order: r.signed.order, rem: r.rem, seq: r.seq, feePaid: r.feePaid });
    return out.sort((a, b) => a.seq - b.seq);
  }
  /** Aggregated Yes-book, best first: { price (Yes, micro-collateral), qty }. */
  depth(levels = 10): { bids: { price: bigint; qty: bigint }[]; asks: { price: bigint; qty: bigint }[] } {
    const agg = (arr: Resting[]) => {
      const o: { price: bigint; qty: bigint }[] = [];
      for (const r of arr) {
        if (BigInt(this.now) >= r.signed.order.expiry) continue;
        const l = o[o.length - 1];
        if (l && l.price === r.uPrice) l.qty += r.rem;
        else {
          if (o.length >= levels) break;
          o.push({ price: r.uPrice, qty: r.rem });
        }
      }
      return o;
    };
    return { bids: agg(this.bids), asks: agg(this.asks) };
  }
  /** Best bid / ask in the unified Yes-book (null when empty). */
  top(): { bid: bigint | null; ask: bigint | null } {
    return { bid: this.bids[0]?.uPrice ?? null, ask: this.asks[0]?.uPrice ?? null };
  }
}

/** Client helper: marketable limit price bounded by a maximum slippage (in micro-collateral) from the best opposite price. */
export function boundedLimitPrice(eng: Engine, outcome: Outcome, side: 0 | 1, maxSlippage: bigint): bigint | null {
  const { bid, ask } = eng.top();
  // own-outcome view of the opposite best price
  const oppYes = (outcome === 0) === (side === 0) ? ask : bid;
  if (oppYes === null) return null;
  const opp = outcome === 0 ? oppYes : S - oppYes;
  const p = side === 0 ? opp + maxSlippage : opp - maxSlippage;
  return p < 1n ? 1n : p > S - 1n ? S - 1n : p;
}
