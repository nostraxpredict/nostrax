// Core of the beta (D-092, D-095): several series of back-to-back rounds (5 minutes, 1 hour, 1 day) (src/beta/markets.ts) on contract v7.0, where the contract itself decides each round from Reflector's prices. Glues the existing parts together: order service (the only door for orders), settlement dispatcher, round runner (result + payout).
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { OrderEntryService, type SettlementPort, type ChainView } from '../orderentry/service.js';
import { AdmissionController, LatencyModel, DEFAULT_ADMISSION } from '../clob/admission.js';
import { SettlementDispatcher } from '../clob/dispatcher.js';
import type { SettlementTransport } from '../clob/transport.js';
import type { Fill, FillDelta } from '../clob/engine.js';
import type { Domain } from '../clob/message.js';
import { feeAmount } from '../clob/fees.js';
import { roundId } from '../oracle/series.js';
import { binanceCloses } from '../oracle/sources.js';
import { feedsOf, type Feed } from '../oracle/coins.js';
import { isEvent, Markets, type AnyMarket, type EventMarket, type Market } from './markets.js';
import { checkOracleProof, makeOracleProof, oraclePayoutYes, type OracleProof } from '../oracle/oracleBattle.js';
import type { Marks, MinuteSource } from '../oracle/feeds.js';
import { basis, estimate, exactPrice } from '../oracle/window.js';
import type { ListedRules } from '../market/listed.js';
import { RoundRunner, DUST, type RoundView } from '../rounds/runner.js';
import type { LockStore } from '../orderentry/service.js';
import { log, redact } from '../redact.js';
import type { BetaAccount, BetaDb } from './db.js';
import { unpack } from './archive.js';
import { buildChart, type ChartPoint, type SecondBook } from './prices.js';
import type { RoundState } from './fair.js';
export const LEN = 300,
  KEEP = 30,
  SLOTS = 2,
  TAKER_BPS = 200,
  /** Reflector forgets a price after about 22 hours; older marks are not asked for */
  ORACLE_KEEPS_S = 20 * 3600;
export interface AppCfg {
  /** hold on orders that would trade at once while a game is played (default 3000 ms) */
  gameHoldMs?: number;
  /** tests */
  sleep?: (ms: number) => Promise<void>;
  pool: Pool;
  db: BetaDb;
  domain: Domain;
  markets: readonly Market[];
  submitters: string[];
  transport: SettlementTransport & { registerListed?(id: string, rules: ListedRules): void };
  chain: ChainView;
  journalDir: string;
  locks: LockStore;
  prices: SecondBook;
  /** Reflector's published prices, read from its contract */
  marks: Marks;
  /** copies start prices of one-day rounds into the notebook contract before Reflector forgets them */
  notebook?: {
    kept(contract: string, coin: Feed, atS: number): Promise<boolean>;
    keep(contract: string, coin: Feed, atS: number): Promise<void>;
  };
  /** finished minutes of Reflector's ten exchanges, for the running estimate only */
  minutes: MinuteSource;
  closes?: typeof binanceCloses;
  rounds: {
    readRounds(ids: string[]): Promise<Map<string, RoundView>>;
    /** asks the contract to decide the round; anybody could do this */
    finalize(id: string): Promise<{ payoutYes: number; tx: string }>;
    /** 50/50 when the oracle had no price for an hour; the contract checks that */
    expire(id: string): Promise<void>;
    payOut(id: string, users: string[]): Promise<void>;
  };
  /** no new orders this long before the end */
  closeLeadS?: number;
  now?: () => number;
}
const priceOf = (m: readonly [string, string]): [number, number] => [Number(m[0]) / 1e14, Number(m[1]) / 1e14];
/** the two sides as the outside world sees them; their names are in the market */
export type Side = 'YES' | 'NO';
export const SIDES = ['YES', 'NO'] as const;
export interface Round {
  id: string;
  startS: number;
  endS: number;
  market: AnyMarket;
}
/** a round of a series */
export type TimedRound = Round & { market: Market };
export interface Pos {
  yes: bigint;
  no: bigint;
  /** net dollars paid (negative = received), fees included */
  paid: bigint;
}
export type AppEvent =
  | { type: 'markets' }
  | { type: 'round'; round: Round }
  | { type: 'result'; roundId: string; market: string }
  | { type: 'trade'; roundId: string; market: string; outcome: Side; price: number; qty: string; at: number };
