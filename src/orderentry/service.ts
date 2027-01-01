// Phase 4: the ORDER-ENTRY SERVICE (closes F-33). The only door through which orders reach the matching engines and, from there, settlement.
// Every client (ordinary users, market-making bots, external market makers) goes through submit()/cancel()/replace() with the SAME checks:
//   authentication -> rate limit -> idempotency -> maker/key authorization -> market window -> admission control against the live settlement backlog ->
//   cross-market collateral reservation (confirmed vs pending balances) -> signature + funds + fee-cap checks inside the deterministic engine.
// The service never holds a user's signing key: it only verifies signatures made by the key the user registered on-chain.
import path from 'node:path';
import { isListedId, listedId, type ListedRules } from '../market/listed.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Engine, type Ev, type Effect, type Fill, type FillDelta, type Tif } from '../clob/engine.js';
import { Gateway } from '../clob/journal.js';
import { dropCheckpoint } from '../clob/checkpoint.js';
import type { AdmissionController } from '../clob/admission.js';
import { orderHash, isWalletOrder, verifyOrder, type Domain, type Order, type SignedOrder } from '../clob/message.js';
import type { ReservationPort } from './reservations.js';
import { PAYOUT_SCALE as S } from '../clob/message.js';
import { MIN_ORDER_VALUE_USDC, orderValue, type FeeModel } from '../clob/fees.js';
import { enc } from '../clob/journal.js';
import { log, redact } from '../redact.js';
import {
  ProvisionalLedger,
  cashAsset,
  shAsset,
  DEFAULT_PROV,
  type ProvCfg,
  type FillRec,
  type Delta,
} from '../prov/ledger.js';

export interface SettlementPort {
  enqueue(f: Fill, marketId: string): Promise<void>;
  marketBacklog(market: string): number;
  totalBacklog(): number;
  activeMarkets(): number;
  /** Phase 4.3.3: remove a still-QUEUED fill (never one already submitted). Returns true when it was removed. */
  cancel?(fillId: string, note: string): Promise<boolean>;
  /** Phase 4.3.3: ask the dispatcher to re-evaluate its queue (a parent fill just became final). */
  kick?(): void;
  /** Phase 4.4 recovery: durable state and original global enqueue order of fills (absent = never durable). */
  durableStates?(ids: string[]): Promise<Map<string, { state: string; order: number; reason: string | null }>>;
}
/** Durable record of withdrawal locks (Postgres table prov_withdrawals in production). A lock is written BEFORE it is granted and removed after execution/cancel; a stale lock only ever lowers what can be withdrawn and expires. */
export interface LockStore {
  put(accountId: string, id: string, amount: bigint, untilMs: number): Promise<void>;
  del(id: string): Promise<void>;
  all(): Promise<{ accountId: string; id: string; amount: bigint; untilMs: number }[]>;
}
export interface ReplayFill {
  fill: Fill;
  deltas: FillDelta[];
}
export interface ChainView {
  balance(maker: string): Promise<bigint>;
  shares(marketId: string, maker: string, outcome: 0 | 1): Promise<bigint>;
}
export interface MarketCfg {
  id: string;
  label?: string;
  category?: string;
  opensAtS: number;
  cutoffS: number;
  takerFeeBps: number;
  makerFeeBps: number;
  feeModel?: FeeModel /* default 'min' (D-074); 'pq' for v6..v6.3 on-chain markets */;
  maxUnsettledFills?: number;
  journalPath?: string;
  /** TESTS ONLY: skip the journal fsync */
  journalNoFsync?: boolean;
  /** v6.8 listed market (sports, politics): its rules. Required for such an id; the id, cutoff and fees must be the ones the contract will enforce. */
  listed?: ListedRules;
}
/** kind 'wallet' (Phase 4.2): the account trades from its own Stellar wallet; `tradingKey` is the wallet's ed25519 public key (hex). Every order of such an account is reserved on-chain BEFORE it is admitted. */
export interface AccountCfg {
  accountId: string;
  maker: string;
  tradingKey: string;
  apiKey: string;
  group?: string;
  label?: string;
  kind?: 'prefunded' | 'wallet';
}
export interface ServiceCfg {
  /** how long finished orders and idempotency answers stay in memory (s, default 3600) */
  retainFinishedS?: number;
  /** how often finished fills are removed from the dependency ledger (s, default 15) */
  pruneEveryS?: number;
  domain: Domain;
  now: () => number;
  admission: AdmissionController;
  settlement: SettlementPort;
  chain: ChainView;
  minOrderValue?: bigint /* base units; undefined = 1 USDC on fee-charging markets, 0 on zero-fee markets */;
  ratePerSec?: number;
  burst?: number;
  cancelsPerSec?: number;
  maxUnsettledGlobal?: number;
  maxUnsettledPerMarket?: number;
  /** consecutive refused/failed settlements after which new aggressive orders are refused until a settlement succeeds */
  failureBreaker?: number;
  /** required to serve wallet accounts */
  reservations?: ReservationPort;
  /** max simultaneously open (reserved, not yet refunded) wallet orders per account; each one holds on-chain collateral (default 40) */
  maxOpenWalletOrders?: number;
  /** Phase 4.3.3: enable provisional balances (provisional shares and sale proceeds are immediately reusable, bounded by these caps). Prefunded accounts only. Undefined = off (Phase 4 behaviour). */
  provisional?: ProvCfg | true;
  /** Phase 4.4: durable withdrawal locks (required for user-facing provisional trading) */
  locks?: LockStore;
  /** Hold (ms) before an order that would trade at once reaches the book, per market; 0 = none. For everybody, the market maker included. Post-only orders and cancels never wait, so a maker can correct its prices first. All checks are repeated after the hold. */
  takerHoldMs?: (marketId: string) => number;
  /** accounts whose resting orders are NOT kept over a restart: our own market makers, which quote afresh. Everybody else's orders are kept (recover()). */
  dropOnRestart?: (accountId: string) => boolean;
  /** tests */
  sleep?: (ms: number) => Promise<void>;
  /** called once for every match that entered settlement, and again for each such match replayed by recover(): the receiver must be idempotent (fill id) */
  onMatched?: (f: Fill, deltas: FillDelta[], marketId: string) => void;
}

export type Code =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN_MAKER'
  | 'RATE_LIMITED'
  | 'UNKNOWN_MARKET'
  | 'NOT_OPEN'
  | 'MARKET_CLOSED'
  | 'SOFT_CLOSE'
  | 'CONGESTED'
  | 'CUTOFF_UNREACHABLE'
  | 'QUEUE_LIMIT'
  | 'HALTED'
  | 'SETTLEMENT_UNAVAILABLE'
  | 'INSUFFICIENT_FUNDS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'BAD_REQUEST'
  | 'ACCOUNT_NOT_SYNCED'
  | string;
export type Result<T = object> = ({ ok: true } & T) | { ok: false; code: Code; message: string; retryAfterMs?: number };
export interface SubmitReq {
  clientOrderId: string;
  signed: SignedOrder;
  tif?: Tif;
  postOnly?: boolean;
}
export type OrderStatus = 'RESTING' | 'FILLED' | 'PARTIAL' | 'CANCELLED' | 'REJECTED';
export interface OrderView {
  hash: string;
  marketId: string;
  clientOrderId: string;
  order: Order;
  rem: bigint;
  filled: bigint;
  status: OrderStatus;
  reason?: string;
}
/** Execution states (Phase 4.3.3). Without provisional mode a fill is PENDING_SETTLEMENT from the match. With it: MATCHED (durably queued) -> PROVISIONAL (matched, usable under caps, NOT final) -> PENDING_SETTLEMENT (submitted to Stellar) -> SETTLED (confirmed, the only final success); REVERTED = undone because an ancestor failed; FAILED = refused by the chain. */
export type FillState = 'MATCHED' | 'PROVISIONAL' | 'PENDING_SETTLEMENT' | 'SETTLED' | 'REVERTED' | 'FAILED';
const LIVE_STATES: ReadonlySet<FillState> = new Set<FillState>(['MATCHED', 'PROVISIONAL', 'PENDING_SETTLEMENT']);
export interface FillView {
  fillId: string;
  marketId: string;
  kind: string;
  qty: bigint;
  price: bigint;
  state: FillState;
  makers: string[];
  reason?: string;
  matchedMs: number;
  settledMs?: number;
  tx?: string | null;
}
export type MarketStatus = 'PENDING' | 'OPEN' | 'SOFT_CLOSED' | 'CLOSED' | 'RESOLVED';
export type SvcEvent =
  | {
      type: 'book';
      marketId: string;
      seq: number;
      bids: { price: string; qty: string }[];
      asks: { price: string; qty: string }[];
    }
  | {
      type: 'order';
      accountId: string;
      hash: string;
      marketId: string;
      status: OrderStatus;
      rem: string;
      reason?: string;
    }
  | {
      type: 'fill';
      accountIds: string[];
      fillId: string;
      marketId: string;
      state: FillState;
      qty: string;
      price: string;
      reason?: string;
    }
  | { type: 'market'; marketId: string; status: MarketStatus };

interface Ledger {
  /** bumped whenever confirmed state changes locally (settlement, executed withdrawal); a chain read that started before the bump is stale */
  gen: number;
  /** recovered after a restart with unresolved fills: provisional proceeds are NOT spendable and nothing is withdrawable until every recovered fill is resolved and the account is resynced from the chain */
  quarantined?: boolean;
  /** cash the account has asked to withdraw (v6.1 timelocked request): excluded from every market allocation until it executes, is cancelled or expires */
  wd: Map<string, { amount: bigint; untilMs: number }>;
  confirmedCash: bigint;
  base: Map<string, [bigint, bigint]>;
  alloc: Map<string, bigint>;
  pend: Map<string, { market: string; d: FillDelta }>;
  synced: boolean;
  /** provisional cash moved OUT of the market that earned it (provOut) and INTO another market's engine (provIn); sum(provIn) <= sum(provOut) */
  provOut: Map<string, bigint>;
  provIn: Map<string, bigint>;
}
/** per market: what unfinished trades will still take from an account (amounts, not negative) */
type Owed = Map<string, { cash: bigint; sh: [bigint, bigint] }>;
/** Reservation state of one wallet order (buy: collateral credited to the engine ledger; sell: shares locked on-chain). */
interface WRes {
  hash: string;
  accountId: string;
  maker: string;
  marketId: string;
  order: Order;
  key: string;
  credit: bigint;
  consumed: bigint;
  pending: number;
  terminal: boolean;
  releasing: boolean;
  retries: number;
}
interface Mkt {
  /** fills regenerated from the market's journal at startup (deterministic): input of recover() */
  replay?: ReplayFill[];
  /** serialises durable enqueues so the settlement queue keeps MATCH order (a child fill must never be queued before its parent) */
  enqTail?: Promise<unknown>;
  cfg: MarketCfg;
  eng: Engine;
  gw?: Gateway;
  status: MarketStatus;
  bookSeq: number;
  halted: boolean;
  payout?: [number, number];
}
interface Acct extends AccountCfg {
  apiHash: Buffer;
  tokens: number;
  cTokens: number;
  lastRefill: number;
}