/** charts of old rounds rebuilt at the same time for visitors */
const MAX_REBUILDS = 4;
export class BetaApp {
  readonly svc: OrderEntryService;
  readonly disp: SettlementDispatcher;
  readonly runner: RoundRunner<OracleProof>;
  readonly now: () => number;
  readonly closeLeadS: number;
  readonly markets: Markets;
  readonly rounds = new Map<string, Round>();
  readonly alarms: { at: number; text: string }[] = [];
  readonly lastTrades: Extract<AppEvent, { type: 'trade' }>[] = [];
  private api = new Map<string, string>();
  /** address -> account id */
  private idOf = new Map<string, string>();
  private pos = new Map<string, Map<string, Pos>>();
  private counted = new Map<string, Map<string, FillDelta[]>>();
  private keys = new Map<string, string>();
  private timers: NodeJS.Timeout[] = [];
  private subs = new Set<(e: AppEvent) => void>();
  private writes: Promise<unknown> = Promise.resolve();
  private finishing = false;
  private live = false;
  private txs = new Map<string, string>();
  private expiring = new Set<string>();
  private asked = new Map<string, number>();
  private proving = new Set<string>();
  writeErrors = 0;
  constructor(readonly c: AppCfg) {
    this.markets = new Markets(c.markets);
    this.now = c.now ?? Date.now;
    this.closeLeadS = c.closeLeadS ?? 60;
    const model = new LatencyModel(64, 10_000);
    this.disp = new SettlementDispatcher({
      chain: c.transport,
      pool: c.pool,
      domain: c.domain,
      submitters: c.submitters,
      maxBatch: 40,
      model,
      cutoffMs: (m) => {
        const r = this.rounds.get(m);
        return r
          ? r.endS * 1000 -
              (this.now() -
                Date.now()) /* the queue uses the computer's clock; the difference is only non-zero in tests */
          : undefined;
      },
      keyOf: (m) => {
        const k = this.keys.get(m);
        if (!k) throw new Error('unknown account');
        return k;
      },
      ready: (i, b) => this.svc.provReady(i, b),
      onSubmit: (i) => this.svc.onSubmitted(i),
      onSettled: (f, tx) => {
        this.svc.onSettled(f, tx);
        this.write(() => c.db.setFillState(f.fillId, 'SETTLED', tx));
      },
      onFailed: (f, r) => {
        this.svc.onFailed(f, r);
        this.uncount(f.fillId, f.a.order.marketId);
        this.write(() => c.db.setFillState(f.fillId, 'FAILED', null));
      },
    });
    const d = this.disp;
    const settlement: SettlementPort = {
      enqueue: (f, m) => d.enqueue(f, m),
      marketBacklog: (m) => d.marketBacklog(m),
      totalBacklog: () => d.totalBacklog(),
      activeMarkets: () => d.activeMarkets(),
      cancel: (i, n) => d.cancel(i, n),
      durableStates: (i) => d.durableStates(i),
    };
    const admission = new AdmissionController(
      { ...DEFAULT_ADMISSION, mode: 'fixed', fixedLeadMs: this.closeLeadS * 1000, slots: c.submitters.length },
      model,
      {
        market: (m) => ({ backlog: d.marketBacklog(m) }),
        totalBacklog: () => d.totalBacklog(),
        activeMarkets: () => d.activeMarkets(),
      },
    );
    this.svc = new OrderEntryService({
      domain: c.domain,
      now: this.now,
      admission,
      settlement,
      chain: c.chain,
      ratePerSec: 30,
      burst: 60,
      cancelsPerSec: 40,
      locks: c.locks,
      maxUnsettledPerMarket: 300,
      maxUnsettledGlobal: 900,
      provisional: { maxDepth: 4, maxExposure: 5_000_000_000n, maxPendingPerUser: 200, maxChildren: 6 },
      onMatched: (f, ds, m) => this.matched(f, ds, m),
      takerHoldMs: (id) => this.holdMs(id),
      dropOnRestart: (id) => this.own.has(id),
      ...(c.sleep ? { sleep: c.sleep } : {}),
    });
    this.svc.subscribe((e) => {
      if (e.type === 'fill' && (e.state === 'REVERTED' || e.state === 'FAILED')) {
        this.uncount(e.fillId, e.marketId);
        this.write(() => c.db.setFillState(e.fillId, 'FAILED', null));
      }
    });
    this.runner = new RoundRunner<OracleProof>(
      {
        now: () => Math.floor(this.now() / 1000),
        readRounds: (i) => c.rounds.readRounds(i),
        resolve: (v) => this.finalize(v),
        payOut: (i, u) => c.rounds.payOut(i, u),
        holders: (i) => c.db.holders(i),
        prove: (key, s, e) => this.prove(this.markets.get(key)!, s, e),
        loadProof: (i) => c.db.loadProof(i),
        saveProof: (i, p) => c.db.saveProof(i, p, p.verdict.status === 'HOLD' ? null : oraclePayoutYes(p)),
        judge: {
          problems: (p, r) => {
            const m = this.markets.of(r.id);
            return m ? checkOracleProof(p, r.startS, r.endS, m.oracle, m.pair) : ['UNKNOWN_MARKET'];
          },
          payoutYes: oraclePayoutYes,
        },
        alarm: (k, r, t) =>
          this.alarm(`${k} ${r.asset} round ${new Date(r.startS * 1000).toISOString().slice(11, 16)} ${t}`),
        event: (k, r) => {
          if (k === 'RESOLVED') {
            const tx = this.txs.get(r.id) ?? null;
            this.txs.delete(r.id);
            this.write(() => c.db.markResolved(r.id, tx));
            this.emitResult(r.id);
          }
          void this.finish();
        },
      },
      {
        series: c.markets.map((m) => ({
          series: m.series,
          asset: m.key,
          lengthS: m.lengthS,
          keepDays: KEEP,
          firstStartS: m.firstStartS,
          slots: m.slots,
        })),
        lookbackS: 2 * 86_400,
      },
    );
  }
  // ---- helpers
  on(f: (e: AppEvent) => void): () => void {
    this.subs.add(f);
    return () => this.subs.delete(f);
  }
  private emit(e: AppEvent) {
    for (const s of this.subs)
      try {
        s(e);
      } catch {
        /* a listener never disturbs trading */
      }
  }
  private emitResult(id: string): void {
    this.emit({ type: 'result', roundId: id, market: this.marketOf(id)?.key ?? '' });
  }
  alarm(text: string): void {
    const t = redact(text).slice(0, 300);
    this.alarms.push({ at: this.now(), text: t });
    if (this.alarms.length > 100) this.alarms.shift();
    log('error', `ALARM ${t}`);
  }
  /** database writes in order; each is retried, so a short outage loses nothing */
  private write(f: () => Promise<unknown>): void {
    this.writes = this.writes.then(async () => {
      for (let k = 0; ; k++)
        try {
          await f();
          return;
        } catch (e) {
          this.writeErrors++;
          if (k >= 20) {
            this.alarm(`database write lost: ${String((e as Error).message).slice(0, 120)}`);
            return;
          }
          await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** k, 10_000)));
        }
    });
  }
  flush(): Promise<unknown> {
    return this.writes;
  }
  /** The four prices the contract uses, read from the oracle's own contract. Missing = not published yet. */
  private async prove(m: Market, s: number, e: number): Promise<OracleProof> {
    const [a, b] = await Promise.all([this.c.marks.get(m.pair, s), this.c.marks.get(m.pair, e)]);
    const p = (i: 0 | 1) => (a && b ? { start: a[i], end: b[i] } : null);
    return makeOracleProof({
      startS: s,
      endS: e,
      oracle: { network: 'testnet', contract: m.oracle },
      pair: m.pair,
      prices: { [m.pair[0]]: p(0), [m.pair[1]]: p(1) },
    });
  }
  /** The contract decides; our own calculation from the same prices must agree, otherwise nothing is booked here. */
  private async finalize(v: { id: string; payoutYes: number }[]): Promise<void> {
    for (const x of v) {
      const r = await this.c.rounds.finalize(x.id);
      if (r.payoutYes !== x.payoutYes) {
        this.alarm(`round ${x.id}: the contract says ${r.payoutYes}, our calculation ${x.payoutYes}`);
        throw new Error('result differs from our calculation');
      }
      this.txs.set(x.id, r.tx);
    }
  }
  /** the market of any round or event */
  marketOf(id: string): AnyMarket | undefined {
    return this.markets.of(id) ?? this.events.get(id);
  }
  /** all sports and politics markets, also finished ones (their names are needed for old trades) */
  readonly events = new Map<string, EventMarket>();
  private eventDone = new Set<string>();
  /** somebody has traded this market */
  traded(id: string): boolean {
    return (this.pos.get(id)?.size ?? 0) > 0;
  }
  isDone(id: string): boolean {
    return this.eventDone.has(id);
  }
  /** tells the open pages that the list of markets has changed */
  announce(): void {
    this.emit({ type: 'markets' });
  }
  addEvent(e: EventMarket): void {
    if (this.events.has(e.id)) return;
    this.events.set(e.id, e);
    this.c.transport.registerListed?.(e.id, e.rules);
    if (this.live) {
      this.openRound(this.eventRound(e));
      this.emit({ type: 'markets' });
    }
  }
  /** Takes a market off that nobody has traded; its order book is closed for good. false = it has trades, it stays. No trade can slip in between: all of this happens in one step. */
  dropEvent(id: string): boolean {
    if (!this.events.has(id) || this.traded(id) || this.disp.marketBacklog(id) > 0) return false;
    this.svc.closeEarly(id);
    this.eventDone.add(id);
    this.events.delete(id);
    this.charts.delete(id);
    this.emit({ type: 'markets' });
    return true;
  }
  private eventRound(e: EventMarket): Round {
    return { id: e.id, startS: e.listedS, endS: e.cutoffS, market: e };
  }
  /** a game with trading during the game has started (or starts within the next minute) */
  inPlay(e: EventMarket): boolean {
    return !!e.inGame && this.now() / 1000 >= e.gameStartS! - 60;
  }
  /** hold on orders that would trade at once: during a game people in the hall or at the TV know more than any price */
  private holdMs(id: string): number {
    const e = this.events.get(id);
    return e && this.inPlay(e) ? (this.c.gameHoldMs ?? 3000) : 0;
  }
  /** new trades are possible */
  eventOpen(e: EventMarket): boolean {
    const t = this.now() / 1000;
    if (t >= e.cutoffS - this.closeLeadS || this.eventDone.has(e.id)) return false;
    const s = this.svc.statusOf(e.id);
    return s === null || s === 'OPEN' || s === 'PENDING';
  }
  roundOf(m: Market, startS: number): TimedRound {
    return {
      id: roundId(m.series, startS, KEEP, { slots: m.slots, lengthS: m.lengthS }),
      startS,
      endS: startS + m.lengthS,
      market: m,
    };
  }
  private startNow(m: Market): number {
    return Math.floor(this.now() / 1000 / m.lengthS) * m.lengthS;
  }
  /** rounds that can be traded: the running one and the next ones */
  static ahead(m: Market): number {
    return m.lengthS > LEN ? 1 : 2;
  }
  current(m: Market = this.c.markets[0]!): TimedRound {
    return this.roundOf(m, this.startNow(m));
  }
  // ---- positions and trade records
  private cell(round: string, addr: string): Pos {
    let m = this.pos.get(round);
    if (!m) this.pos.set(round, (m = new Map()));
    let p = m.get(addr);
    if (!p) m.set(addr, (p = { yes: 0n, no: 0n, paid: 0n }));
    return p;
  }
  position(round: string, addr: string): Pos {
    return this.pos.get(round)?.get(addr) ?? { yes: 0n, no: 0n, paid: 0n };
  }
  private count(round: string, ds: FillDelta[], k: 1n | -1n) {
    for (const d of ds) {
      const p = this.cell(round, d.maker);
      p.yes += k * d.sh0;
      p.no += k * d.sh1;
      p.paid -= k * d.cash;
    }
  }
  private uncount(fillId: string, round: string) {
    const m = this.counted.get(round),
      ds = m?.get(fillId);
    if (!ds) return;
    m!.delete(fillId);
    this.count(round, ds, -1n);
  }
  private matched(f: Fill, ds: FillDelta[], market: string): void {
    let m = this.counted.get(market);
    if (!m) this.counted.set(market, (m = new Map()));
    if (m.has(f.fillId)) return;
    m.set(f.fillId, ds);
    this.count(market, ds, 1n);
    const takerIsA = (f.taker ?? 0) === 0;
    const taker = takerIsA ? f.a.order : f.b.order;
    const by = new Map<string, FillDelta>();
    for (const d of ds) {
      const o = by.get(d.maker);
      by.set(d.maker, o ? { maker: d.maker, cash: o.cash + d.cash, sh0: o.sh0 + d.sh0, sh1: o.sh1 + d.sh1 } : d);
    }
    const rows = [...by.values()].map((d) => {
      const own = d.maker === taker.maker;
      return {
        fillId: f.fillId,
        address: d.maker,
        roundId: market,
        taker: own,
        kind: f.kind,
        qty: f.qty,
        price: Number(f.price),
        cash: d.cash,
        sh0: d.sh0,
        sh1: d.sh1,
        fee: own ? feeAmount(TAKER_BPS, f.price, f.qty) : 0n,
      };
    });
    this.write(() => this.c.db.addFills(rows));
    if (!this.live) return;
    const px = Number(taker.outcome === 0 ? f.price : f.kind === 'TRADE' ? f.price : 1_000_000n - f.price);
    const t = {
      type: 'trade' as const,
      roundId: market,
      market: this.marketOf(market)?.key ?? '',
      outcome: SIDES[taker.outcome as 0 | 1],
      side: (taker.side === 0 ? 'BUY' : 'SELL') as 'BUY' | 'SELL',
      price: px / 1e6,
      qty: f.qty.toString(),
      at: this.now(),
    };
    this.lastTrades.push(t);
    if (this.lastTrades.length > 200) this.lastTrades.shift();
    this.emit(t);
  }
  // ---- chart of the page (display only)
  readonly charts = new Map<string, ChartPoint[]>();
  /** middle of the best offers for the first side, 0..1; null = nothing offered on one side */
  chance(id: string): number | null {
    const b = this.svc.book(id, 1);
    return b.ok && b.bids[0] && b.asks[0] ? (Number(b.bids[0].price) + Number(b.asks[0].price)) / 2e6 : null;
  }
  /** one point every 2 seconds (longer rounds: 300 points per round); a finished round is stored once, a long one also on the way */
  point(): void {
    if (!this.chartsReady) return;
    const t = Math.floor(this.now() / 1000),
      running = new Set<string>();
    for (const m of this.c.markets) {
      const r = this.current(m),
        v = this.state(r)?.returns;
      running.add(r.id);
      if (!v) continue;
      let c = this.charts.get(r.id);
      if (!c) this.charts.set(r.id, (c = []));
      const last = c.at(-1);
      if (!last || t - last.t >= Math.max(2, m.lengthS / 300)) {
        if (m.lengthS > LEN && c.length % 10 === 9)
          this.write(() => this.c.db.saveChart(r.id, this.charts.get(r.id) ?? []));
        c.push({ t, YES: v[0], NO: v[1], chance: this.chance(r.id) ?? last?.chance ?? null });
      }
    }
    for (const [id, r] of this.rounds)
      if (isEvent(r.market)) {
        running.add(id);
        let c = this.charts.get(id);
        if (!c) this.charts.set(id, (c = []));
        const last = c.at(-1),
          x = this.chance(id);
        if (x !== null && (!last || t - last.t >= (this.inPlay(r.market) ? 10 : 60))) {
          c.push({ t, YES: 0, NO: 0, chance: x });
          if (c.length > 3000)
            /* older points thinned out to half */
            this.charts.set(
              id,
              c.filter((_p, i) => i % 2 === 0 || i > 1500),
            );
        }
      }
    for (const [id, c] of this.charts)
      if (!running.has(id)) {
        this.charts.delete(id);
        this.write(() => this.c.db.saveChart(id, c));
        if (this.timers.length)
          setTimeout(() => {
            this.chartOf(id, true).catch(() => undefined);
          }, 8000).unref(); /* ready before anybody opens it; if this fails, the first viewer triggers it */
      }
  }
  async eventChart(id: string): Promise<ChartPoint[]> {
    return this.charts.get(id) ?? ((await this.c.db.chart(id)) as ChartPoint[]);
  }
  private building = new Map<string, Promise<ChartPoint[]>>();
  /** Chart of any round. A finished round is rebuilt once from past prices, so that it is complete and ends at the official result of the oracle. */
  async chartOf(id: string, own = false): Promise<ChartPoint[]> {
    const l = this.charts.get(id);
    if (l) return l;
    const old = (await this.c.db.chart(id)) as ChartPoint[],
      k = this.markets.of(id);
    if (!k) return old;
    if (await this.c.db.chartFinal(id)) return old;
    const r = await this.c.db.times(id);
    if (!r || this.now() / 1000 < r.endS + 5) return old;
    let b = this.building.get(id);
    /* Every rebuild asks the exchanges for old prices. Visitors share a few at a time, otherwise many old charts opened at once make all of them wait; until then the recorded points are shown. */
    if (!b && !own && this.building.size >= MAX_REBUILDS) return old;
    if (!b && k.lengthS > LEN) {
      /* the points were recorded while it ran; only the official result is added */
      b = Promise.all([this.c.marks.get(k.pair, r.startS), this.c.marks.get(k.pair, r.endS)])
        .then(async ([a, e]) => {
          if (!a || !e) return old;
          const s = priceOf(a),
            x = priceOf(e),
            c = [
              ...old.filter((q) => q.t < r.endS),
              { t: r.endS, YES: x[0] / s[0] - 1, NO: x[1] / s[1] - 1, chance: old.at(-1)?.chance ?? null },
            ];
          await this.c.db.saveChart(id, c, true);
          return c;
        })
        .catch(() => old)
        .finally(() => this.building.delete(id));
      this.building.set(id, b);
    }
    if (!b) {
      const f = this.c.closes ?? binanceCloses,
        from = r.startS - 600;
      const coins = feedsOf(k.pair);
      b = Promise.all([
        Promise.all(coins.map(async (c) => [c, await f(c, from, r.endS)] as const)),
        this.c.db.oddsTrades(id),
        this.c.minutes.fetch(from, 15),
        this.c.marks.get(k.pair, r.startS),
        this.c.marks.get(k.pair, r.endS),
      ])
        .then(async ([x, z, m, a, e]) => {
          if (!a || !e) return old;
          const c = buildChart(
            k.pair,
            r.startS,
            r.endS,
            Object.fromEntries(x),
            new Map(m.map((q) => [q.t, q])),
            { start: priceOf(a), end: priceOf(e) },
            old,
            z,
          );
          if (c.at(-1)?.t !== r.endS) return old;
          await this.c.db.saveChart(id, c, true);
          return c;
        })
        .catch(() => old)
        .finally(() => this.building.delete(id));
      this.building.set(id, b);
    }
    return b;
  }
  // ---- accounts
  /** Lets an account trade. The key for the order service is internal and never leaves this process: the outside world logs in with its token. */
  addAccount(accountId: string, address: string, tradingKey: string): string {
    const old = this.api.get(accountId);
    if (old) return old;
    const k = randomBytes(24).toString('hex');
    this.keys.set(address, tradingKey);
    this.svc.registerAccount({ accountId, maker: address, tradingKey, apiKey: k });
    this.api.set(accountId, k);
    this.idOf.set(address, accountId);
    return k;
  }
  /** times of the parts of start() */
  readonly laps: string[] = [];
  /** our own market makers: they quote afresh after a restart, everybody else's orders are kept */
  private readonly own = new Set<string>();
  addUser(a: BetaAccount): string {
    return this.addAccount(`u${a.userId}`, a.address, a.tradingKey);
  }
  apiKey(accountId: string): string | undefined {
    return this.api.get(accountId);
  }
  // ---- rounds
  private opened: Round[] = [];
  private openRound(r: Round): void {
    if (this.rounds.has(r.id)) return;
    unpack(path.join(this.c.journalDir, `${r.id}.jsonl`));
    this.rounds.set(r.id, r);
    this.svc.addMarket({
      id: r.id,
      label: r.market.title,
      opensAtS: isEvent(r.market) ? r.startS : r.startS - BetaApp.ahead(r.market) * r.market.lengthS,
      cutoffS: r.endS,
      ...(isEvent(r.market) ? { listed: r.market.rules, category: r.market.group } : {}),
      takerFeeBps: TAKER_BPS,
      makerFeeBps: 0,
      journalPath: path.join(this.c.journalDir, `${r.id}.jsonl`),
    });
    if (this.live) this.write(() => this.c.db.openRound(r.id, r.startS, r.endS));
    else this.opened.push(r); // written together by start()
    if (this.live) this.emit({ type: 'round', round: r });
  }
  private ensure(): void {
    for (const m of this.c.markets) {
      const cur = this.startNow(m);
      for (let k = 0; k <= BetaApp.ahead(m); k++)
        if (cur + k * m.lengthS >= m.firstStartS) this.openRound(this.roundOf(m, cur + k * m.lengthS));
    }
  }
  /** asks for the oracle's price of the current start mark until it is published (about half a minute after the mark) */
  private async starting(): Promise<void> {
    const t = Math.floor(this.now() / 1000);
    await Promise.all(
      this.c.markets.map(async (m) => {
        const s = this.startNow(m);
        if (t < s + 15) return;
        if (this.c.marks.peek(m.pair, s) || t - (this.asked.get(m.key) ?? 0) < 2) return;
        this.asked.set(m.key, t);
        try {
          await this.c.marks.get(m.pair, s);
        } catch {
          /* asked again; until then the same number from the ten exchanges is used */
        }
      }),
    );
  }
  private saved = new Set<string>();
  private saving = false;
  /** One-day rounds: Reflector forgets the start price before the round ends, so it is copied on the chain soon after the start (anybody could do it). Without the copy the round would end 50/50. */
  async keepStarts(): Promise<void> {
    const N = this.c.notebook;
    if (!N || this.saving) return;
    this.saving = true;
    try {
      const t = Math.floor(this.now() / 1000);
      for (const m of this.c.markets)
        if (m.keep) {
          const s = this.startNow(m);
          if (t < s + 45 || s < m.firstStartS) continue;
          for (const c of feedsOf(m.pair)) {
            const k = `${m.oracle}${c}${s}`;
            if (this.saved.has(k)) continue;
            try {
              if (!(await N.kept(m.oracle, c, s))) {
                await N.keep(m.oracle, c, s);
                if (!(await N.kept(m.oracle, c, s))) throw new Error('the copy is not there');
                log('info', `start price of ${c} for ${m.key} copied on the chain`);
              }
              this.saved.add(k);
              if (this.saved.size > 100) this.saved.delete(this.saved.values().next().value!);
            } catch (e) {
              log('warn', `start price of ${c} not copied yet: ${redact(e).slice(0, 160)}`);
              if (t > s + 1800 && t - (this.asked.get(`keep${k}`) ?? 0) > 3600) {
                this.asked.set(`keep${k}`, t);
                this.alarm(
                  `${m.key}: the start price is not saved on the chain (${Math.round((t - s) / 60)} minutes after the start)`,
                );
              }
            }
          }
        }
    } finally {
      this.saving = false;
    }
  }
  /** prices at the start mark: Reflector's own once published, before that our calculation of the same number (null while a minute is missing) */
  startOf(m: Market, s: number): [number, number] | null {
    const o = this.c.marks.value(m.pair, s);
    if (o) return o;
    const y = exactPrice(this.c.minutes.minutes, m.pair[0], s),
      n = exactPrice(this.c.minutes.minutes, m.pair[1], s);
    return y && n ? [y, n] : null;
  }
  /** seconds since the end of the newest finished minute we know of the ten exchanges (normally below 65) */
  minuteAge(k?: Market): number {
    let x = -Infinity;
    const need = feedsOf(k?.pair ?? []);
    for (const [t, m] of this.c.minutes.minutes)
      if (t > x && need.every((c) => Object.keys(m.ex[c] ?? {}).length)) x = t;
    return this.now() / 1000 - x - 60;
  }
  /** Expected final returns if prices stayed where they are now (the finished part of the average included), and the lead of the first side. null = not enough is known. */
  state(r: TimedRound): (RoundState & { returns: [number, number] | null }) | null {
    const t = this.now() / 1000,
      P = this.c.prices,
      M = this.c.minutes.minutes,
      began = t >= r.startS,
      st = began ? this.startOf(r.market, r.startS) : null;
    const ret: [number, number] = [0, 0];
    for (const i of [0, 1] as const) {
      const c = r.market.pair[i],
        now = P.now(c),
        close = (s: number) => P.close(c, s),
        b = basis(M, c, close, t);
      if (!now || b === null) return null;
      const at = (mark: number) => estimate(M, c, mark, t, now.price, close, b, this.c.minutes.part);
      ret[i] = at(r.endS) / (st ? st[i] : at(r.startS)) - 1;
    }
    return {
      left: r.endS - t,
      known: Math.max(0, Math.min(LEN, Math.floor(t) - (r.endS - LEN))),
      len: r.market.lengthS,
      lead: Math.log1p(ret[0]) - Math.log1p(ret[1]),
      returns: began ? ret : null,
    };
  }
  /** Books finished rounds: results of every participant, money back into the trading balances, round forgotten. Decided from the chain, so it also catches up after a restart. */
  async finish(): Promise<void> {
    if (this.finishing) return;
    this.finishing = true;
    try {
      const t = Math.floor(this.now() / 1000);
      await this.flush();
      const open = (await this.unfinished()).filter(
        (r) => r.endS <= t || isEvent(r.market),
      ); /* a political question can be decided long before its end */
      const view = open.length ? await this.c.rounds.readRounds(open.map((r) => r.id)) : new Map<string, RoundView>();
      for (const r of open) {
        if (this.disp.marketBacklog(r.id) > 0) continue;
        const v = view.get(r.id);
        const ev = isEvent(r.market) ? r.market : null;
        if (v?.status === 'ACTIVE' && t > (ev ? ev.voidAfterS : r.endS + (r.market as Market).voidAfterS) + 30)
          await this.expire(r);
        if (ev && !v) continue;
        /* its record stays on the chain: without it nothing is known */
        if (v && (v.status === 'ACTIVE' || v.locked - v.paid > DUST)) continue;
        const q = async (sql: string) => (await this.c.pool.query(sql, [r.id])).rows[0];
        if (v?.status === 'VOID')
          await q(`UPDATE beta_rounds SET payout_yes=500000 WHERE round_id=$1 AND payout_yes IS NULL`);
        else if (v?.payoutYes !== undefined) {
          /* somebody else may have finished the round before us: the chain's result counts */
          await this.c.pool.query('UPDATE beta_rounds SET payout_yes=$2 WHERE round_id=$1 AND payout_yes IS NULL', [
            r.id,
            v.payoutYes,
          ]);
        }
        const row = await q(
          `SELECT payout_yes, (SELECT count(*)::int FROM beta_fills f WHERE f.round_id=r.round_id AND f.state='PENDING') pending, (SELECT count(*)::int FROM beta_fills f WHERE f.round_id=r.round_id AND f.state='SETTLED') settled FROM beta_rounds r WHERE round_id=$1`,
        );
        if (!row || row.pending > 0) continue;
        if (row.settled === 0) {
          await q(`UPDATE beta_rounds SET status='PAID' WHERE round_id=$1`);
          continue;
        }
        if (v && v.status !== 'ACTIVE' && v.payoutYes !== undefined && row.payout_yes !== v.payoutYes) {
          this.alarm(`round ${r.id}: booked result ${row.payout_yes}, chain ${v.payoutYes}`);
          continue;
        }
        if (row.payout_yes === null || (!v && t - r.endS < 60)) {
          if (row.payout_yes === null && !isEvent(r.market)) await this.keepResult(r as TimedRound);
          continue;
        }
        await this.c.db.markPaid(r.id);
        if (ev) this.eventDone.add(r.id);
        const resync: string[] = [];
        for (const a of await this.c.db.holders(r.id)) {
          const id = this.idOf.get(a);
          if (id && this.svc.creditPayout(id, r.id, row.payout_yes) !== null) resync.push(id);
        }
        for (const id of resync) void this.svc.syncAccount(id).catch(() => undefined);
        this.emitResult(r.id);
      }
      const still = new Set((await this.c.db.unfinished()).map((x) => x.id));
      for (const [id, r] of this.rounds)
        if ((r.endS + 20 < t || this.eventDone.has(id)) && !still.has(id)) {
          if (isEvent(r.market) && !this.eventDone.has(id)) this.eventDone.add(id);
          const why = this.svc.removeMarket(id);
          if (why === null) {
            this.rounds.delete(id);
            this.pos.delete(id);
            this.counted.delete(id);
            if (isEvent(r.market)) this.emit({ type: 'markets' });
          } else {
            void this.settleStrange(r, t);
            if (t - r.endS > 900) this.alarm(`${r.market.key} round ${r.startS} cannot be closed: ${why}`);
          }
        }
    } catch (e) {
      log('warn', `finish: ${redact(e).slice(0, 160)}`);
    } finally {
      this.finishing = false;
    }
  }
  /** A finished round without trades of ours, but one of our accounts has shares of it on the chain (another copy of this program traded there, D-105): pay those accounts with the contract's own payout and read them again from the chain. Nothing is assumed, the chain decides. */
  private async settleStrange(r: Round, t: number): Promise<void> {
    if (t - r.endS < 60 || t - (this.strangeAt.get(r.id) ?? 0) < 30) return;
    this.strangeAt.set(r.id, t);
    const who = this.svc.holding(r.id);
    if (!who.length) return;
    try {
      const v = (await this.c.rounds.readRounds([r.id])).get(r.id);
      if (v && v.status === 'ACTIVE') return;
      if (v) {
        const due: string[] = [];
        for (const a of who)
          if ((await this.c.chain.shares(r.id, a.maker, 0)) > 0n || (await this.c.chain.shares(r.id, a.maker, 1)) > 0n)
            due.push(a.maker);
        for (let i = 0; i < due.length; i += 20) await this.c.rounds.payOut(r.id, due.slice(i, i + 20));
        log(
          'info',
          `${r.market.key} round ${r.startS}: shares from outside this program, ${due.length} account(s) paid, ${who.length} read again`,
        );
      }
      for (const a of who) await this.svc.syncAccount(a.accountId);
    } catch (e) {
      log('warn', `shares from outside: ${redact(e).slice(0, 160)}`);
    }
  }
  private strangeAt = new Map<string, number>();
  /** rounds that still hold trades in our own records; one of a market this program does not run is reported, never skipped silently */
  private async unfinished(): Promise<Round[]> {
    const out: Round[] = [];
    for (const x of await this.c.db.unfinished()) {
      const m = this.marketOf(x.id);
      if (m) out.push({ ...x, market: m });
      else if (!this.strange.has(x.id)) {
        this.strange.add(x.id);
        this.alarm(`round ${x.id} belongs to no known market`);
      }
    }
    return out;
  }
  private strange = new Set<string>();
  private async expire(r: Round): Promise<void> {
    if (this.expiring.has(r.id)) return;
    this.expiring.add(r.id);
    try {
      await this.c.rounds.expire(r.id);
      this.alarm(`${r.market.key} round ${r.startS}: closed 50/50 with the contract's rule for a missing result`);
    } catch (e) {
      log('warn', `expire: ${redact(e).slice(0, 160)}`);
    } finally {
      setTimeout(() => this.expiring.delete(r.id), 60_000).unref();
    }
  }
  /** stores the result of a round from the oracle's prices; false = not published */
  private async keepResult(r: TimedRound): Promise<boolean> {
    const p = await this.prove(r.market, r.startS, r.endS);
    if (p.verdict.status === 'HOLD') return false;
    await this.c.db.saveProof(r.id, p, oraclePayoutYes(p));
    return true;
  }
  /** Rounds nobody traded get a stored result too (history on the page). */
  private async history(): Promise<void> {
    const t = Math.floor(this.now() / 1000);
    for (const m of this.c.markets)
      for (let k = 1; k <= 12; k++) {
        const r = this.roundOf(m, this.startNow(m) - k * m.lengthS);
        if (r.startS < m.firstStartS || t < r.endS + 5 || t - r.endS > ORACLE_KEEPS_S || this.proving.has(r.id))
          continue;
        if (m.lengthS > LEN) {
          /* a missing price of a long round is asked for once a minute */
          if (t - (this.asked.get(r.id) ?? 0) < 60 && t - r.endS > 120) continue;
          this.asked.set(r.id, t);
          if (this.asked.size > 2000) this.asked.delete(this.asked.keys().next().value!);
        }
        this.proving.add(r.id);
        try {
          if (!(await this.c.db.loadProof(r.id))) {
            if (!(await this.keepResult(r))) {
              this.proving.delete(r.id);
              continue;
            }
            this.emitResult(r.id);
          }
        } catch {
          this.proving.delete(r.id);
        }
        if (this.proving.size > 500) this.proving.clear();
      }
  }
  // ---- life
  /** Order matters: accounts, markets (journals), queue, service, then submitting may start. */
  async start(accounts: { id: string; address: string; tradingKey: string }[], bg = true): Promise<unknown> {
    for (const a of accounts) {
      this.own.add(a.id);
      this.addAccount(a.id, a.address, a.tradingKey);
    }
    const t0 = Date.now();
    let at = t0;
    const lap = (n: string) => {
      this.laps.push(`${n}=${Date.now() - at}ms`);
      at = Date.now();
    };
    for (const u of await this.c.db.readyAccounts()) this.addUser(u);
    const old = (
      await this.c.pool.query(`SELECT DISTINCT market_id FROM clob_fills WHERE state NOT IN ('SETTLED','FAILED')`)
    ).rows.map((r) => r.market_id as string);
    const more = await this.unfinished();
    for (const r of more) if (isEvent(r.market) || r.startS < this.startNow(r.market)) this.openRound(r);
    const paid = await this.c.db.paidOf([...this.events.keys()]);
    for (const e of this.events.values())
      if (
        paid.has(e.id) ||
        (e.cutoffS + 20 < this.now() / 1000 && !old.includes(e.id) && !more.some((r) => r.id === e.id))
      )
        this.eventDone.add(e.id);
      else this.openRound(this.eventRound(e));
    for (const m of this.c.markets)
      for (let k = 1; k <= 3; k++) {
        const r = this.roundOf(m, this.startNow(m) - k * m.lengthS);
        if (old.includes(r.id)) this.openRound(r);
      }
    this.ensure();
    const opened = this.opened;
    this.opened = [];
    this.write(() => this.c.db.openRounds(opened));
    lap('records');
    const q = await this.disp.recover({ deferPump: true });
    lap('queue');
    const rep = await this.svc.recover();
    lap('balances');
    await this.flush();
    lap('writes');
    await this.c.db.repairFillStates();
    for (const x of (await this.c.pool.query(`SELECT fill_id, round_id FROM beta_fills WHERE state='FAILED'`)).rows)
      this.uncount(x.fill_id, x.round_id);
    lap('repair');
    this.live = true;
    this.disp.start();
    this.disp.resume();
    const charts = this.loadCharts();
    if (!bg) await charts;
    if (bg) {
      const every = (ms: number, f: () => unknown) =>
        this.timers.push(
          setInterval(() => {
            try {
              void f();
            } catch (e) {
              this.alarm(`internal: ${String((e as Error).message)}`);
            }
          }, ms),
        );
      every(1000, () => {
        this.ensure();
        this.svc.tick();
        void this.starting();
        this.point();
      });
      every(3000, () => this.finish());
      every(20_000, () => this.keepStarts());
      every(5000, () => this.svc.checkpoint(3000, 1)); // after a crash, too, only the newest part has to be replayed
      void this.keepStarts();
      every(5000, () => this.history());
      every(60_000, () => {
        const bad = this.svc.checkInvariants();
        if (bad.length) this.alarm(`balance check: ${bad[0]}`);
      });
      this.runner.start(2000);
      void this.starting();
    }
    return { ...q, ...rep };
  }
  private chartsReady = false;
  /** the charts of the running markets, after trading is open again; until then no point is added, so that a stored chart is never replaced by a short one */
  private async loadCharts(): Promise<void> {
    const ids = [
      ...this.c.markets.map((m) => this.current(m).id),
      ...[...this.events.keys()].filter((id) => this.rounds.has(id)),
    ];
    const one = async () => {
      for (let id = ids.pop(); id; id = ids.pop())
        for (let k = 0; ; k++)
          try {
            const old = await this.c.db.chart(id);
            if (old.length) this.charts.set(id, old as never);
            break;
          } catch {
            await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** k, 10_000)));
          }
    };
    await Promise.all([one(), one(), one(), one()]);
    this.chartsReady = true;
  }
  stepRounds(): void {
    this.ensure();
    this.svc.tick();
  }
  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.runner.stop();
    this.svc.haltAll('restart');
    // trades on their way: most are through in this time; the others are taken up again by the next start (recover)
    for (let i = 0; i < 60 && this.disp.totalBacklog() > 0; i++) await new Promise((r) => setTimeout(r, 100));
    this.disp.stop();
    try {
      this.svc.checkpoint(1);
    } catch (e) {
      this.alarm(`state not saved, the next start takes longer: ${String((e as Error).message)}`);
    }
    for (const [id, c] of this.charts) this.write(() => this.c.db.saveChart(id, c));
    await this.flush();
  }
}