const sha = (s: string) => createHash('sha256').update(s).digest();
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export class OrderEntryService {
  readonly markets = new Map<string, Mkt>();
  private accts = new Map<string, Acct>();
  private byApi = new Map<string, string>();
  private byMaker = new Map<string, string>();
  private ledgers = new Map<string, Ledger>(); // key: maker
  private orders = new Map<string, OrderView & { accountId: string }>();
  private lastDropS = 0;
  private idem = new Map<string, { h: string; res: Result<object>; t: number }>();
  private clientIdx = new Map<string, string>(); // accountId|clientOrderId -> order hash
  private fills = new Map<string, FillView>();
  private listeners = new Set<(e: SvcEvent) => void>();
  private wres = new Map<string, WRes>();
  readonly walletStats = { reserved: 0, reserveRefused: 0, released: 0, releaseFailed: 0, orphanReleased: 0 };
  private idemInflight = new Map<string, { h: string; p: Promise<Result<object>> }>();
  private lastTs = 0;
  private halted: string | null = null;
  private consecutiveFailures = 0;
  chainHealthy = true;
  readonly stats = {
    submitted: 0,
    held: 0,
    accepted: 0,
    rejected: {} as Record<string, number>,
    cancels: 0,
    replaces: 0,
    fills: 0,
    settled: 0,
    failed: 0,
    duplicates: 0,
  };
  /** Phase 4.3.3 provisional layer (undefined = off). */
  readonly prov?: ProvisionalLedger;
  private readonly provCfg?: ProvCfg;
  private fillObj = new Map<string, Fill>();
  readonly provStats = {
    applied: 0,
    capRejected: 0,
    reverted: 0,
    cascaded: 0,
    anomalies: 0,
    /** F-80: settled debits whose shortfall was borrowed from the account's other market allocations */
    borrowed: 0,
    /** F-84: resting orders taken off the book because their owner neared the unsettled-trade cap */
    quotesWithdrawn: 0,
    maxDepth: 0,
    rejectedBy: {} as Record<string, number>,
  };
  constructor(readonly c: ServiceCfg) {
    if (c.provisional) {
      this.provCfg = c.provisional === true ? DEFAULT_PROV : c.provisional;
      this.prov = new ProvisionalLedger(this.provCfg);
    }
  }

  // ------------------------------------------------------------------ registry
  addMarket(cfg: MarketCfg): void {
    if (this.markets.has(cfg.id)) throw new Error(`market ${cfg.id} exists`);
    if (isListedId(cfg.id) || cfg.listed) {
      const r = cfg.listed;
      if (!r) throw new Error(`listed market ${cfg.id} needs its rules`);
      if (listedId(r) !== cfg.id) throw new Error(`rules do not belong to market ${cfg.id}`);
      if (r.cutoff !== cfg.cutoffS || r.takerFeeBps !== cfg.takerFeeBps || r.makerFeeBps !== cfg.makerFeeBps)
        throw new Error(`cutoff or fees of ${cfg.id} differ from its rules`);
    }
    // Two markets writing one journal destroy it for both. Ids of v6.7/v6.8 rounds and listed markets share their first characters, so a file name must contain the whole id.
    if (cfg.journalPath) {
      const p = path.resolve(cfg.journalPath);
      for (const o of this.markets.values())
        if (o.cfg.journalPath && path.resolve(o.cfg.journalPath) === p)
          throw new Error(`journal ${path.basename(p)} already belongs to market ${o.cfg.id}`);
    }
    const ac = this.c.admission.cfg;
    const soft = ac.mode === 'fixed' ? Math.ceil(ac.fixedLeadMs / 1000) : Math.ceil(ac.minLeadMs / 1000);
    const ecfg = {
      domain: this.c.domain,
      marketId: cfg.id,
      ...(cfg.feeModel ? { feeModel: cfg.feeModel } : {}),
      takerFeeBps: cfg.takerFeeBps,
      makerFeeBps: cfg.makerFeeBps,
      cutoff: cfg.cutoffS,
      softCloseS: soft,
      groupOf: (m: string) => this.groupOf(m),
    };
    let gw: Gateway | undefined;
    let eng: Engine;
    let replay: ReplayFill[] = [];
    if (cfg.journalPath) {
      gw = Gateway.open(cfg.journalPath, ecfg, cfg.journalNoFsync ? { noFsync: true } : {});
      replay = [...gw.fills];
      eng = gw.engine;
    } else eng = new Engine(ecfg);
    this.markets.set(cfg.id, { cfg, eng, gw, status: 'PENDING', bookSeq: 0, halted: false, replay });
    for (const L of this.ledgers.values()) L.gen++; // a chain read in flight does not know this market: it must start again
  }
  registerAccount(a: AccountCfg): void {
    if (this.accts.has(a.accountId)) throw new Error(`account ${a.accountId} exists`);
    if (this.byMaker.has(a.maker)) throw new Error('maker address already registered to another account');
    if (this.prov && a.kind === 'wallet')
      throw new Error('provisional mode serves prefunded accounts only (wallet reservations are parked, D-059)');
    const apiHash = sha(a.apiKey);
    const hk = apiHash.toString('hex');
    if (this.byApi.has(hk)) throw new Error('api key collision');
    this.accts.set(a.accountId, {
      ...a,
      apiKey: '',
      apiHash,
      tokens: this.c.burst ?? 50,
      cTokens: this.c.burst ?? 50,
      lastRefill: this.c.now(),
    });
    this.byApi.set(hk, a.accountId);
    this.byMaker.set(a.maker, a.accountId);
    this.ledgers.set(a.maker, {
      wd: new Map(),
      gen: 0,
      confirmedCash: 0n,
      base: new Map(),
      alloc: new Map(),
      pend: new Map(),
      synced: false,
      provOut: new Map(),
      provIn: new Map(),
    });
  }
  private groupOf(maker: string): string {
    const id = this.byMaker.get(maker);
    return id ? (this.accts.get(id)?.group ?? maker) : maker;
  }
  private auth(apiKey: string): Acct | null {
    if (typeof apiKey !== 'string' || apiKey.length < 8) return null;
    const h = sha(apiKey);
    const id = this.byApi.get(h.toString('hex'));
    if (!id) return null;
    const a = this.accts.get(id)!;
    return timingSafeEqual(a.apiHash, h) ? a : null;
  }
  /** Identity behind an API key (account id + maker address), or null. Used by the HTTP layer to scope event streams. */
  whoami(apiKey: string): { accountId: string; maker: string } | null {
    const a = this.auth(apiKey);
    return a ? { accountId: a.accountId, maker: a.maker } : null;
  }
  subscribe(fn: (e: SvcEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: SvcEvent) {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* a slow/broken subscriber must never affect trading */
      }
    }
  }

  /** Orders of this account that we took out in the last hour because the money or the shares for them were gone: the user is told (the page lists them). */
  takenOut(maker: string): OrderView[] {
    return [...this.orders.values()].filter(
      (o) =>
        o.order.maker === maker &&
        o.status === 'CANCELLED' &&
        (o.reason === 'UNFUNDED' || o.reason === 'FUNDING_LOST') &&
        (this.doneAt.get(o.hash) ?? 0) > this.c.now() - 3_600_000,
    );
  }
  /** Saves the state of the books with at least `min` new journal entries, so that the next start is quick. At most `most` at once (each one takes some milliseconds). */
  checkpoint(min: number, most = Infinity): number {
    let n = 0;
    for (const m of this.markets.values()) {
      if (n >= most) break;
      if (m.gw?.checkpoint(min)) n++;
    }
    return n;
  }
  // ------------------------------------------------------------------ time + market status
  private ts(): number {
    const t = Math.max(this.lastTs, Math.floor(this.c.now() / 1000));
    this.lastTs = t;
    return t;
  }
  private run(m: Mkt, ev: Ev): Effect[] {
    if (ev.t === 'TICK' && !m.eng.tickNeeded(ev.ts)) return [];
    /* nothing would change: no disk write (45 markets x one forced write per second blocked the whole server) */
    return m.gw ? m.gw.submit(ev) : m.eng.apply(ev);
  }
  /** Advances market clocks: open/soft-close/close transitions, expiry of orders. Call regularly (the HTTP server does). */
  private lastPruneS = 0;
  /** F-85 retention: finished orders (insertion order = time finished). Order views and idempotency answers are kept for `retainFinishedS`, then dropped; the durable record is the journal and the database.
   *  Safe after that: a repeated signed order is still refused by the engine (`seen` holds every accepted order hash until the order's own expiry, afterwards it is refused as EXPIRED) and by the contract. */
  private doneAt = new Map<string, number>();
  private dropFinished(): void {
    const before = this.c.now() - (this.c.retainFinishedS ?? 3600) * 1000;
    const keep = new Set<string>();
    for (const L of this.ledgers.values())
      for (const id of L.pend.keys()) {
        const f = this.fillObj.get(id);
        if (f) for (const o of [f.a.order, f.b.order]) keep.add(orderHash(this.c.domain, o, this.keyOf(o.maker)));
      }
    for (const [h, t] of this.doneAt) {
      if (t > before) break;
      if (keep.has(h)) continue;
      const ov = this.orders.get(h);
      if (ov) {
        this.clientIdx.delete(`${ov.accountId}|${ov.clientOrderId}`);
        this.orders.delete(h);
      }
      this.doneAt.delete(h);
    }
    for (const [k, v] of this.idem) {
      if (v.t > before) break;
      this.idem.delete(k);
    }
  }
  /** sizes of the in-memory tables (monitoring) */
  memoryTables(): Record<string, number> {
    let seen = 0,
      book = 0;
    for (const m of this.markets.values()) {
      seen += m.eng.seen.size;
      book += m.eng.orders.size;
    }
    return {
      orders: this.orders.size,
      done: this.doneAt.size,
      idem: this.idem.size,
      clientIdx: this.clientIdx.size,
      fills: this.fills.size,
      fillObj: this.fillObj.size,
      seen,
      book,
      wres: this.wres.size,
    };
  }
  tick(): void {
    const nowS = this.ts();
    this.expireWithdrawals();
    if (this.prov && nowS - this.lastPruneS >= (this.c.pruneEveryS ?? 15)) {
      this.lastPruneS = nowS;
      this.prov.prune();
    }
    if (nowS - this.lastDropS >= 30) {
      this.lastDropS = nowS;
      this.dropFinished();
    } // finished fills leave the dependency ledger (memory, and every plan() scans the account's list)
    for (const m of this.markets.values()) {
      const eff = this.run(m, { t: 'TICK', ts: nowS });
      this.afterEffects(m, eff, null);
      const prev = m.status;
      let next = prev;
      if (prev === 'RESOLVED') continue;
      if (nowS < m.cfg.opensAtS) next = 'PENDING';
      else if (nowS >= m.cfg.cutoffS) next = 'CLOSED';
      else if (m.eng.closed) next = 'SOFT_CLOSED';
      else next = 'OPEN';
      if (next !== prev) {
        m.status = next;
        this.emit({ type: 'market', marketId: m.cfg.id, status: next });
      }
    }
  }
  markResolved(marketId: string, payout: [number, number]): void {
    const m = this.markets.get(marketId);
    if (!m) return;
    m.status = 'RESOLVED';
    m.payout = payout;
    this.run(m, { t: 'CLOSE', ts: this.ts() });
    this.emit({ type: 'market', marketId, status: 'RESOLVED' });
  }
  /** Ends trading before the on-chain cutoff (e.g. a game starts early): every resting order is dropped, no new order is accepted. Journaled and one way. Matched trades still settle. */
  closeEarly(marketId: string): void {
    const m = this.markets.get(marketId);
    if (!m || m.eng.closed || m.status === 'RESOLVED') return;
    this.afterEffects(m, this.run(m, { t: 'CLOSE', ts: this.ts() }), null);
    this.tick1(m);
  }
  statusOf(marketId: string): string | null {
    return this.markets.get(marketId)?.status ?? null;
  }
  /** who has waiting orders in this market */
  restingMakers(marketId: string): Set<string> {
    return new Set([...(this.markets.get(marketId)?.eng.orders.values() ?? [])].map((o) => o.signed.order.maker));
  }
  /** Takes every resting order off one book without closing it (a game starts). Service-side like every DROP: it is not an on-chain cancellation. Journaled. Returns how many. */
  clearBook(marketId: string, reason: string): number {
    const m = this.markets.get(marketId);
    if (!m || m.eng.closed) return 0;
    const all = [...m.eng.orders.keys()];
    for (const hash of all) {
      const eff = this.run(m, { t: 'DROP', ts: this.ts(), hash, reason });
      void this.afterEffects(m, eff, null);
    }
    return all.length;
  }
  /** The chain paid out a finished market (`redeem_for`): turns the account's confirmed shares of it into confirmed cash, with the contract's own arithmetic. Call only after the payout is confirmed on-chain. Works while the account
   *  has unsettled trades in OTHER markets (a chain read would be refused then). Repeating it credits nothing: the shares are gone. Returns the amount, or null while a trade of this market is still unsettled. */
  creditPayout(accountId: string, marketId: string, payoutYes: number): bigint | null {
    const a = this.accts.get(accountId),
      m = this.markets.get(marketId);
    if (!a || !m || !Number.isInteger(payoutYes) || payoutYes < 0 || payoutYes > 1_000_000) return null;
    const L = this.ledgers.get(a.maker)!;
    L.gen++;
    /* a chain read in flight may have started before the payout */
    for (const p of L.pend.values()) if (p.market === marketId) return null;
    if (!L.synced) return 0n; // not read yet: the next sync reads the paid balance from the chain
    const [y, n] = L.base.get(marketId) ?? [0n, 0n];
    const amount = (y * BigInt(payoutYes) + n * BigInt(1_000_000 - payoutYes)) / S;
    L.gen++;
    L.base.set(marketId, [0n, 0n]);
    L.confirmedCash += amount;
    if (this.prov) {
      this.prov.setSettled(a.maker, cashAsset, this.prov.settledOf(a.maker, cashAsset) + amount);
      this.prov.setSettled(a.maker, shAsset(marketId, 0), 0n);
      this.prov.setSettled(a.maker, shAsset(marketId, 1), 0n);
    }
    this.pushSync(a, m);
    return amount;
  }
  /** accounts that still have confirmed shares of this market in our memory */
  holding(id: string): { accountId: string; maker: string }[] {
    const out: { accountId: string; maker: string }[] = [];
    for (const a of this.accts.values()) {
      const b = this.ledgers.get(a.maker)?.base.get(id);
      if (b && (b[0] !== 0n || b[1] !== 0n)) out.push({ accountId: a.accountId, maker: a.maker });
    }
    return out;
  }
  /** Forgets a finished market completely (book, fills, orders, balances per market). Refused (returns the reason) while anything of it is still open, so no money can be forgotten. */
  removeMarket(id: string): string | null {
    const m = this.markets.get(id);
    if (!m) return null;
    if (!m.eng.closed) return 'market is still open';
    if (this.c.settlement.marketBacklog(id) > 0) return 'trades are still settling';
    for (const [mk, L] of this.ledgers) {
      for (const p of L.pend.values()) if (p.market === id) return `unsettled trade of ${mk.slice(0, 8)}`;
      const b = L.base.get(id);
      if (b && (b[0] !== 0n || b[1] !== 0n)) return `${mk.slice(0, 8)} still holds shares`;
      if ((L.provOut.get(id) ?? 0n) !== 0n) return 'provisional cash is still lent out';
    }
    for (const [mk, L] of this.ledgers) {
      L.gen++;
      L.alloc.delete(id);
      L.base.delete(id);
      L.provOut.delete(id);
      L.provIn.delete(id);
      this.prov?.forget(mk, shAsset(id, 0));
      this.prov?.forget(mk, shAsset(id, 1));
    }
    for (const [h, o] of this.orders)
      if (o.marketId === id) {
        this.orders.delete(h);
        this.doneAt.delete(h);
        this.clientIdx.delete(`${o.accountId}|${o.clientOrderId}`);
      }
    for (const [f, v] of this.fills)
      if (v.marketId === id) {
        this.fills.delete(f);
        this.fillObj.delete(f);
      }
    m.gw?.journal.close();
    if (m.cfg.journalPath) dropCheckpoint(m.cfg.journalPath);
    this.markets.delete(id);
    return null;
  }
  haltAll(reason: string): void {
    this.halted = reason;
  }
  resume(): void {
    this.halted = null;
  }
  haltMarket(id: string, on = true): void {
    const m = this.markets.get(id);
    if (m) m.halted = on;
  }
  get haltReason(): string | null {
    return this.halted;
  }

  // ------------------------------------------------------------------ rate limiting
  private take(a: Acct, kind: 'order' | 'cancel'): number | null {
    const now = this.c.now();
    const el = Math.max(0, now - a.lastRefill);
    a.lastRefill = now;
    const rate = this.c.ratePerSec ?? 20,
      crate = this.c.cancelsPerSec ?? 40,
      cap = this.c.burst ?? 50;
    a.tokens = Math.min(cap, a.tokens + (el * rate) / 1000);
    a.cTokens = Math.min(cap, a.cTokens + (el * crate) / 1000);
    if (kind === 'order') {
      if (a.tokens >= 1) {
        a.tokens -= 1;
        return null;
      }
      return Math.ceil(((1 - a.tokens) / rate) * 1000);
    }
    if (a.cTokens >= 1) {
      a.cTokens -= 1;
      return null;
    }
    return Math.ceil(((1 - a.cTokens) / crate) * 1000);
  }

  // ------------------------------------------------------------------ account funding (confirmed = chain, pending = unconfirmed fills)
  /** Reads the account's confirmed balances from the chain. Refused while the account has unconfirmed fills (their effect would be double counted). */
  async syncAccount(accountId: string): Promise<Result<{ cash: string }>> {
    return this.readAccount(accountId, true);
  }
  /** `fund` = false: only reads the chain; recover() sets the money aside itself, for all orders at once */
  private async readAccount(accountId: string, fund: boolean): Promise<Result<{ cash: string }>> {
    const a = this.accts.get(accountId);
    if (!a) return rej('UNAUTHENTICATED', 'unknown account');
    const L = this.ledgers.get(a.maker)!;
    if (L.pend.size) return rej('ACCOUNT_NOT_SYNCED', 'account has unconfirmed fills; sync after they settle');
    const wallet = a.kind === 'wallet';
    // RACE GUARD (found by the crash fuzz): a chain read is async; if a settlement or withdrawal changes this account's ledger while the read is in flight, the read is STALE and must not overwrite it.
    let cash = 0n;
    const shr = new Map<string, [bigint, bigint]>();
    for (let attempt = 0; ; attempt++) {
      const g = L.gen;
      cash = 0n;
      shr.clear();
      if (wallet) {
        for (const w of this.wres.values()) if (w.maker === a.maker) cash += w.credit - w.consumed;
      } else cash = await this.c.chain.balance(a.maker);
      await Promise.all(
        [...this.markets.values()].map(async (m) => {
          const [y, n] = await Promise.all([
            this.c.chain.shares(m.cfg.id, a.maker, 0),
            this.c.chain.shares(m.cfg.id, a.maker, 1),
          ]);
          shr.set(m.cfg.id, [y, n]);
        }),
      );
      if (L.gen === g) break;
      if (attempt >= 5) return rej('ACCOUNT_NOT_SYNCED', 'account changed while syncing; retry');
      if (L.pend.size) return rej('ACCOUNT_NOT_SYNCED', 'account has unconfirmed fills; sync after they settle');
    }
    L.confirmedCash = cash;
    L.synced = true;
    L.provOut.clear();
    L.provIn.clear();
    this.prov?.setSettled(a.maker, cashAsset, cash);
    for (const m of this.markets.values()) {
      const [y, n] = shr.get(m.cfg.id)!;
      L.base.set(m.cfg.id, [y, n]);
      this.prov?.setSettled(a.maker, shAsset(m.cfg.id, 0), y);
      this.prov?.setSettled(a.maker, shAsset(m.cfg.id, 1), n);
    }
    if (!fund) return { ok: true, cash: cash.toString() };
    // after a RESTART the engines come back from their journals with resting orders but the in-memory ledger is empty: re-derive each market's allocation from what the
    // restored engine already holds for this maker (bounded by the confirmed cash), otherwise the first SYNC would zero the balance and prune funded orders
    if (wallet) {
      for (const m of this.markets.values()) {
        let v = 0n;
        for (const w of this.wres.values())
          if (w.maker === a.maker && w.marketId === m.cfg.id) v += w.credit - w.consumed;
        L.alloc.set(m.cfg.id, v);
      }
      for (const m of this.markets.values()) this.pushSync(a, m);
      return { ok: true, cash: cash.toString() };
    }
    for (const m of this.markets.values()) {
      if (L.alloc.has(m.cfg.id)) continue;
      const acc = m.eng.account(a.maker);
      if (acc && acc.balance > 0n) {
        let used = 0n;
        for (const v of L.alloc.values()) used += v;
        const room = cash - used;
        L.alloc.set(m.cfg.id, acc.balance < room ? acc.balance : room > 0n ? room : 0n);
      }
    }
    // never keep more allocated than the chain confirms (a withdrawal may have reduced it)
    let total = 0n;
    for (const v of L.alloc.values()) total += v;
    const room = cash - this.wdLocked(L);
    if (total > room) {
      for (const [mid, v] of L.alloc) {
        const cut = total - room < v ? total - room : v;
        L.alloc.set(mid, v - cut);
        total -= cut;
        if (total <= room) break;
      }
    }
    for (const m of this.markets.values()) this.pushSync(a, m);
    return { ok: true, cash: cash.toString() };
  }
  /** Engine view of one maker in one market: confirmed base + only the pending OUTFLOWS (unconfirmed proceeds and unconfirmed shares are not spendable). */
  /** F-80 diagnostics: a compact, redacted snapshot of an account's ledger at the moment an accounting anomaly is detected (written through the service log; no keys, no secrets). */
  private diag(kind: string, a: Acct, L: Ledger, extra: Record<string, string>): void {
    const alloc = [...L.alloc].map(([m, v]) => `${m.slice(0, 6)}=${v}`).join(',');
    const pend = [...L.pend]
      .map(([id, p]) => `${id.slice(0, 6)}:${p.market.slice(0, 6)}:c${p.d.cash}:s${p.d.sh0}`)
      .join(',');
    const eng = [...this.markets.values()]
      .map((mk) => `${mk.cfg.id.slice(0, 6)}=avail${mk.eng.available(a.maker).cash}`)
      .join(',');
    log(
      'error',
      `DIAG ${kind} ${a.accountId} confirmed=${L.confirmedCash} synced=${L.synced} alloc[${alloc}] pend[${pend}] engine[${eng}] provOut[${[...L.provOut].map(([m, v]) => `${m.slice(0, 6)}=${v}`).join(',')}] provIn[${[...L.provIn].map(([m, v]) => `${m.slice(0, 6)}=${v}`).join(',')}] ${JSON.stringify(extra)}`,
    );
  }
  private pushSync(a: Acct, m: Mkt): void {
    const L = this.ledgers.get(a.maker)!;
    let cash = L.alloc.get(m.cfg.id) ?? 0n;
    const b = L.base.get(m.cfg.id) ?? [0n, 0n];
    let s0 = b[0],
      s1 = b[1];
    if (!this.prov) {
      for (const p of L.pend.values())
        if (p.market === m.cfg.id) {
          if (p.d.cash < 0n) cash += p.d.cash;
          if (p.d.sh0 < 0n) s0 += p.d.sh0;
          if (p.d.sh1 < 0n) s1 += p.d.sh1;
        }
    } else {
      // provisional mode: unconfirmed inflows ARE spendable (bounded); every pending delta applies
      let pos = 0n;
      for (const p of L.pend.values())
        if (p.market === m.cfg.id) {
          if (p.d.cash < 0n) cash += p.d.cash;
          else pos += p.d.cash;
          s0 += p.d.sh0;
          s1 += p.d.sh1;
        }
      /* a quarantined account cannot place orders, so its (consistent, uncapped) provisional view cannot be spent */
      cash +=
        (L.quarantined || pos < this.provCfg!.maxExposure ? pos : this.provCfg!.maxExposure) -
        (L.provOut.get(m.cfg.id) ?? 0n) +
        (L.provIn.get(m.cfg.id) ?? 0n);
      // F-66: the dependency ledger classifies a debit as funded by CONFIRMED cash when the account's total confirmed cash covers it, but this market's engine may have funded it from a
      // provisional credit that later vanished (its parent failed). The cash really exists on-chain: move it into this market from the account's confirmed pool (unallocated first, then idle
      // confirmed allocations elsewhere). If even that cannot cover the debit the fill is genuinely unbacked: clamp, count an anomaly and never push a negative balance (fail closed).
      if (cash < 0n) {
        const got = this.coverDeficit(a, L, m, -cash);
        cash += got;
        if (cash < 0n) {
          this.provStats.anomalies++;
          log(
            'error',
            `unbacked debit for ${a.accountId} in ${m.cfg.id.slice(0, 8)}: ${(-cash).toString()} short after funding from the confirmed pool`,
          );
          cash = 0n;
        }
      }
    }
    if (m.eng.upToDate(a.maker, a.tradingKey, cash, s0, s1)) return; // no entry
    const eff = this.run(m, {
      t: 'SYNC',
      ts: this.ts(),
      maker: a.maker,
      key: a.tradingKey,
      balance: cash.toString(),
      shares0: s0.toString(),
      shares1: s1.toString(),
    });
    this.afterEffects(m, eff, null);
  }
  /** Confirmed cash of this account sitting idle in market `o` (not reserved by an order, not provisional): safe to move elsewhere. */
  private idleConfirmed(L: Ledger, o: Mkt, a: Acct): bigint {
    let av = o.eng.available(a.maker).cash;
    if (this.prov)
      av -= this.exposedPos(L, o.cfg.id) - (L.provOut.get(o.cfg.id) ?? 0n) + (L.provIn.get(o.cfg.id) ?? 0n);
    const al = L.alloc.get(o.cfg.id) ?? 0n;
    if (av <= 0n) return 0n;
    return av < al ? av : al;
  }
  /** Move up to `need` of the account's confirmed cash into market `m`'s allocation (unallocated pool first, then idle allocations elsewhere). Returns the amount moved. Never creates cash: total allocation stays <= confirmed cash. */
  /** F-80: a SETTLED debit is real: the chain already took the cash (a parentless fill is funded by confirmed cash, so it is valid on-chain whatever else is pending). If this market's allocation cannot cover it
   *  and every other market's confirmed cash is already promised to its own pending fills (those carry provisional parents and can only settle AFTER the credits that fund them), take the shortfall from any other
   *  market's allocation. Total allocation never exceeds confirmed cash; the lender re-syncs (its pending debits are re-funded when the credits settle, by the same rule in the other direction). Never creates cash. */
  private borrowForSettledDebit(a: Acct, L: Ledger, m: Mkt, need: bigint): bigint {
    let got = 0n;
    for (const o of this.markets.values()) {
      if (o === m || got >= need) continue;
      const al = L.alloc.get(o.cfg.id) ?? 0n;
      if (al <= 0n) continue;
      const t = al < need - got ? al : need - got;
      L.alloc.set(o.cfg.id, al - t);
      L.alloc.set(m.cfg.id, (L.alloc.get(m.cfg.id) ?? 0n) + t);
      got += t;
      // the debit had been funded by provisional cash lent to this market; it is now paid with the lender's CONFIRMED cash, so the provisional claim goes back to the lender (swap, sums unchanged). Without this the lender is short twice.
      const claim = L.provIn.get(m.cfg.id) ?? 0n,
        back = claim < t ? claim : t;
      if (back > 0n) {
        L.provIn.set(m.cfg.id, claim - back);
        const lent = L.provOut.get(o.cfg.id) ?? 0n,
          undo = lent < back ? lent : back;
        if (undo > 0n) L.provOut.set(o.cfg.id, lent - undo);
        if (back > undo) L.provIn.set(o.cfg.id, (L.provIn.get(o.cfg.id) ?? 0n) + back - undo);
      }
    }
    if (got > 0n) this.provStats.borrowed++;
    return got;
  }
  private coverDeficit(a: Acct, L: Ledger, m: Mkt, need: bigint): bigint {
    let got = 0n;
    const free = this.unallocated(L);
    if (free > 0n) {
      const t = free < need ? free : need;
      L.alloc.set(m.cfg.id, (L.alloc.get(m.cfg.id) ?? 0n) + t);
      got += t;
    }
    if (got < need)
      for (const o of this.markets.values()) {
        if (o === m) continue;
        const idle = this.idleConfirmed(L, o, a);
        if (idle <= 0n) continue;
        const t = idle < need - got ? idle : need - got;
        L.alloc.set(o.cfg.id, (L.alloc.get(o.cfg.id) ?? 0n) - t);
        L.alloc.set(m.cfg.id, (L.alloc.get(m.cfg.id) ?? 0n) + t);
        got += t;
        this.pushSync(a, o);
        if (got >= need) break;
      }
    // committed debits (matched fills) outrank resting orders: if the confirmed cash is all tied up in the account's OTHER resting buy orders (they were funded by a provisional credit that vanished), cancel the newest of them to release it
    if (got < need)
      for (const o of this.markets.values()) {
        if (o === m) continue;
        const buys = o.eng
          .openOrders(a.maker)
          .filter((r) => r.order.side === 0)
          .reverse();
        for (const r of buys) {
          if (got >= need) break;
          const eff = this.run(o, { t: 'DROP', ts: this.ts(), hash: r.hash, reason: 'FUNDING_LOST' });
          void this.afterEffects(o, eff, null);
          const ov = this.orders.get(r.hash);
          if (ov && ov.status !== 'FILLED') {
            ov.status = 'CANCELLED';
            ov.reason = 'FUNDING_LOST';
            this.emitOrder(ov);
          }
          const idle = this.idleConfirmed(L, o, a);
          if (idle <= 0n) continue;
          const t = idle < need - got ? idle : need - got;
          L.alloc.set(o.cfg.id, (L.alloc.get(o.cfg.id) ?? 0n) - t);
          L.alloc.set(m.cfg.id, (L.alloc.get(m.cfg.id) ?? 0n) + t);
          got += t;
          this.pushSync(a, o);
        }
      }
    return got;
  }
  private wdLocked(L: Ledger): bigint {
    let t = 0n;
    for (const w of L.wd.values()) t += w.amount;
    return t;
  }
  private unallocated(L: Ledger): bigint {
    let t = 0n;
    for (const v of L.alloc.values()) t += v;
    return L.confirmedCash - t - this.wdLocked(L);
  }
  /** Make sure the engine of `m` can cover `needCash` for this maker, moving idle confirmed cash from the account's pool (or from idle allocations in other markets). */
  private ensureCash(a: Acct, m: Mkt, so: SignedOrder): boolean {
    const L = this.ledgers.get(a.maker)!;
    const req = m.eng.requirement(so);
    if (so.order.side !== 0) return true;
    const have = m.eng.available(a.maker).cash;
    if (have >= req.cash) return true;
    let short = req.cash - have;
    let free = this.unallocated(L);
    if (free < short) {
      // reclaim idle allocation from other markets (cash not reserved by any resting order there)
      for (const o of this.markets.values()) {
        if (o === m) continue;
        let av = o.eng.available(a.maker).cash;
        if (this.prov)
          av -= this.exposedPos(L, o.cfg.id) - (L.provOut.get(o.cfg.id) ?? 0n) + (L.provIn.get(o.cfg.id) ?? 0n);
        /* only CONFIRMED idle cash may be reclaimed: engine availability also contains provisional credits, which can vanish on a failed parent (found by the 4.3.3 local benchmark) */
        const al = L.alloc.get(o.cfg.id) ?? 0n;
        const take = av < al ? av : al;
        if (take > 0n) {
          L.alloc.set(o.cfg.id, al - take);
          this.pushSync(a, o);
          free += take;
          if (free >= short) break;
        }
      }
    }
    if (free >= short) {
      L.alloc.set(m.cfg.id, (L.alloc.get(m.cfg.id) ?? 0n) + short);
      this.pushSync(a, m);
      return true;
    }
    if (!this.prov || L.quarantined) return false;
    // provisional route: confirmed idle cash first, the rest from provisional proceeds (earned here or in other markets), bounded by the exposure cap
    const needP = short - (free > 0n ? free : 0n);
    let pool = this.provPool(L);
    if (pool < needP)
      for (const o of this.markets.values()) {
        if (o === m) continue;
        const av = o.eng.available(a.maker).cash;
        const room = this.exposedPos(L, o.cfg.id) - (L.provOut.get(o.cfg.id) ?? 0n);
        const mv = av < room ? av : room;
        if (mv > 0n) {
          L.provOut.set(o.cfg.id, (L.provOut.get(o.cfg.id) ?? 0n) + mv);
          pool += mv;
          this.pushSync(a, o);
          if (pool >= needP) break;
        }
      }
    if (pool < needP) return false;
    if (free > 0n) L.alloc.set(m.cfg.id, (L.alloc.get(m.cfg.id) ?? 0n) + free);
    L.provIn.set(m.cfg.id, (L.provIn.get(m.cfg.id) ?? 0n) + needP);
    this.pushSync(a, m);
    return true;
  }
  private provPool(L: Ledger): bigint {
    let o = 0n,
      i = 0n;
    for (const v of L.provOut.values()) o += v;
    for (const v of L.provIn.values()) i += v;
    return o - i;
  }
  private posCash(L: Ledger, market: string): bigint {
    let t = 0n;
    for (const p of L.pend.values()) if (p.market === market && p.d.cash > 0n) t += p.d.cash;
    return t;
  }
  private exposedPos(L: Ledger, market: string): bigint {
    const p = this.posCash(L, market);
    if (L.quarantined) return p;
    const cap = this.provCfg?.maxExposure ?? 0n;
    return p < cap ? p : cap;
  }
  /** Re-establish provOut/provIn after a pending fill left the ledger. `settled`: the credit became confirmed cash (move it into the confirmed pool/targets); otherwise it vanished (revert). */
  private normalize(L: Ledger, settled: boolean): void {
    for (const [mid, out] of [...L.provOut]) {
      const ok = this.exposedPos(L, mid);
      if (out <= ok) continue;
      let excess = out - ok;
      L.provOut.set(mid, ok);
      if (settled) {
        const al = L.alloc.get(mid) ?? 0n;
        const take = al <= 0n ? 0n : al < excess ? al : excess;
        L.alloc.set(mid, al - take);
      }
      for (const [x, v] of L.provIn) {
        if (excess <= 0n) break;
        const c = v < excess ? v : excess;
        L.provIn.set(x, v - c);
        if (settled) L.alloc.set(x, (L.alloc.get(x) ?? 0n) + c);
        excess -= c;
      }
    }
    let pool = this.provPool(L);
    if (pool < 0n)
      for (const [x, v] of L.provIn) {
        if (pool >= 0n) break;
        const c = v < -pool ? v : -pool;
        L.provIn.set(x, v - c);
        pool += c;
      }
  }

  // ------------------------------------------------------------------ order entry
  async submit(
    apiKey: string,
    req: SubmitReq,
  ): Promise<
    Result<{
      hash: string;
      status: OrderStatus;
      rem: string;
      fills: string[];
      /** where the order stands in the market's journal */
      at?: { entry: number; entryHash: string };
      duplicate?: boolean;
      effects: string[];
    }>
  > {
    this.stats.submitted++;
    const a = this.auth(apiKey);
    if (!a) return this.fail('UNAUTHENTICATED', 'invalid API key');
    const wait = this.take(a, 'order');
    if (wait !== null) return this.fail('RATE_LIMITED', 'too many orders', wait);
    if (this.ledgers.get(a.maker)?.quarantined)
      return this.fail(
        'ACCOUNT_NOT_SYNCED',
        'account is recovering after a restart: new orders are accepted once its recovered fills have settled (cancels and reads still work)',
      );
    if (
      !req ||
      typeof req.clientOrderId !== 'string' ||
      !req.clientOrderId ||
      req.clientOrderId.length > 64 ||
      !req.signed?.order
    )
      return this.fail('BAD_REQUEST', 'clientOrderId (<=64 chars) and signed order required');
    const ph = sha(enc({ s: req.signed, t: req.tif ?? 'GTC', p: !!req.postOnly })).toString('hex');
    const ik = `${a.accountId}|${req.clientOrderId}`;
    const prev = this.idem.get(ik);
    if (prev) {
      if (prev.h !== ph) return this.fail('IDEMPOTENCY_CONFLICT', 'clientOrderId already used with a different order');
      this.stats.duplicates++;
      return { ...(prev.res as object), duplicate: true } as never;
    }
    // a concurrent duplicate (same clientOrderId while the first request is still being processed) waits for the first result instead of racing it
    const fly = this.idemInflight.get(ik);
    if (fly) {
      if (fly.h !== ph) return this.fail('IDEMPOTENCY_CONFLICT', 'clientOrderId already used with a different order');
      const r0 = await fly.p;
      this.stats.duplicates++;
      return r0.ok ? ({ ...(r0 as object), duplicate: true } as never) : r0;
    }
    const pr = this.submitInner(a, req);
    this.idemInflight.set(ik, { h: ph, p: pr as Promise<Result<object>> });
    let res: Awaited<typeof pr>;
    try {
      res = await pr;
    } finally {
      this.idemInflight.delete(ik);
    } // only SUCCESSFUL submissions are remembered: a transient refusal (congestion, rate limit) may be retried with the same clientOrderId
    if (res.ok) {
      this.idem.set(ik, { h: ph, res: res as Result<object>, t: this.c.now() });
      if (this.idem.size > 200_000) this.idem.delete(this.idem.keys().next().value as string);
    }
    return res;
  }

  /** F-84: an account close to its unsettled-trade cap must stop trading BEFORE the cap: a match beyond it is voided by the provisional ledger, which the counterparty sees as "matched, then cancelled".
   *  The cap itself is unchanged and still enforced by the ledger; the reserve covers several resting orders of the account being hit by one incoming order. */
  private nearPendingLimit(maker: string): boolean {
    const cap = this.provCfg?.maxPendingPerUser;
    return cap !== undefined && this.prov!.pendingCount(maker) >= cap - Math.min(20, Math.floor(cap / 4));
  }
  /** F-87: the same rule for the fan-out cap (at most maxChildren trades may lean on one unfinished sale). An order that needs provisional funding is refused, and resting orders that would need it are withdrawn, while the
   *  account still has RESERVE free slots; orders covered by confirmed balance are never affected. */
  private fanoutBlocked(maker: string, marketId: string, o: { side: 0 | 1; outcome: 0 | 1 }, need: bigint): boolean {
    const asset = o.side === 0 ? cashAsset : shAsset(marketId, o.outcome);
    return (
      (this.prov!.childSlots(maker, asset) <= Math.floor((this.provCfg!.maxChildren ?? 6) / 3) ||
        this.prov!.creditDepth(maker, asset) >= this.provCfg!.maxDepth) /* the same rule for the chain-length cap */ &&
      this.prov!.settledCapacity(maker, asset) < need
    );
  }
  private withdrawFanoutQuotes(maker: string): void {
    for (const m of this.markets.values())
      for (const r of m.eng.openOrders(maker)) {
        const q = m.eng.requirement({ order: { ...r.order, qty: r.rem }, sig: '' } as SignedOrder);
        if (
          !this.fanoutBlocked(
            maker,
            m.cfg.id,
            r.order as { side: 0 | 1; outcome: 0 | 1 },
            r.order.side === 0 ? q.cash : r.rem,
          )
        )
          continue;
        const eff = this.run(m, { t: 'DROP', ts: this.ts(), hash: r.hash, reason: 'PENDING_LIMIT' });
        void this.afterEffects(m, eff, null);
        const ov = this.orders.get(r.hash);
        if (ov && ov.status !== 'FILLED') {
          ov.status = 'CANCELLED';
          ov.reason = 'PENDING_LIMIT';
          this.emitOrder(ov);
        }
        this.provStats.quotesWithdrawn++;
      }
  }
  /** Takes the account's resting orders off every book (service-side only: like every DROP this is not an on-chain cancellation; the owner may quote again once trades settle). */
  private withdrawQuotes(maker: string): void {
    for (const m of this.markets.values())
      for (const r of m.eng.openOrders(maker)) {
        const eff = this.run(m, { t: 'DROP', ts: this.ts(), hash: r.hash, reason: 'PENDING_LIMIT' });
        void this.afterEffects(m, eff, null);
        const ov = this.orders.get(r.hash);
        if (ov && ov.status !== 'FILLED') {
          ov.status = 'CANCELLED';
          ov.reason = 'PENDING_LIMIT';
          this.emitOrder(ov);
        }
        this.provStats.quotesWithdrawn++;
      }
  }
  private async submitInner(
    a: Acct,
    req: SubmitReq,
    held = false,
  ): Promise<
    Result<{
      hash: string;
      status: OrderStatus;
      rem: string;
      fills: string[];
      /** where the order stands in the market's journal */
      at?: { entry: number; entryHash: string };
      effects: string[];
    }>
  > {
    const o = req.signed.order;
    const m = this.markets.get(o.marketId);
    if (!m) return this.fail('UNKNOWN_MARKET', 'unknown market');
    if (o.maker !== a.maker) return this.fail('FORBIDDEN_MAKER', 'the order maker is not the authenticated account'); // a key can only trade for its own account
    if (this.halted) return this.fail('HALTED', `trading halted: ${this.halted}`);
    if (m.halted) return this.fail('HALTED', 'market halted');
    const nowMs = this.c.now();
    this.tick1(m);
    if (m.status === 'PENDING') return this.fail('NOT_OPEN', 'market not open yet');
    if (m.status === 'SOFT_CLOSED')
      return this.fail(
        'SOFT_CLOSE',
        'market is in its soft-close window: no new orders so queued fills can still settle before the cutoff',
      );
    if (m.status !== 'OPEN') return this.fail('MARKET_CLOSED', `market ${m.status.toLowerCase()}`);
    const L = this.ledgers.get(a.maker)!;
    if (!L.synced) {
      const r = await this.syncAccount(a.accountId);
      if (!r.ok) return r as never;
    }
    if (this.prov && this.nearPendingLimit(a.maker))
      return this.fail('QUEUE_LIMIT', 'too many of your trades are still settling; retry shortly', 3000);
    if (
      this.prov &&
      this.fanoutBlocked(a.maker, o.marketId, o, o.side === 0 ? m.eng.requirement(req.signed).cash : o.qty)
    )
      return this.fail('QUEUE_LIMIT', 'the sale that funds this order is still settling; retry shortly', 3000);
    // ---- admission control against the live settlement backlog (F-33)
    const aggressive = m.eng.marketable(o);
    if (aggressive && !req.postOnly && !held) {
      const ms = this.c.takerHoldMs?.(o.marketId) ?? 0;
      if (ms > 0) {
        this.stats.held++;
        await (this.c.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
        return this.submitInner(a, req, true);
      }
    }
    const dec = this.c.admission.admit(o.marketId, nowMs, m.cfg.cutoffS * 1000);
    if (!dec.ok && (dec.reason !== 'CONGESTED' || aggressive))
      return this.fail(
        dec.reason,
        `settlement admission: ${dec.reason} (eta ${Math.round(dec.etaMs)} ms)`,
        dec.reason === 'CONGESTED' ? Math.min(dec.etaMs, 30_000) : undefined,
      );
    const un = this.c.settlement.marketBacklog(o.marketId),
      unG = this.c.settlement.totalBacklog();
    if (
      aggressive &&
      (un >= (m.cfg.maxUnsettledFills ?? this.c.maxUnsettledPerMarket ?? 2000) ||
        unG >= (this.c.maxUnsettledGlobal ?? 8000))
    )
      return this.fail('QUEUE_LIMIT', 'settlement queue limit reached', 5000);
    if (aggressive && (!this.chainHealthy || this.consecutiveFailures >= (this.c.failureBreaker ?? 5)))
      return this.fail('SETTLEMENT_UNAVAILABLE', 'settlement path unhealthy; aggressive orders refused', 10_000);
    // ---- wallet accounts: the order's collateral/shares are RESERVED ON-CHAIN before the order is admitted (an allowance or a balance check is not a guarantee)
    const walletMode = a.kind === 'wallet';
    if (walletMode !== isWalletOrder(o))
      return this.fail(
        'BAD_REQUEST',
        walletMode
          ? 'wallet accounts must sign wallet-funded orders (flags bit 1)'
          : 'the wallet flag is only valid for wallet accounts',
      );
    // Minimum order value (approved 1 USDC, D-074): applies at ORDER ENTRY only, on markets that charge a fee (a zero-fee Testnet market has no minimum unless configured).
    // Residual orders: a partially filled resting order keeps resting below the minimum (it was admitted whole; fills are never rejected for size), and an IOC remainder is simply cancelled.
    const minValue =
      this.c.minOrderValue ?? ((m.cfg.takerFeeBps ?? 0) + (m.cfg.makerFeeBps ?? 0) > 0 ? MIN_ORDER_VALUE_USDC : 0n);
    if (minValue > 0n && orderValue(o.price, o.qty) < minValue)
      return this.fail(
        'BELOW_MIN_ORDER_VALUE',
        `order value ${orderValue(o.price, o.qty)} is below the minimum ${minValue} (base units)`,
      );
    let wr: WRes | null = null;
    if (walletMode) {
      const r = await this.walletAdmit(a, m, req.signed);
      if (!r.ok) return r as never;
      wr = r.res;
    }
    // ---- cross-market collateral reservation
    if (!this.ensureCash(a, m, req.signed))
      return this.fail(
        'INSUFFICIENT_FUNDS',
        'confirmed available balance does not cover this order across all markets',
      );
    // ---- deterministic engine: signature, funds, fee cap, self-trade (also across accounts under common control)
    const eff = this.run(m, {
      t: 'ORDER',
      ts: this.ts(),
      signed: req.signed,
      tif: req.tif ?? 'GTC',
      postOnly: !!req.postOnly,
    });
    const at = m.gw?.journal.last; // read at once: the next entry may follow in the same moment
    const rejected = eff.find((e) => e.e === 'REJECTED') as Extract<Effect, { e: 'REJECTED' }> | undefined;
    if (rejected) {
      if (wr) {
        wr.terminal = true;
        this.walletMaybeRelease(wr);
      }
      return this.fail(rejected.reason, `engine refused the order: ${rejected.reason}`);
    }
    const hash = (eff.find((e) => e.e === 'ACCEPTED') as Extract<Effect, { e: 'ACCEPTED' }>).hash;
    this.orders.set(hash, {
      hash,
      marketId: o.marketId,
      clientOrderId: req.clientOrderId,
      order: o,
      rem: o.qty,
      filled: 0n,
      status: 'RESTING',
      accountId: a.accountId,
    });
    this.clientIdx.set(`${a.accountId}|${req.clientOrderId}`, hash);
    const fillIds = await this.afterEffects(m, eff, a);
    this.stats.accepted++;
    const ov = this.orders.get(hash)!;
    return {
      ok: true,
      hash,
      status: ov.status,
      rem: ov.rem.toString(),
      fills: fillIds,
      ...(at ? { at } : {}),
      effects: eff.map((e) => e.e),
    };
  }
  private tick1(m: Mkt) {
    const nowS = this.ts();
    const eff = this.run(m, { t: 'TICK', ts: nowS });
    void this.afterEffects(m, eff, null);
    if (m.status !== 'RESOLVED') {
      const next: MarketStatus =
        nowS < m.cfg.opensAtS ? 'PENDING' : nowS >= m.cfg.cutoffS ? 'CLOSED' : m.eng.closed ? 'SOFT_CLOSED' : 'OPEN';
      if (next !== m.status) {
        m.status = next;
        this.emit({ type: 'market', marketId: m.cfg.id, status: next });
      }
    }
  }

  /** Cancels one order. The cancel must be signed by the account's trading key (the service cannot cancel on its own authority except through halt/expiry). */
  async cancel(
    apiKey: string,
    req: { marketId: string; hash?: string; clientOrderId?: string; sig: string },
  ): Promise<Result<{ hash: string }>> {
    const a = this.auth(apiKey);
    if (!a) return this.fail('UNAUTHENTICATED', 'invalid API key');
    const wait = this.take(a, 'cancel');
    if (wait !== null) return this.fail('RATE_LIMITED', 'too many cancels', wait);
    const m = this.markets.get(req.marketId);
    if (!m) return this.fail('UNKNOWN_MARKET', 'unknown market');
    const hash = req.hash ?? this.clientIdx.get(`${a.accountId}|${req.clientOrderId}`);
    if (!hash) return this.fail('BAD_REQUEST', 'hash or clientOrderId required');
    const ov = this.orders.get(hash);
    if (!ov || ov.accountId !== a.accountId) return this.fail('FORBIDDEN_MAKER', 'not your order or unknown order');
    this.stats.cancels++;
    const eff = this.run(m, { t: 'CANCEL', ts: this.ts(), hash, sig: req.sig });
    const rj = eff.find((e) => e.e === 'REJECTED') as Extract<Effect, { e: 'REJECTED' }> | undefined;
    if (rj) return this.fail(rj.reason, `cancel refused: ${rj.reason}`);
    await this.afterEffects(m, eff, a);
    return { ok: true, hash };
  }
  /** Cancel + new order as one request: the new order is only attempted if the cancel succeeded (an already-filled order cannot be replaced). */
  async replace(
    apiKey: string,
    req: { marketId: string; cancelHash: string; cancelSig: string; next: SubmitReq },
  ): Promise<Result<{ cancelled: string; order: object }>> {
    this.stats.replaces++;
    const c = await this.cancel(apiKey, { marketId: req.marketId, hash: req.cancelHash, sig: req.cancelSig });
    if (!c.ok) return c;
    const n = await this.submit(apiKey, req.next);
    if (!n.ok)
      return {
        ok: false,
        code: n.code,
        message: `old order cancelled, replacement refused: ${n.message}`,
        ...(n.retryAfterMs ? { retryAfterMs: n.retryAfterMs } : {}),
      };
    return { ok: true, cancelled: req.cancelHash, order: n };
  }

  // ------------------------------------------------------------------ effects -> records, ledgers, settlement
  private async afterEffects(m: Mkt, eff: Effect[], by: Acct | null): Promise<string[]> {
    const fillIds: string[] = [];
    let bookChanged = eff.length > 0;
    const jobs: (() => Promise<void>)[] = [];
    for (const e of eff) {
      if (e.e === 'RESTING') this.setOrder(e.hash, 'RESTING', e.rem);
      else if (e.e === 'CANCELLED') {
        const w = this.wres.get(e.hash);
        if (w) {
          w.terminal = true;
          this.walletMaybeRelease(w);
        }
        const ov = this.orders.get(e.hash);
        this.setOrder(e.hash, ov && ov.filled > 0n && e.rem === 0n ? 'FILLED' : 'CANCELLED', e.rem, e.reason);
      } else if (e.e === 'FILL') {
        const f = e.fill;
        this.stats.fills++;
        fillIds.push(f.fillId);
        for (const o of [f.a.order, f.b.order])
          if (isWalletOrder(o)) {
            const w = this.wres.get(orderHash(this.c.domain, o, this.keyOf(o.maker)));
            if (w) w.pending++;
          }
        const makers = [f.a.order.maker, f.b.order.maker];
        const fv: FillView = {
          fillId: f.fillId,
          marketId: m.cfg.id,
          kind: f.kind,
          qty: f.qty,
          price: f.price,
          state: this.prov ? 'MATCHED' : 'PENDING_SETTLEMENT',
          makers,
          matchedMs: this.c.now(),
        };
        this.fills.set(f.fillId, fv);
        let provReject: string | null = null;
        if (this.prov) {
          // admit the fill into the provisional ledger BEFORE it can be spent or queued; caps refuse it (never an unbacked or unbounded dependency)
          const ds: Delta[] = [];
          for (const d of e.deltas ?? []) {
            if (d.cash !== 0n) ds.push({ user: d.maker, asset: cashAsset, amount: d.cash });
            if (d.sh0 !== 0n) ds.push({ user: d.maker, asset: shAsset(m.cfg.id, 0), amount: d.sh0 });
            if (d.sh1 !== 0n) ds.push({ user: d.maker, asset: shAsset(m.cfg.id, 1), amount: d.sh1 });
          }
          const r = this.prov.apply({ id: f.fillId, market: m.cfg.id, deltas: ds, seq: f.seq });
          if (r.ok) {
            this.provStats.applied++;
            if (r.depth > this.provStats.maxDepth) this.provStats.maxDepth = r.depth;
            this.fillObj.set(f.fillId, f);
          } else {
            provReject = r.reason;
            this.provStats.capRejected++;
            this.provStats.rejectedBy[r.reason] = (this.provStats.rejectedBy[r.reason] ?? 0) + 1;
          }
        }
        if (!provReject)
          for (const d of e.deltas ?? []) {
            const L = this.ledgers.get(d.maker);
            if (L) L.pend.set(f.fillId, { market: m.cfg.id, d });
          }
        if (provReject) {
          // refused before queueing: nothing was ever submitted, the fill is void and both orders leave the book
          fv.state = 'REVERTED';
          fv.reason = `PROV_${provReject}`;
          this.stats.failed++;
          const vi = fillIds.indexOf(f.fillId);
          if (vi >= 0) fillIds.splice(vi, 1); // a voided match is NOT a fill: the submit response must not list it (F-70)
          for (const o of [f.a.order, f.b.order]) {
            const h = orderHash(this.c.domain, o, this.keyOf(o.maker));
            const eff2 = this.run(m, { t: 'DROP', ts: this.ts(), hash: h, reason: `PROVISIONAL_${provReject}` });
            void eff2;
            const ov = this.orders.get(h);
            if (ov && ov.status !== 'FILLED') {
              ov.status = 'CANCELLED';
              ov.reason = `PROVISIONAL_${provReject}`;
              this.emitOrder(ov);
            }
          }
          for (const mk of makers) {
            const ac = this.accts.get(this.byMaker.get(mk) ?? '');
            if (ac) this.pushSync(ac, m);
          }
          this.emit({
            type: 'fill',
            accountIds: makers.map((x) => this.byMaker.get(x) ?? ''),
            fillId: f.fillId,
            marketId: m.cfg.id,
            state: 'REVERTED',
            qty: f.qty.toString(),
            price: f.price.toString(),
            reason: fv.reason,
          });
          continue;
        }
        try {
          this.c.onMatched?.(f, e.deltas ?? [], m.cfg.id);
        } catch (err) {
          log('error', `onMatched failed: ${redact(err).slice(0, 100)}`);
        }
        for (const mk of makers) {
          const ac = this.accts.get(this.byMaker.get(mk) ?? '');
          if (ac) this.pushSync(ac, m);
        } // pending inflows are NOT spendable
        for (const [h, ord] of [
          [orderHash(this.c.domain, f.a.order, this.keyOf(f.a.order.maker)), f.a.order],
          [orderHash(this.c.domain, f.b.order, this.keyOf(f.b.order.maker)), f.b.order],
        ] as const) {
          const ov = this.orders.get(h);
          if (ov) {
            ov.filled += f.qty;
            ov.rem = ord.qty - ov.filled;
            ov.status = ov.rem === 0n ? 'FILLED' : 'PARTIAL';
            this.emitOrder(ov);
            const w = this.wres.get(h);
            if (w && ov.rem === 0n) w.terminal = true;
          }
        }
        this.emit({
          type: 'fill',
          accountIds: makers.map((x) => this.byMaker.get(x) ?? ''),
          fillId: f.fillId,
          marketId: m.cfg.id,
          state: fv.state,
          qty: f.qty.toString(),
          price: f.price.toString(),
        });
        {
          const prevTail = m.enqTail ?? Promise.resolve();
          const myEnq = prevTail.then(() => this.c.settlement.enqueue(f, m.cfg.id));
          m.enqTail = myEnq.catch(() => undefined);
          /* started NOW (match order), awaited only after EVERY fill of this effect list is registered: no await may separate a matched fill from its pending-delta registration, or a concurrent order's SYNC would restore shares/cash the fill already consumed (F-68) */
          jobs.push(async () => {
            try {
              await myEnq;
              if (this.prov && fv.state === 'MATCHED') {
                fv.state = 'PROVISIONAL';
                this.emit({
                  type: 'fill',
                  accountIds: makers.map((x) => this.byMaker.get(x) ?? ''),
                  fillId: f.fillId,
                  marketId: m.cfg.id,
                  state: 'PROVISIONAL',
                  qty: f.qty.toString(),
                  price: f.price.toString(),
                });
              }
            } catch (err) {
              this.onFailed(f, `ENQUEUE_FAILED:${String((err as Error).message).slice(0, 80)}`);
            }
          });
        }
      }
    }
    if (bookChanged) {
      m.bookSeq++;
      const d = m.eng.depth(5);
      this.emit({
        type: 'book',
        marketId: m.cfg.id,
        seq: m.bookSeq,
        bids: d.bids.map((x) => ({ price: x.price.toString(), qty: x.qty.toString() })),
        asks: d.asks.map((x) => ({ price: x.price.toString(), qty: x.qty.toString() })),
      });
    }
    if (this.prov) {
      const seen = new Set<string>();
      for (const e of eff)
        if (e.e === 'FILL')
          for (const o of [e.fill.a.order, e.fill.b.order])
            if (!seen.has(o.maker)) {
              seen.add(o.maker);
              if (this.nearPendingLimit(o.maker)) this.withdrawQuotes(o.maker);
              else this.withdrawFanoutQuotes(o.maker);
            }
    } // synchronous: no other order can match in between
    for (const j of jobs) await j();
    void by;
    return fillIds;
  }
  private keyOf(maker: string): string {
    return this.accts.get(this.byMaker.get(maker) ?? '')!.tradingKey;
  }
  private setOrder(hash: string, status: OrderStatus, rem: bigint, reason?: string) {
    const ov = this.orders.get(hash);
    if (!ov) return;
    ov.rem = rem;
    ov.status =
      status === 'FILLED' || status === 'CANCELLED'
        ? ov.filled > 0n && rem === 0n
          ? 'FILLED'
          : status
        : ov.filled > 0n && status === 'RESTING'
          ? 'PARTIAL'
          : status;
    if (reason) ov.reason = reason;
    this.emitOrder(ov);
  }
  private emitOrder(ov: OrderView & { accountId: string }) {
    if ((ov.status === 'FILLED' || ov.status === 'CANCELLED') && !this.doneAt.has(ov.hash))
      this.doneAt.set(ov.hash, this.c.now());
    this.emit({
      type: 'order',
      accountId: ov.accountId,
      hash: ov.hash,
      marketId: ov.marketId,
      status: ov.status,
      rem: ov.rem.toString(),
      ...(ov.reason ? { reason: ov.reason } : {}),
    });
  }

  /** Settlement callbacks (wired to the dispatcher). */
  /** after the chain confirmed a fill the ledger had reverted, the account's view is stale: as soon as it has no unconfirmed fills, re-read it from the chain (also re-covers or cancels resting orders that are no longer backed) */
  private autoResync(makers: string[]): void {
    for (const mk of makers) {
      const L = this.ledgers.get(mk);
      if (L && L.quarantined && !L.pend.size) {
        L.quarantined = false;
        L.synced = false;
      }
      if (!L || L.synced || L.pend.size) continue;
      const id = this.byMaker.get(mk);
      if (!id) continue;
      void this.syncAccount(id).catch(() => {
        /* retried on the next settlement event or the next order */
      });
    }
  }
  onSettled = (f: Fill, tx: string | null): void => {
    const m = this.markets.get(this.fills.get(f.fillId)?.marketId ?? '');
    const fv = this.fills.get(f.fillId);
    if (!fv) return;
    for (const mk of fv.makers) {
      const Lg = this.ledgers.get(mk);
      if (Lg) Lg.gen++;
    } // any chain read still in flight is now stale
    if (fv.state === 'REVERTED' && this.prov) {
      // the chain confirmed a fill the ledger had already reverted (it was in flight when its ancestor failed): the chain is the truth
      this.provStats.anomalies++;
      fv.state = 'SETTLED';
      fv.settledMs = this.c.now();
      fv.tx = tx;
      this.stats.settled++;
      for (const mk of fv.makers) {
        const L = this.ledgers.get(mk);
        if (L) L.synced = false;
      }
      log(
        'warn',
        `fill ${f.fillId.slice(0, 12)} confirmed on-chain after a provisional revert: accounts will resync from the chain`,
      );
      this.autoResync(fv.makers);
      return;
    }
    if (!LIVE_STATES.has(fv.state)) return;
    if (this.prov) {
      try {
        this.prov.confirm(f.fillId);
      } catch (err) {
        this.provStats.anomalies++;
        log('error', `provisional confirm failed for ${f.fillId.slice(0, 12)}: ${redact(err).slice(0, 100)}`);
      }
      this.fillObj.delete(f.fillId);
    }
    fv.state = 'SETTLED';
    fv.settledMs = this.c.now();
    fv.tx = tx;
    this.stats.settled++;
    this.consecutiveFailures = 0;
    this.chainHealthy = true;
    for (const mk of fv.makers) {
      const L = this.ledgers.get(mk);
      const p = L?.pend.get(f.fillId);
      if (!L || !p) continue;
      L.pend.delete(f.fillId);
      const isW = this.accts.get(this.byMaker.get(mk) ?? '')?.kind === 'wallet';
      if (isW) this.walletSettled(f, mk, p.d.cash);
      if (this.prov && !isW && p.d.cash < 0n) {
        // the debit leaves THIS market's allocation: if the engine had funded part of it from a provisional transfer, cover that part from the account's confirmed pool first (never let an allocation go negative)
        const ac0 = this.accts.get(this.byMaker.get(mk) ?? '');
        const mk0 = this.markets.get(p.market);
        const have = L.alloc.get(p.market) ?? 0n;
        if (ac0 && mk0 && have + p.d.cash < 0n) {
          let got = this.coverDeficit(ac0, L, mk0, -(have + p.d.cash));
          if (have + got + p.d.cash < 0n) got += this.borrowForSettledDebit(ac0, L, mk0, -(have + got + p.d.cash));
          if (have + got + p.d.cash < 0n) {
            this.provStats.anomalies++;
            log(
              'error',
              `settled debit exceeds the market allocation for ${ac0.accountId} by ${(-(have + got + p.d.cash)).toString()}`,
            );
            this.diag('SETTLED_DEBIT_EXCEEDS_ALLOCATION', ac0, L, {
              fill: f.fillId.slice(0, 12),
              market: p.market.slice(0, 8),
              debit: p.d.cash.toString(),
              have: have.toString(),
              got: got.toString(),
            });
          }
        }
      }
      if (!isW || p.d.cash < 0n) {
        L.confirmedCash += p.d.cash;
        L.alloc.set(p.market, (L.alloc.get(p.market) ?? 0n) + p.d.cash);
      } // a wallet's proceeds were paid straight to the wallet: never spendable internal cash
      const b = L.base.get(p.market) ?? [0n, 0n];
      L.base.set(p.market, [b[0] + p.d.sh0, b[1] + p.d.sh1]);
      if (this.prov) this.normalize(L, true);
      const ac = this.accts.get(this.byMaker.get(mk) ?? '');
      if (ac && m) {
        this.pushSync(ac, m);
        if (this.prov) for (const o of this.markets.values()) if (o !== m) this.pushSync(ac, o);
      }
    }
    this.autoResync(fv.makers);
    this.emit({
      type: 'fill',
      accountIds: fv.makers.map((x) => this.byMaker.get(x) ?? ''),
      fillId: f.fillId,
      marketId: fv.marketId,
      state: 'SETTLED',
      qty: f.qty.toString(),
      price: f.price.toString(),
    });
  };
  onFailed = (f: Fill, reason: string): void => {
    const fv = this.fills.get(f.fillId);
    if (!fv || !LIVE_STATES.has(fv.state)) return;
    const m = this.markets.get(fv.marketId);
    fv.state = 'FAILED';
    fv.reason = reason;
    this.stats.failed++;
    this.consecutiveFailures++;
    for (const mk of fv.makers) {
      const L = this.ledgers.get(mk);
      L?.pend.delete(f.fillId);
    }
    if (this.prov) this.cascade(f, reason);
    for (const o of [f.a.order, f.b.order])
      if (isWalletOrder(o)) {
        const w = this.wres.get(orderHash(this.c.domain, o, this.keyOf(o.maker)));
        if (w) {
          w.pending = Math.max(0, w.pending - 1);
        }
      }
    const failedWallets: string[] = [];
    for (const o of [f.a.order, f.b.order])
      if (isWalletOrder(o)) failedWallets.push(orderHash(this.c.domain, o, this.keyOf(o.maker)));
    // the chain refused this fill: both orders leave the book (the dispatcher never retries a refused fill), balances return to the confirmed view
    if (m) {
      for (const o of [f.a.order, f.b.order]) {
        const h = orderHash(this.c.domain, o, this.keyOf(o.maker));
        const eff = this.run(m, { t: 'DROP', ts: this.ts(), hash: h, reason: `SETTLEMENT_REFUSED:${reason}` });
        void this.afterEffects(m, eff, null);
        const ov = this.orders.get(h);
        if (ov && ov.status !== 'FILLED') {
          ov.status = 'CANCELLED';
          ov.reason = `SETTLEMENT_REFUSED:${reason}`;
          this.emitOrder(ov);
        }
      }
      for (const mk of fv.makers) {
        const ac = this.accts.get(this.byMaker.get(mk) ?? '');
        if (ac) this.pushSync(ac, m);
      }
    }
    for (const h of failedWallets) {
      const w = this.wres.get(h);
      if (w) {
        w.terminal = true;
        this.walletMaybeRelease(w);
      }
    } // the chain refused the fill: both orders are out of the book for good
    this.emit({
      type: 'fill',
      accountIds: fv.makers.map((x) => this.byMaker.get(x) ?? ''),
      fillId: f.fillId,
      marketId: fv.marketId,
      state: 'FAILED',
      qty: f.qty.toString(),
      price: f.price.toString(),
      reason,
    });
  };

  /** A fill failed on-chain: revert every dependent fill (never a final one), on both sides. Dependents still queued are removed from the dispatcher; one already in flight is left to the chain (if it confirms anyway, onSettled reconciles). */
  private cascade(root: Fill, reason: string): void {
    const rep = this.prov!.fail(root.fillId);
    this.provStats.reverted++;
    const touched = new Set<string>();
    for (const mk of this.fills.get(root.fillId)?.makers ?? []) touched.add(mk);
    for (const id of rep.reverted) {
      if (id === root.fillId) continue;
      const dv = this.fills.get(id);
      const df = this.fillObj.get(id);
      if (!dv || !df || !LIVE_STATES.has(dv.state)) continue;
      dv.state = 'REVERTED';
      dv.reason = `DEPENDENCY_FAILED:${reason}`;
      this.provStats.cascaded++;
      this.stats.failed++;
      this.fillObj.delete(id);
      for (const mk of dv.makers) {
        this.ledgers.get(mk)?.pend.delete(id);
        touched.add(mk);
      }
      void this.c.settlement.cancel?.(id, dv.reason);
      const dm = this.markets.get(dv.marketId);
      if (dm)
        for (const o of [df.a.order, df.b.order]) {
          const h = orderHash(this.c.domain, o, this.keyOf(o.maker));
          const eff = this.run(dm, { t: 'DROP', ts: this.ts(), hash: h, reason: 'DEPENDENCY_FAILED' });
          void this.afterEffects(dm, eff, null);
          const ov = this.orders.get(h);
          if (ov && ov.status !== 'FILLED') {
            ov.status = 'CANCELLED';
            ov.reason = 'DEPENDENCY_FAILED';
            this.emitOrder(ov);
          }
        }
      this.emit({
        type: 'fill',
        accountIds: dv.makers.map((x) => this.byMaker.get(x) ?? ''),
        fillId: id,
        marketId: dv.marketId,
        state: 'REVERTED',
        qty: dv.qty.toString(),
        price: dv.price.toString(),
        reason: dv.reason,
      });
    }
    this.fillObj.delete(root.fillId);
    for (const mk of touched) {
      const L = this.ledgers.get(mk);
      if (L) this.normalize(L, false);
      const ac = this.accts.get(this.byMaker.get(mk) ?? '');
      if (ac) for (const o of this.markets.values()) this.pushSync(ac, o);
    }
  }
  /** dispatcher hooks (Phase 4.3.3) */
  provReady = (fillId: string, inBatch: Set<string>): boolean => !this.prov || this.prov.submittable(fillId, inBatch);
  onSubmitted = (ids: string[]): void => {
    for (const id of ids) {
      this.prov?.markSubmitted(id);
      const fv = this.fills.get(id);
      if (fv && (fv.state === 'PROVISIONAL' || fv.state === 'MATCHED')) fv.state = 'PENDING_SETTLEMENT';
    }
  };

  // ------------------------------------------------------------------ wallet orders: reservation lifecycle (Phase 4.2)
  private async walletAdmit(a: Acct, m: Mkt, so: SignedOrder): Promise<{ ok: true; res: WRes } | Result<never>> {
    const rp = this.c.reservations;
    if (!rp) return this.fail('SETTLEMENT_UNAVAILABLE', 'wallet orders need the reservation service');
    if (!verifyOrder(this.c.domain, so, a.tradingKey))
      return this.fail('BAD_SIGNATURE', 'wallet signature does not verify'); // never pay for a chain call on a bad order
    let open = 0;
    for (const w of this.wres.values()) if (w.maker === a.maker && !w.terminal) open++;
    if (open >= (this.c.maxOpenWalletOrders ?? 40))
      return this.fail('QUEUE_LIMIT', 'too many open wallet orders: each holds collateral on-chain');
    const hash = orderHash(this.c.domain, so.order, a.tradingKey);
    if (this.wres.has(hash)) return this.fail('IDEMPOTENCY_CONFLICT', 'order already reserved');
    const r = await rp.reserve(so, a.tradingKey);
    if (!r.ok) {
      this.walletStats.reserveRefused++;
      return this.fail(
        r.code === 'InsufficientBalance' || /token|allowance|balance/i.test(r.message)
          ? 'INSUFFICIENT_FUNDS'
          : 'RESERVATION_REFUSED',
        `on-chain reservation refused: ${r.code}`,
      );
    }
    this.walletStats.reserved++;
    const credit = so.order.side === 0 ? m.eng.requirement(so).cash : 0n;
    const L = this.ledgers.get(a.maker)!;
    const res: WRes = {
      hash,
      accountId: a.accountId,
      maker: a.maker,
      marketId: so.order.marketId,
      order: so.order,
      key: a.tradingKey,
      credit,
      consumed: 0n,
      pending: 0,
      terminal: false,
      releasing: false,
      retries: 0,
    };
    this.wres.set(hash, res);
    if (credit > 0n) {
      L.confirmedCash += credit;
      L.alloc.set(res.marketId, (L.alloc.get(res.marketId) ?? 0n) + credit);
      this.pushSync(a, m);
    }
    return { ok: true, res };
  }
  private walletSettled(f: Fill, maker: string, cashDelta: bigint): void {
    for (const o of [f.a.order, f.b.order]) {
      if (o.maker !== maker || !isWalletOrder(o)) continue;
      const w = this.wres.get(orderHash(this.c.domain, o, this.keyOf(maker)));
      if (!w) continue;
      w.pending = Math.max(0, w.pending - 1);
      if (cashDelta < 0n) w.consumed += -cashDelta;
      this.walletMaybeRelease(w);
    }
  }
  /** Refund when the order has left the book and none of its fills is still unsettled (a refund before that would make a matched fill fail). */
  private walletMaybeRelease(w: WRes): void {
    if (!w.terminal || w.pending > 0 || w.releasing) return;
    const rp = this.c.reservations;
    if (!rp) return;
    w.releasing = true;
    void rp.release(w.order, w.key).then(
      () => {
        const L = this.ledgers.get(w.maker);
        const m = this.markets.get(w.marketId);
        const a = this.accts.get(w.accountId);
        const rem = w.credit - w.consumed;
        if (L && rem > 0n) {
          L.confirmedCash -= rem;
          L.alloc.set(w.marketId, (L.alloc.get(w.marketId) ?? 0n) - rem);
        }
        this.wres.delete(w.hash);
        this.walletStats.released++;
        if (a && m) this.pushSync(a, m);
      },
      (e) => {
        w.releasing = false;
        this.walletStats.releaseFailed++;
        if (w.retries++ < 20) setTimeout(() => this.walletMaybeRelease(w), 5000);
        else
          log(
            'error',
            `wallet order ${w.hash.slice(0, 12)} refund keeps failing: ${redact(e).slice(0, 100)} (owner can cancel on-chain with their own signature)`,
          );
      },
    );
  }
  /** After a restart the engines come back from their journals: rebuild the reservation records of every resting wallet order from the chain (authoritative). */
  async recoverWallets(reservedOf: (hash: string) => Promise<bigint>): Promise<{ rebuilt: number; releasing: number }> {
    let rebuilt = 0,
      releasing = 0;
    for (const a of this.accts.values()) {
      if (a.kind !== 'wallet') continue;
      for (const m of this.markets.values())
        for (const r of m.eng.openOrders(a.maker)) {
          const so: SignedOrder = { order: r.order, sig: '' };
          const hash = r.hash;
          if (this.wres.has(hash)) continue;
          const onChain = await reservedOf(hash);
          const credit =
            so.order.side === 0 ? (onChain < m.eng.requirement(so).cash ? onChain : m.eng.requirement(so).cash) : 0n;
          this.wres.set(hash, {
            hash,
            accountId: a.accountId,
            maker: a.maker,
            marketId: so.order.marketId,
            order: so.order,
            key: a.tradingKey,
            credit,
            consumed: 0n,
            pending: 0,
            terminal: onChain === 0n,
            releasing: false,
            retries: 0,
          });
          rebuilt++;
          if (onChain === 0n) releasing++;
        }
      this.ledgers.get(a.maker)!.synced = false;
    }
    return { rebuilt, releasing };
  }
  walletReservationCount(): number {
    return this.wres.size;
  }

  // ------------------------------------------------------------------ withdrawal protection (Phase 4.4 WP5/WP6; needs the timelocked v6.1 withdrawal on-chain)
  /** The user asks to withdraw `amount` (base units). Granted only out of SETTLED idle cash: never provisional proceeds, never cash backing an open order or a pending debit. The amount is locked
   *  (removed from every market allocation) until `execute`/`cancel`/expiry, so no order can lend it out while the on-chain timelock runs. */
  async requestWithdrawal(
    apiKey: string,
    amount: bigint,
    windowMs = 600_000,
  ): Promise<Result<{ id: string; locked: string; expiresAtMs: number }>> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    const L = this.ledgers.get(a.maker)!;
    if (amount <= 0n) return rej('BAD_REQUEST', 'amount must be positive');
    if (!L.synced) return rej('ACCOUNT_NOT_SYNCED', 'account not synced yet');
    let settledBacked: bigint;
    if (this.prov) {
      const w = this.provisionalBalances(apiKey);
      if (!w.ok) return w;
      settledBacked = BigInt(w.cash.withdrawable); /* already net of existing locks */
    } else settledBacked = this.unallocated(L);
    if (amount > settledBacked)
      return rej(
        'INSUFFICIENT_WITHDRAWABLE',
        `only ${(settledBacked > 0n ? settledBacked : 0n).toString()} is withdrawable now`,
      );
    let free = this.unallocated(L);
    if (free < amount)
      for (const o of this.markets.values()) {
        const idle = this.idleConfirmed(L, o, a);
        if (idle <= 0n) continue;
        const t = idle < amount - free ? idle : amount - free;
        L.alloc.set(o.cfg.id, (L.alloc.get(o.cfg.id) ?? 0n) - t);
        free += t;
        this.pushSync(a, o);
        if (free >= amount) break;
      }
    if (free < amount) return rej('INSUFFICIENT_WITHDRAWABLE', 'cash is committed to open orders or pending fills');
    const id = createHash('sha256')
      .update(`${a.accountId}|${this.c.now()}|${L.wd.size}|${amount}`)
      .digest('hex')
      .slice(0, 16);
    const untilMs = this.c.now() + windowMs;
    L.wd.set(id, { amount, untilMs });
    this.prov?.setLocked(a.maker, cashAsset, this.wdLocked(L));
    /* locked in memory BEFORE the database is asked: an order or a second withdrawal arriving meanwhile must not get the same money */
    if (this.c.locks) {
      try {
        await this.c.locks.put(a.accountId, id, amount, untilMs);
      } catch {
        L.wd.delete(id);
        this.prov?.setLocked(a.maker, cashAsset, this.wdLocked(L));
        for (const m of this.markets.values()) this.pushSync(a, m);
        return rej('SETTLEMENT_UNAVAILABLE', 'could not durably record the withdrawal lock');
      }
    } /* durable BEFORE it is granted */
    return { ok: true, id, locked: amount.toString(), expiresAtMs: untilMs };
  }
  /** The withdrawal locks of an account that are held right now. */
  withdrawalLocks(accountId: string): { id: string; amount: bigint; untilMs: number }[] {
    const a = this.accts.get(accountId);
    return a ? [...this.ledgers.get(a.maker)!.wd].map(([id, w]) => ({ id, ...w })) : [];
  }
  /** Keeps a lock longer (never shorter): the user is about to execute the withdrawal. False = the lock is gone or could not be recorded. */
  async extendWithdrawal(accountId: string, id: string, untilMs: number): Promise<boolean> {
    const a = this.accts.get(accountId),
      w = a && this.ledgers.get(a.maker)!.wd.get(id);
    if (!w) return false;
    const was = w.untilMs;
    w.untilMs = Math.max(was, untilMs);
    if (this.c.locks)
      try {
        await this.c.locks.put(accountId, id, w.amount, w.untilMs);
      } catch {
        w.untilMs = was;
        return false;
      }
    return this.ledgers.get(a.maker)!.wd.has(id);
  }
  /** The chain executed the withdrawal (or the user cancelled it / it expired). Releasing a lock never creates cash; an executed withdrawal lowers the confirmed balance. */
  completeWithdrawal(accountId: string, id: string, executed: boolean): boolean {
    const a = this.accts.get(accountId);
    if (!a) return false;
    const L = this.ledgers.get(a.maker)!;
    const w = L.wd.get(id);
    if (!w) return false;
    L.wd.delete(id);
    this.prov?.setLocked(a.maker, cashAsset, this.wdLocked(L));
    if (this.c.locks)
      void this.c.locks
        .del(id)
        .catch((e) =>
          log('warn', `withdrawal lock ${id} could not be deleted (it expires): ${redact(e).slice(0, 80)}`),
        );
    if (executed) {
      L.gen++;
      L.confirmedCash -= w.amount;
      this.prov?.setSettled(a.maker, cashAsset, this.prov.settledOf(a.maker, cashAsset) - w.amount);
    }
    for (const m of this.markets.values()) this.pushSync(a, m);
    return true;
  }
  /** Releases locks whose window passed (a lock can never be permanent). Called by tick(). */
  private expireWithdrawals(): void {
    const now = this.c.now();
    for (const [mk, L] of this.ledgers)
      for (const [id, w] of [...L.wd])
        if (w.untilMs <= now) {
          const aid = this.byMaker.get(mk);
          if (aid) this.completeWithdrawal(aid, id, false);
        }
  }

  // ------------------------------------------------------------------ Phase 4.4 WP6: deterministic recovery after a restart
  /** Rebuild the provisional state after a crash/restart from (1) the markets' hash-chained journals (replayed by addMarket), (2) the durable settlement table, (3) the durable withdrawal locks and (4) the chain.
   *  Rules: a fill already SETTLED/FAILED in the durable table needs no ledger entry (the chain read covers settled ones); a replayed fill that never became durable is enqueued now (crash between the
   *  journal append and the durable insert); every other fill is tracked as pending in its ORIGINAL enqueue order. Accounts with unresolved fills are QUARANTINED: no new orders, provisional
   *  proceeds are not spendable and nothing is withdrawable until every recovered fill resolves and the account is resynced from the chain. Call after the dispatcher's own recover().
   *  RESTING ORDERS ARE KEPT, with their place in the queue (keepOrders), except those of our own market makers (dropOnRestart) and of wallet accounts (v8, parked). */
  async recover(): ReturnType<OrderEntryService['recoverInner']> {
    // about a thousand entries at a start (every account in every market): forced to the disk together at the end, 13 times faster; until then nobody has been told anything
    const held = [...this.markets.values()].flatMap((m) => (m.gw ? [m.gw.journal] : []));
    for (const j of held) j.hold(true);
    try {
      return await this.recoverInner();
    } finally {
      for (const j of held) j.hold(false);
    }
  }
  private async recoverInner(): Promise<{
    fills: number;
    live: number;
    repaired: number;
    settled: number;
    failed: number;
    /** resting orders still in the book after the restart */
    keptOrders: number;
    /** orders of our own market makers, taken out on purpose */
    droppedOrders: number;
    /** orders whose owner no longer has the confirmed money or shares for them */
    unfundedOrders: number;
    quarantined: number;
    locks: number;
  }> {
    const rep = {
      fills: 0,
      live: 0,
      repaired: 0,
      settled: 0,
      failed: 0,
      keptOrders: 0,
      droppedOrders: 0,
      unfundedOrders: 0,
      quarantined: 0,
      locks: 0,
    };
    if (this.c.locks)
      for (const l of await this.c.locks.all()) {
        const a = this.accts.get(l.accountId);
        if (!a) continue;
        const L = this.ledgers.get(a.maker)!;
        L.wd.set(l.id, { amount: l.amount, untilMs: l.untilMs });
        this.prov?.setLocked(a.maker, cashAsset, this.wdLocked(L));
        rep.locks++;
      }
    const all: { r: ReplayFill; m: Mkt }[] = [];
    for (const m of this.markets.values()) {
      for (const r of m.replay ?? []) all.push({ r, m });
      m.replay = [];
    }
    const st = this.c.settlement.durableStates
      ? await this.c.settlement.durableStates(all.map((x) => x.r.fill.fillId))
      : new Map<string, { state: string; order: number; reason: string | null }>();
    all.sort((x, y) => {
      const ox = st.get(x.r.fill.fillId)?.order ?? Number.MAX_SAFE_INTEGER,
        oy = st.get(y.r.fill.fillId)?.order ?? Number.MAX_SAFE_INTEGER;
      if (ox !== oy) return ox < oy ? -1 : 1;
      if (x.m.cfg.id !== y.m.cfg.id) return x.m.cfg.id < y.m.cfg.id ? -1 : 1;
      return x.r.fill.seq - y.r.fill.seq;
    });
    const owed = new Map<string, Owed>(); // accounts with unfinished trades, and what these trades will still take from them
    for (const { r, m } of all) {
      const d = st.get(r.fill.fillId);
      if (d && (d.state === 'SETTLED' || d.state === 'FAILED')) continue;
      for (const x of r.deltas) {
        const w: Owed = owed.get(x.maker) ?? new Map();
        const o = w.get(m.cfg.id) ?? { cash: 0n, sh: [0n, 0n] };
        if (x.cash < 0n) o.cash -= x.cash;
        if (x.sh0 < 0n) o.sh[0] -= x.sh0;
        if (x.sh1 < 0n) o.sh[1] -= x.sh1;
        w.set(m.cfg.id, o);
        owed.set(x.maker, w);
      }
    }
    // orders that expired, and markets whose trading ended, while the service was down: they hold no money any more
    for (const m of this.markets.values()) {
      const ts = this.ts();
      if (m.eng.tickNeeded(ts)) this.run(m, { t: 'TICK', ts });
    }
    // order views of every restored resting order (the journal is the source; client order ids are not durable, idempotency stays protected by the engine's duplicate-order check)
    for (const m of this.markets.values())
      for (const a of this.accts.values())
        for (const o of m.eng.openOrders(a.maker))
          if (!this.orders.has(o.hash))
            this.orders.set(o.hash, {
              hash: o.hash,
              marketId: m.cfg.id,
              clientOrderId: '',
              order: o.order,
              rem: o.rem,
              filled: o.order.qty - o.rem,
              status: o.rem < o.order.qty ? 'PARTIAL' : 'RESTING',
              accountId: a.accountId,
            });
    // chain truth first (the settled base the dependency ledger needs), accounts with unresolved fills start from nothing allocated
    await Promise.all([...this.accts.values()].map((a) => this.readAccount(a.accountId, false))); // chain reads in parallel: recovery time is dominated by them
    for (const a of this.accts.values()) {
      const L = this.ledgers.get(a.maker)!;
      L.alloc.clear();
      L.provOut.clear();
      L.provIn.clear();
      if (owed.has(a.maker)) {
        L.quarantined = true;
        rep.quarantined++;
      }
      if (a.kind === 'wallet' || this.c.dropOnRestart?.(a.accountId)) {
        for (const m of this.markets.values())
          for (const o of m.eng.openOrders(a.maker)) {
            this.dropAtStart(m, o.hash, 'RESTART');
            rep.droppedOrders++;
          }
      } else rep.unfundedOrders += this.keepOrders(a, L, owed.get(a.maker));
    }
    for (const { r, m } of all) {
      rep.fills++;
      try {
        this.c.onMatched?.(r.fill, r.deltas, m.cfg.id);
      } catch (err) {
        log('error', `onMatched failed: ${redact(err).slice(0, 100)}`);
      }
      const f = r.fill;
      const d = st.get(f.fillId);
      const makers = [f.a.order.maker, f.b.order.maker];
      const fv: FillView = {
        fillId: f.fillId,
        marketId: m.cfg.id,
        kind: f.kind,
        qty: f.qty,
        price: f.price,
        state: 'PENDING_SETTLEMENT',
        makers,
        matchedMs: this.c.now(),
      };
      if (d && d.state === 'SETTLED') {
        fv.state = 'SETTLED';
        this.fills.set(f.fillId, fv);
        rep.settled++;
        continue;
      }
      if (d && d.state === 'FAILED') {
        fv.state = d.reason?.startsWith('DEPENDENCY_FAILED') ? 'REVERTED' : 'FAILED';
        if (d.reason) fv.reason = d.reason;
        this.fills.set(f.fillId, fv);
        rep.failed++;
        continue;
      }
      if (!d) {
        await this.c.settlement.enqueue(f, m.cfg.id);
        rep.repaired++;
      }
      this.fills.set(f.fillId, fv);
      rep.live++;
      if (this.prov) {
        const ds: Delta[] = [];
        for (const x of r.deltas) {
          if (x.cash !== 0n) ds.push({ user: x.maker, asset: cashAsset, amount: x.cash });
          if (x.sh0 !== 0n) ds.push({ user: x.maker, asset: shAsset(m.cfg.id, 0), amount: x.sh0 });
          if (x.sh1 !== 0n) ds.push({ user: x.maker, asset: shAsset(m.cfg.id, 1), amount: x.sh1 });
        }
        this.prov.apply({ id: f.fillId, market: m.cfg.id, deltas: ds, seq: f.seq }, true);
        this.fillObj.set(f.fillId, f);
      }
      for (const x of r.deltas) this.ledgers.get(x.maker)?.pend.set(f.fillId, { market: m.cfg.id, d: x });
    }
    for (const a of this.accts.values()) {
      const L = this.ledgers.get(a.maker)!;
      if (this.prov && L.quarantined) this.restoreLoans(a, L);
      for (const m of this.markets.values()) this.pushSync(a, m);
    }
    for (const m of this.markets.values()) rep.keptOrders += m.eng.orders.size;
    return rep;
  }
  /** After a restart: an unfinished trade may have been paid with the proceeds of another unfinished trade in another market (provOut/provIn), and that link lived in memory only. It is made again here:
   *  first from confirmed money that nothing else needs, then from unfinished proceeds that are neither spent in their own market nor set aside for orders. */
  private restoreLoans(a: Acct, L: Ledger): void {
    const add = (t: Map<string, bigint>, id: string, v: bigint) => void t.set(id, (t.get(id) ?? 0n) + v),
      least = (...v: bigint[]) => v.reduce((x, y) => (y < x ? y : x));
    /** what a market's book would have left for this account after its unfinished trades and waiting orders */
    const rest = new Map<string, bigint>();
    for (const [id, m] of this.markets) {
      let v = L.alloc.get(id) ?? 0n;
      for (const p of L.pend.values()) if (p.market === id) v += p.d.cash;
      for (const o of m.eng.openOrders(a.maker)) v -= m.eng.held(o.hash)?.cash ?? 0n;
      rest.set(id, v);
    }
    for (const [id, v] of rest) {
      let need = -v;
      if (need <= 0n) continue;
      const own = least(need, this.unallocated(L));
      if (own > 0n) {
        add(L.alloc, id, own);
        need -= own;
      }
      for (const [o, left] of rest) {
        if (need <= 0n) break;
        if (o === id || left <= 0n) continue;
        const sure = least(need, left, L.alloc.get(o) ?? 0n);
        if (sure > 0n) {
          add(L.alloc, o, -sure);
          add(L.alloc, id, sure);
          need -= sure;
        }
        const taken = sure > 0n ? sure : 0n,
          lent = least(need, left - taken, this.posCash(L, o) - (L.provOut.get(o) ?? 0n));
        if (lent > 0n) {
          add(L.provOut, o, lent);
          add(L.provIn, id, lent);
          need -= lent;
        }
        rest.set(o, left - taken - (lent > 0n ? lent : 0n));
      }
      rest.set(id, -need);
    }
  }
  private dropAtStart(m: Mkt, hash: string, reason: string): void {
    this.run(m, { t: 'DROP', ts: this.ts(), hash, reason });
    const ov = this.orders.get(hash);
    if (!ov) return;
    ov.status = 'CANCELLED';
    ov.reason = reason;
    this.doneAt.set(hash, this.c.now());
  }
  /** After a restart: sets money aside again for the resting orders of one account, oldest first within a market, so they stay in the book with their place in the queue.
   *  Only CONFIRMED cash and shares count, less announced withdrawals and everything unfinished trades will still take (`owed`): a kept order never leans on proceeds that may not arrive.
   *  An order that is not covered is taken out (journaled). Returns how many. */
  private keepOrders(a: Acct, L: Ledger, owed?: Owed): number {
    let room = L.confirmedCash - this.wdLocked(L),
      out = 0;
    for (const o of owed?.values() ?? []) room -= o.cash;
    for (const m of this.markets.values()) {
      const list = m.eng.openOrders(a.maker);
      if (!list.length) continue;
      const debt = owed?.get(m.cfg.id) ?? { cash: 0n, sh: [0n, 0n] },
        b = L.base.get(m.cfg.id) ?? [0n, 0n],
        sh = [b[0] - debt.sh[0], b[1] - debt.sh[1]] as [bigint, bigint];
      let need = 0n;
      for (const o of list) {
        const h = m.eng.held(o.hash)!,
          i = o.order.outcome;
        if (o.order.side === 0 ? h.cash <= room : h.sh <= sh[i]) {
          room -= h.cash;
          need += h.cash;
          sh[i] -= h.sh;
        } else {
          this.dropAtStart(m, o.hash, 'UNFUNDED');
          out++;
        }
      }
      if (need > 0n) L.alloc.set(m.cfg.id, need + debt.cash);
    }
    return out;
  }
  /** Digest of everything that decides settlement and balances (live fills and their deltas, confirmed cash and shares, pending deltas, withdrawal locks). Equal digests before a crash and after recover() = recovery reproduced the same state. */
  hasPending(maker: string): boolean {
    return (this.ledgers.get(maker)?.pend.size ?? 0) > 0;
  }
  stateDigest(raw = false): string {
    const accts = [...this.ledgers]
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([mk, L]) => [
        mk,
        String(L.confirmedCash),
        [...L.base].sort(([x], [y]) => (x < y ? -1 : 1)).map(([m, v]) => `${m}:${v[0]}:${v[1]}`),
        [...L.pend]
          .sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([id, p]) => `${id}|${p.market}|${p.d.cash}|${p.d.sh0}|${p.d.sh1}`),
        [...L.wd].sort(([x], [y]) => (x < y ? -1 : 1)).map(([id, w]) => `${id}:${w.amount}`),
      ]);
    const live = [...this.fills.values()]
      .filter((f) => LIVE_STATES.has(f.state))
      .map((f) => f.fillId)
      .sort();
    const body = JSON.stringify({ accts, live });
    return raw ? body : createHash('sha256').update(body).digest('hex');
  }

  // ------------------------------------------------------------------ queries (all scoped to the authenticated account except public market data)
  listMarkets() {
    return [...this.markets.values()].map((m) => ({
      id: m.cfg.id,
      label: m.cfg.label ?? null,
      category: m.cfg.category ?? null,
      status: m.status,
      opensAtS: m.cfg.opensAtS,
      cutoffS: m.cfg.cutoffS,
      takerFeeBps: m.cfg.takerFeeBps,
      makerFeeBps: m.cfg.makerFeeBps,
      halted: m.halted || !!this.halted,
      backlog: this.c.settlement.marketBacklog(m.cfg.id),
      payout: m.payout ?? null,
    }));
  }
  book(
    marketId: string,
    levels = 10,
  ): Result<{
    marketId: string;
    seq: number;
    bids: { price: string; qty: string }[];
    asks: { price: string; qty: string }[];
    status: MarketStatus;
  }> {
    const m = this.markets.get(marketId);
    if (!m) return rej('UNKNOWN_MARKET', 'unknown market');
    const d = m.eng.depth(Math.min(Math.max(levels, 1), 50));
    return {
      ok: true,
      marketId,
      seq: m.bookSeq,
      status: m.status,
      bids: d.bids.map((x) => ({ price: x.price.toString(), qty: x.qty.toString() })),
      asks: d.asks.map((x) => ({ price: x.price.toString(), qty: x.qty.toString() })),
    };
  }
  openOrders(apiKey: string, marketId?: string): Result<{ orders: OrderView[] }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    const out: OrderView[] = [];
    for (const m of this.markets.values()) {
      if (marketId && m.cfg.id !== marketId) continue;
      for (const r of m.eng.openOrders(a.maker)) {
        const ov = this.orders.get(r.hash);
        out.push({
          hash: r.hash,
          marketId: m.cfg.id,
          clientOrderId: ov?.clientOrderId ?? '',
          order: r.order,
          rem: r.rem,
          filled: r.order.qty - r.rem,
          status: r.rem < r.order.qty ? 'PARTIAL' : 'RESTING',
        });
      }
    }
    return { ok: true, orders: out };
  }
  orderStatus(apiKey: string, hash: string): Result<{ order: OrderView }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    const ov = this.orders.get(hash);
    if (!ov || ov.accountId !== a.accountId) return rej('FORBIDDEN_MAKER', 'unknown order');
    const { accountId: _x, ...v } = ov;
    void _x;
    return { ok: true, order: v };
  }
  /** Confirmed (chain) vs pending (unconfirmed fills) vs reserved (resting orders) vs available (usable for a NEW order). */
  balances(apiKey: string): Result<{
    confirmedCash: string;
    pendingCashDelta: string;
    reservedCash: string;
    allocatedToMarkets: string;
    unallocatedCash: string;
    availableCash: string;
    synced: boolean;
  }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    const L = this.ledgers.get(a.maker)!;
    let pend = 0n,
      reserved = 0n,
      avail = this.unallocated(L),
      alloc = 0n;
    for (const v of L.alloc.values()) alloc += v;
    for (const p of L.pend.values()) pend += p.d.cash;
    for (const m of this.markets.values()) {
      reserved += m.eng.reserved(a.maker).cash;
      const av = m.eng.available(a.maker).cash;
      avail += av > 0n ? av : 0n;
    }
    return {
      ok: true,
      confirmedCash: L.confirmedCash.toString(),
      pendingCashDelta: pend.toString(),
      reservedCash: reserved.toString(),
      allocatedToMarkets: alloc.toString(),
      unallocatedCash: this.unallocated(L).toString(),
      availableCash: avail.toString(),
      synced: L.synced,
    };
  }
  positions(apiKey: string): Result<{
    positions: {
      marketId: string;
      confirmedYes: string;
      confirmedNo: string;
      pendingYes: string;
      pendingNo: string;
      availableYes: string;
      availableNo: string;
    }[];
  }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    const L = this.ledgers.get(a.maker)!;
    const out = [];
    for (const m of this.markets.values()) {
      const b = L.base.get(m.cfg.id) ?? [0n, 0n];
      let p0 = 0n,
        p1 = 0n;
      for (const p of L.pend.values())
        if (p.market === m.cfg.id) {
          p0 += p.d.sh0;
          p1 += p.d.sh1;
        }
      const av = m.eng.available(a.maker);
      out.push({
        marketId: m.cfg.id,
        confirmedYes: b[0].toString(),
        confirmedNo: b[1].toString(),
        pendingYes: p0.toString(),
        pendingNo: p1.toString(),
        availableYes: av.sh[0].toString(),
        availableNo: av.sh[1].toString(),
      });
    }
    return { ok: true, positions: out };
  }
  /** Phase 4.3.3: every balance class of the account, kept apart (no double counting). cash fields in USDC base units, shares per market. `withdrawable*` never includes anything provisional. */
  provisionalBalances(apiKey: string): Result<{
    cash: {
      settled: string;
      reserved: string;
      available: string;
      provisionalProceeds: string;
      pendingNet: string;
      withdrawable: string;
    };
    markets: {
      marketId: string;
      settledYes: string;
      settledNo: string;
      provisionalYes: string;
      provisionalNo: string;
      availableYes: string;
      availableNo: string;
      withdrawableYes: string;
      withdrawableNo: string;
    }[];
    liveFills: number;
    depth: number;
  }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    if (!this.prov) return rej('BAD_REQUEST', 'provisional mode is off');
    let reservedC = 0n,
      availC = this.unallocated(this.ledgers.get(a.maker)!) + this.provPool(this.ledgers.get(a.maker)!);
    for (const m of this.markets.values()) {
      reservedC += m.eng.reserved(a.maker).cash;
      const av = m.eng.available(a.maker).cash;
      availC += av > 0n ? av : 0n;
    }
    const cb = this.prov.balances(a.maker, cashAsset, reservedC);
    const rows = [];
    for (const m of this.markets.values()) {
      const av = m.eng.available(a.maker);
      const r = m.eng.reserved(a.maker);
      const y = this.prov.balances(a.maker, shAsset(m.cfg.id, 0), r.sh[0]),
        n = this.prov.balances(a.maker, shAsset(m.cfg.id, 1), r.sh[1]);
      rows.push({
        marketId: m.cfg.id,
        settledYes: y.settled.toString(),
        settledNo: n.settled.toString(),
        provisionalYes: y.provisional.toString(),
        provisionalNo: n.provisional.toString(),
        availableYes: av.sh[0].toString(),
        availableNo: av.sh[1].toString(),
        withdrawableYes: y.withdrawable.toString(),
        withdrawableNo: n.withdrawable.toString(),
      });
    }
    return {
      ok: true,
      cash: {
        settled: cb.settled.toString(),
        reserved: reservedC.toString(),
        available: availC.toString(),
        provisionalProceeds: cb.provisional.toString(),
        pendingNet: cb.pending.toString(),
        withdrawable: (this.ledgers.get(a.maker)!.synced
          ? cb.withdrawable
          : 0n
        ).toString() /* an account whose view is stale (chain confirmed a fill the ledger had reverted) shows NOTHING withdrawable until it is resynced from the chain */,
      },
      markets: rows,
      liveFills: this.prov.pendingCount(a.maker),
      depth: this.prov.userDepth(a.maker),
    };
  }
  /** Phase 4.3.3: how much cash the account may ask to withdraw RIGHT NOW (settled, minus its own pending debits and reserved orders; never provisional proceeds). */
  withdrawableCash(apiKey: string): Result<{ amount: string }> {
    const r = this.provisionalBalances(apiKey);
    if (!r.ok) return r;
    return { ok: true, amount: r.cash.withdrawable };
  }
  settlementStatus(apiKey: string, fillId: string): Result<{ fill: FillView }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    const f = this.fills.get(fillId);
    if (!f || !f.makers.includes(a.maker)) return rej('FORBIDDEN_MAKER', 'unknown fill');
    return { ok: true, fill: f };
  }
  accountFills(apiKey: string): Result<{ fills: FillView[] }> {
    const a = this.auth(apiKey);
    if (!a) return rej('UNAUTHENTICATED', 'invalid API key');
    return { ok: true, fills: [...this.fills.values()].filter((f) => f.makers.includes(a.maker)) };
  }

  // ------------------------------------------------------------------ invariants + introspection (tests, evidence)
  /** I-svc1: allocations never exceed confirmed cash; I-svc2: engine balance == alloc + pending outflows; I-svc3: reserved <= engine balance. Returns the violations. */
  checkInvariants(): string[] {
    const bad: string[] = [];
    for (const [maker, L] of this.ledgers) {
      if (this.prov && this.provPool(L) < 0n) bad.push(`provisional pool negative for ${maker.slice(0, 8)}`);
      let t = 0n;
      for (const v of L.alloc.values()) t += v;
      if (t + this.wdLocked(L) > L.confirmedCash)
        bad.push(
          `alloc ${t} + withdrawal locks ${this.wdLocked(L)} > confirmed ${L.confirmedCash} for ${maker.slice(0, 8)}`,
        );
      for (const m of this.markets.values()) {
        const acc = m.eng.account(maker);
        if (!acc) continue;
        let exp = L.alloc.get(m.cfg.id) ?? 0n;
        if (!this.prov) {
          for (const p of L.pend.values()) if (p.market === m.cfg.id && p.d.cash < 0n) exp += p.d.cash;
        } else {
          for (const p of L.pend.values()) if (p.market === m.cfg.id && p.d.cash < 0n) exp += p.d.cash;
          exp += this.exposedPos(L, m.cfg.id) - (L.provOut.get(m.cfg.id) ?? 0n) + (L.provIn.get(m.cfg.id) ?? 0n);
        }
        if (acc.balance !== exp)
          bad.push(`engine balance ${acc.balance} != ledger ${exp} (${maker.slice(0, 8)} ${m.cfg.id.slice(0, 8)})`);
        const av = m.eng.available(maker);
        if (av.cash < 0n || av.sh[0] < 0n || av.sh[1] < 0n)
          bad.push(`negative availability ${maker.slice(0, 8)} ${m.cfg.id.slice(0, 8)}`);
      }
    }
    return bad;
  }
  pendingFillCount(): number {
    let n = 0;
    for (const f of this.fills.values()) if (LIVE_STATES.has(f.state)) n++;
    return n;
  }
  fillViews(): FillView[] {
    return [...this.fills.values()];
  }
  private fail(code: Code, message: string, retryAfterMs?: number): Result<never> {
    this.stats.rejected[code] = (this.stats.rejected[code] ?? 0) + 1;
    return { ok: false, code, message, ...(retryAfterMs ? { retryAfterMs } : {}) };
  }
  accountIdOfMaker(maker: string): string | undefined {
    return this.byMaker.get(maker);
  }
  /** shares price helper used by clients: cost of qty at price */
  static cost(qty: bigint, price: bigint): bigint {
    return ceilDiv(qty * price, S);
  }
}
const rej = (code: Code, message: string): { ok: false; code: Code; message: string } => ({ ok: false, code, message });
