import type { Pool } from 'pg';
import { randomBytes } from 'node:crypto';
import { ContractError } from '../onchain/exchange.js';
import { SubmissionError, type SettlementTransport } from './transport.js';
import type { LatencyModel } from './admission.js';
import { enc, dec } from './journal.js';
import type { Fill } from './engine.js';
import { orderHash, type Domain } from './message.js';
import { log, redact } from '../redact.js';

/** Errors after which retrying the same fill can never succeed. */
const NOBATCH: Set<string> = new Set();
export const PERMANENT = new Set([
  'InsufficientBalance',
  'InsufficientShares',
  'OrderExpired',
  'OrderCancelled',
  'Overfill',
  'TradingClosed',
  'NotActive',
  'PriceLimit',
  'BadOrder',
  'SelfTrade',
  'NoTradingKey',
  'UnknownMarket',
  'NotReserved',
  'ReserveShort',
  'TooManyFills',
]);

/** Faults of the market itself (not of one fill): every queued fill of that market is dead, so bisecting would only burn requests. */
const MARKET_LEVEL = new Set(['TradingClosed', 'NotActive', 'UnknownMarket']);

interface Item {
  fill: Fill;
  marketId: string;
  enqMs: number;
  attempts: number;
  keys?: string[];
}
export interface BatchRecord {
  batchId: string;
  market: string;
  size: number;
  submitter: string;
  startMs: number;
  endMs: number;
  ok: boolean;
  stage:
    | 'ok'
    | 'simulation-rejected'
    | 'tx-failed'
    | 'unknown-outcome'
    | 'not-submitted'
    | 'already-settled'
    | 'cutoff-expired';
  err?: string;
  tx?: string | null;
  bisectDepth: number;
}
export interface DispatcherCfg {
  chain: SettlementTransport;
  pool: Pool;
  domain: Domain;
  submitters: string[];
  maxBatch: number;
  /** Optional (Phase 4.1): per-fill weight and a maximum total weight per batch. Used for the per-transaction contract-event budget: every wallet-funded cash leg adds a token transfer event, so wallet-heavy batches must be smaller than prefunded ones. A batch always contains at least one fill; order is never changed (prefix of the queue). */
  fillWeight?: (f: Fill) => number;
  maxBatchWeight?: number;
  keyOf: (maker: string) => string;
  onFailed?: (f: Fill, reason: string) => void;
  onSettled?: (f: Fill, tx: string | null) => void;
  maxAttempts?: number;
  model?: LatencyModel; // fed with every confirmed batch latency (drives admission control)
  cutoffMs?: (market: string) => number | undefined; // immutable on-chain cutoff (ms). A fill is NEVER submitted too close to it just to clear the queue.
  minSubmitLeadMs?: number; // default 8 s: a batch that cannot confirm before the cutoff is not sent
  unknownWindowMs?: number; // default 60 s: how long an uncertain transaction could still land (tx time bounds + margin)
  unknownPollMs?: number;
  /** Max in-flight batches per market. Default 1 (strict order). >1 is guarded by the maker-dependency check (takeBatch): fills sharing a maker account never run concurrently. */
  marketConcurrency?: number;
  /** Required (true) to use marketConcurrency > 1. NO live multi-maker test has proven it safe yet (Phase 3.2 acceptance condition), so any value above 1 is refused unless the caller explicitly acknowledges that. */
  acknowledgeUnprovenConcurrency?: boolean;
  /** Phase 4.3.3: a queued fill is submitted only when this says it is ready (all provisional parents final, or in the same atomic batch). Not-ready fills block only later fills that share a maker/order key. */
  ready?: (fillId: string, inBatch: Set<string>) => boolean;
  /** EXPERIMENT (Phase 4.4.1), default off, needs `ready` from the provisional ledger. `ready` then means: every debit of the fill is covered by CONFIRMED balance after subtracting ALL earlier unsettled debits of that
   *  account, or by credits that are already final (or earlier in the same atomic batch). Any set of such fills can therefore settle in ANY order without overdrawing anyone, cumulative order quantity and fee caps are sums
   *  (order-independent), and the contract stays the final check. So: a not-ready fill no longer holds back later ready fills of the same accounts, and with marketConcurrency > 1 several batches of one market may be in flight. */
  orderIndependent?: boolean;
  /** With orderIndependent: a further batch of a market that already has one in flight is sent only when it is at least this full (default half of maxBatch) or its oldest fill has waited `parallelMaxWaitMs` (default 1500). */
  parallelMinFill?: number;
  parallelMaxWaitMs?: number;
  /** Phase 4.3.3: called with the fill ids of a batch right before its first submission attempt */
  onSubmit?: (ids: string[]) => void;
  /** Phase 4.3.3 batching window: a queued batch smaller than maxBatch waits until its oldest fill is `batchWindowMs` old (0 = submit immediately, the default for B is the existing greedy behaviour = 0 with in-flight serialization).
   *  `adaptive`: the window applies ONLY while another batch is in flight (high traffic); with nothing in flight a fill is submitted at once. */
  batchWindowMs?: number;
  adaptive?: boolean;
  /** Phase 4.3.3: optional per-batch stage hook (ms timestamps) for latency attribution */
  onBatch?: (b: { batchId: string; fillIds: string[]; formedMs: number; oldestEnqMs: number }) => void;
}
/** Explicit fill lifecycle. MATCHED: matched by the engine and durably queued, NOT final. PENDING_SETTLEMENT: submitted, outcome not yet known.
 *  UNKNOWN_OUTCOME: submission result lost; reservations stay held until the chain answers. SETTLED: confirmed on-chain (the only final success). FAILED: provably not settled. */
export type FillState = 'MATCHED' | 'PENDING_SETTLEMENT' | 'UNKNOWN_OUTCOME' | 'SETTLED' | 'FAILED';

/** Settlement dispatcher. Ordering rule: at most ONE in-flight batch per market (fills of one market can depend on each other: a seller may sell shares
 *  bought a moment ago). Independent markets are settled in parallel, one batch per idle submitter account. A batch is atomic on-chain; if it is refused
 *  the dispatcher bisects it to isolate the offending fill(s) without ever resubmitting a fill whose first outcome is unknown (it asks the chain first). */
export class SettlementDispatcher {
  private q = new Map<string, Item[]>();
  private inflight = new Map<string, number>();
  private idle: string[];
  private active = 0;
  private waiters: (() => void)[] = [];
  private inflightItems = new Map<string, number>();
  /** market -> dependency key -> number of in-flight fills holding it (guard for marketConcurrency > 1, see keysOf). */
  private inflightMakers = new Map<string, Map<string, number>>();
  /** Number of times a queued fill was held back because it shares a maker with an in-flight batch of its market (observability for the dependency guard). */
  dependencyHolds = 0;
  /** fills not yet terminal, so the terminal callbacks can hand the Fill back to the order-entry service */
  private liveFills = new Map<string, Fill>();
  readonly batches: BatchRecord[] = [];
  readonly settledAt = new Map<string, { enq: number; done: number }>();
  readonly depthSamples: { t: number; depth: number; inflight: number }[] = [];
  failedFills: { fillId: string; reason: string }[] = [];
  private sampler?: NodeJS.Timeout;
  constructor(private readonly c: DispatcherCfg) {
    this.window = this.minWindow = c.submitters.length;
    if (c.orderIndependent && !c.ready)
      throw new Error(
        'orderIndependent needs the provisional ledger (`ready`): without it nothing proves that fills are covered in any order',
      );
    if ((c.marketConcurrency ?? 1) > 1 && !c.acknowledgeUnprovenConcurrency)
      throw new Error(
        'marketConcurrency > 1 is not enabled: it has not been proven by a live multi-maker Testnet test (set acknowledgeUnprovenConcurrency only in experiments)',
      );
    this.idle = [...c.submitters];
  }

  /** Start submitting. Call after the order-entry service finished its own recovery when recover({ deferPump: true }) was used. */
  resume() {
    this.pump();
  }
  // the periodic pump makes submission self-healing: a missed wake-up (e.g. a fill whose provisional parents became final) can never strand a queued fill
  start() {
    this.sampler = setInterval(() => {
      this.depthSamples.push({ t: Date.now(), depth: this.depth(), inflight: this.active });
      if (this.depth() > 0) this.pump();
    }, 500);
  }
  stop() {
    if (this.sampler) clearInterval(this.sampler);
  }
  depth() {
    let n = 0;
    for (const v of this.q.values()) n += v.length;
    return n;
  }
  /** Fills of `market` not yet final (queued + in flight): the number admission control prices into the ETA. */
  marketBacklog(market: string): number {
    return (this.q.get(market)?.length ?? 0) + (this.inflightItems.get(market) ?? 0);
  }
  totalBacklog(): number {
    let n = this.depth();
    for (const v of this.inflightItems.values()) n += v;
    return n;
  }
  activeMarkets(): number {
    let n = 0;
    for (const m of new Set([...this.q.keys(), ...this.inflightItems.keys()])) if (this.marketBacklog(m) > 0) n++;
    return n;
  }
  /** Fills whose outcome is unknown: their reserved balances must NOT be released until the chain answers. */
  async heldFills(): Promise<string[]> {
    return (
      await this.c.pool.query(
        `SELECT fill_id FROM clob_fills WHERE state IN ('MATCHED','PENDING_SETTLEMENT','UNKNOWN_OUTCOME','PENDING','SUBMITTING')`,
      )
    ).rows.map((r) => r.fill_id as string);
  }

  /** Phase 4.4 recovery: the durable state and the ORIGINAL global enqueue order of the given fills (absent = never became durable). */
  async durableStates(ids: string[]): Promise<Map<string, { state: string; order: number; reason: string | null }>> {
    const out = new Map<string, { state: string; order: number; reason: string | null }>();
    if (!ids.length) return out;
    const rows = (
      await this.c.pool.query(
        `SELECT fill_id, state, error, row_number() OVER (ORDER BY created_at, fill_id) AS ord FROM clob_fills WHERE fill_id = ANY($1)`,
        [ids],
      )
    ).rows;
    for (const r of rows)
      out.set(r.fill_id as string, {
        state: r.state as string,
        order: Number(r.ord),
        reason: (r.error as string | null) ?? null,
      });
    return out;
  }
  async enqueue(f: Fill, marketId: string): Promise<void> {
    const now = Date.now();
    const ha = orderHash(this.c.domain, f.a.order, this.c.keyOf(f.a.order.maker)),
      hb = orderHash(this.c.domain, f.b.order, this.c.keyOf(f.b.order.maker));
    // durable BEFORE it can be submitted
    await this.c.pool.query(
      `INSERT INTO clob_fills (fill_id, market_id, kind, qty, price, a_hash, b_hash, payload, state, enqueued_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'MATCHED',$9) ON CONFLICT (fill_id) DO NOTHING`,
      [f.fillId, marketId, f.kind, f.qty.toString(), f.price.toString(), ha, hb, enc(f), now],
    );
    // F-83: the service may have reverted this fill (a provisional parent failed) while the insert above was running; queueing it would leave a fill that is never ready and blocks every later fill of its accounts
    if (this.cancelled.delete(f.fillId)) {
      await this.c.pool.query(`UPDATE clob_fills SET state='FAILED', error=$2, settled_ms=$3 WHERE fill_id=$1`, [
        f.fillId,
        'DEPENDENCY_FAILED (cancelled before it was queued)',
        Date.now(),
      ]);
      this.pump();
      return;
    }
    this.liveFills.set(f.fillId, f);
    (this.q.get(marketId) ?? this.q.set(marketId, []).get(marketId)!).push({
      fill: f,
      marketId,
      enqMs: now,
      attempts: 0,
    });
    this.pump();
  }
  /** Resolves when nothing is queued or in flight. */
  drained(): Promise<void> {
    return this.depth() === 0 && this.active === 0 ? Promise.resolve() : new Promise((r) => this.waiters.push(r));
  }

  /** After a crash: reload unfinished fills; anything marked SUBMITTING is checked against the chain before it can be sent again. */
  async recover(opts: { deferPump?: boolean } = {}): Promise<{ requeued: number; foundSettled: number }> {
    const rows = (
      await this.c.pool.query(
        `SELECT fill_id, market_id, payload, state, attempts, enqueued_ms FROM clob_fills WHERE state IN ('MATCHED','PENDING_SETTLEMENT','UNKNOWN_OUTCOME','PENDING','SUBMITTING') ORDER BY created_at, fill_id`,
      )
    ).rows;
    let requeued = 0,
      foundSettled = 0;
    for (const r of rows) {
      if (r.state !== 'MATCHED' && r.state !== 'PENDING' && (await this.probe(r.fill_id))) {
        await this.mark([r.fill_id], 'SETTLED', null, 'recovered: fill_id already used on-chain');
        foundSettled++;
        continue;
      }
      const rf = dec<Fill>(r.payload);
      this.liveFills.set(rf.fillId, rf);
      (this.q.get(r.market_id) ?? this.q.set(r.market_id, []).get(r.market_id)!).push({
        fill: rf,
        marketId: r.market_id,
        enqMs: Number(r.enqueued_ms ?? Date.now()),
        attempts: r.attempts,
      });
      requeued++;
    }
    if (!opts.deferPump) this.pump();
    return { requeued, foundSettled };
  }

  /** Every piece of mutable state a fill can touch, as exclusive-access keys. Two fills that share ANY key are dependent and are never in flight together:
   *   maker:<addr>    the maker's internal USDC balance (buyer reservation / seller proceeds / fee debit) and its shares of both outcomes (buyer or seller side)
   *   order:<hash>    the signed order's cumulative filled quantity, cumulative fee_paid cap and cancellation flag (an order belongs to one maker, kept explicit anyway)
   *   fill:<id>       the single-use fill id (a duplicate of the same fill must never race itself)
   *   supply:<market> market share supply / locked collateral, touched by MINT (creates sets) and MERGE (destroys sets); TRADE only moves existing shares
   * Not keyed because it is commutative and cannot make a fill fail: the fee pool (additive). Not a batch concern: admin actions (withdraw_fees, resolution). */
  private keysOf(i: Item): string[] {
    if (i.keys) return i.keys;
    const f = i.fill,
      ks = new Set<string>([`fill:${f.fillId}`]);
    for (const o of [f.a.order, f.b.order]) {
      ks.add(`maker:${o.maker}`);
      ks.add(`order:${orderHash(this.c.domain, o, this.c.keyOf(o.maker))}`);
    }
    if (f.kind === 'MINT' || f.kind === 'MERGE') ks.add(`supply:${i.marketId}`);
    return (i.keys = [...ks]);
  }
  /** Picks the next batch of one market. With one in-flight batch per market (default) this is simply the head of the queue. With marketConcurrency > 1 a fill
   *  may only start while another batch of the same market is in flight if it shares NO dependency key with that batch, nor with any EARLIER queued fill that was
   *  held back (so two fills that touch the same account or order can never be in flight together, and a later fill never overtakes an earlier dependent one).
   *  Conservative on purpose: sharing any key is treated as a dependency even when balances would allow both. */
  private headCount(items: Item[]): number {
    const n = Math.min(items.length, this.c.maxBatch);
    const w = this.c.fillWeight,
      cap = this.c.maxBatchWeight;
    if (!w || cap === undefined) return n;
    let sum = 0,
      k = 0;
    while (k < n) {
      const x = w(items[k]!.fill);
      if (k > 0 && sum + x > cap) break;
      sum += x;
      k++;
    }
    return k;
  }
  private takeBatch(m: string): Item[] {
    const items = this.q.get(m)!;
    const busy = this.inflightMakers.get(m);
    if (this.c.ready && this.c.orderIndependent) {
      const take: Item[] = [],
        keep: Item[] = [],
        inB = new Set<string>();
      for (const it of items) {
        if (
          take.length < this.c.maxBatch &&
          !busy?.has(`fill:${it.fill.fillId}`) &&
          !inB.has(it.fill.fillId) &&
          this.c.ready(it.fill.fillId, inB)
        ) {
          take.push(it);
          inB.add(it.fill.fillId);
        } else keep.push(it);
      }
      this.q.set(m, keep);
      return take;
    }
    if (this.c.ready) {
      const take: Item[] = [],
        keep: Item[] = [],
        blocked = new Set<string>(),
        inB = new Set<string>();
      for (const it of items) {
        const ks = this.keysOf(it);
        if (
          take.length < this.c.maxBatch &&
          ks.every((k) => !busy?.has(k) && !blocked.has(k)) &&
          this.c.ready(it.fill.fillId, inB)
        ) {
          take.push(it);
          inB.add(it.fill.fillId);
        } else {
          if (take.length < this.c.maxBatch) this.dependencyHolds++;
          for (const k of ks) blocked.add(k);
          keep.push(it);
        }
      }
      this.q.set(m, keep);
      return take;
    }
    if (!busy || busy.size === 0) return items.splice(0, this.headCount(items));
    const take: Item[] = [],
      keep: Item[] = [],
      blocked = new Set<string>();
    for (const it of items) {
      const ks = this.keysOf(it);
      if (take.length < this.c.maxBatch && ks.every((k) => !busy.has(k) && !blocked.has(k))) take.push(it);
      else {
        if (take.length < this.c.maxBatch) this.dependencyHolds++;
        for (const k of ks) blocked.add(k);
        keep.push(it);
      }
    }
    this.q.set(m, keep);
    return take;
  }
  /** ready fills of a queue, counted up to one batch */
  private readyCount(items: Item[]): number {
    const b = new Set<string>();
    for (const it of items) {
      if (b.size >= this.c.maxBatch) break;
      if (this.c.ready!(it.fill.fillId, b)) b.add(it.fill.fillId);
    }
    return b.size;
  }
  /** Congestion window: how many batches may be in flight in total. Starts at the number of submitters; each congestion signal cuts it by 30 % (at most once per 5 s, one ledger), each confirmed batch raises it slowly.
   *  Sending more than the ledger can include does not settle more: the surplus waits, expires and delays its market. */
  window: number;
  minWindow: number;
  congestionEvents = 0;
  private lastCut = 0;
  private onCongestion() {
    this.congestionEvents++;
    const now = Date.now();
    if (now - this.lastCut < 5000) return;
    this.lastCut = now;
    this.window = Math.max(3, Math.min(this.window, this.active) * 0.7);
    this.minWindow = Math.min(this.minWindow, this.window);
  }
  private timer?: NodeJS.Timeout;
  private armTimer(ms: number) {
    if (this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.pump();
      },
      Math.max(1, ms),
    );
  }
  private pump() {
    const held = new Set<string>(); // F-83: markets that yielded no batch in this pass (their ready fills wait behind a held one): skip them, never stop serving the others
    while (this.idle.length && this.active < Math.max(1, Math.floor(this.window))) {
      let best: string | null = null,
        bestT = Infinity;
      let taken: Item[] = [];
      for (const [m, items] of this.q) {
        if (
          !items.length ||
          held.has(m) ||
          (this.inflight.get(m) ?? 0) >= (this.c.marketConcurrency ?? 1) ||
          items[0]!.enqMs >= bestT
        )
          continue;
        const busy = this.inflightMakers.get(m);
        if (this.c.orderIndependent && (this.inflight.get(m) ?? 0) > 0) {
          // a second, third... batch only when it is worth a transaction
          const wait = items[0]!.enqMs + (this.c.parallelMaxWaitMs ?? 1500) - Date.now();
          if (wait > 0 && this.readyCount(items) < (this.c.parallelMinFill ?? Math.ceil(this.c.maxBatch / 2))) {
            this.armTimer(wait);
            continue;
          }
        } else if (busy && busy.size && !items.some((it) => this.keysOf(it).every((k) => !busy.has(k)))) continue; // everything queued depends on an in-flight batch
        if (this.c.batchWindowMs && items.length < this.c.maxBatch && !(this.c.adaptive && this.active === 0)) {
          const wait = items[0]!.enqMs + this.c.batchWindowMs - Date.now();
          if (wait > 0) {
            this.armTimer(wait);
            continue;
          }
        }
        if (this.c.ready && !items.some((it) => this.c.ready!(it.fill.fillId, NOBATCH))) continue; // every queued fill still waits for a provisional parent
        best = m;
        bestT = items[0]!.enqMs;
      }
      if (!best) break;
      const sub = this.idle.shift()!;
      const items = (taken = this.takeBatch(best));
      if (!items.length) {
        this.idle.unshift(sub);
        held.add(best);
        continue;
      }
      const mk = this.inflightMakers.get(best) ?? this.inflightMakers.set(best, new Map()).get(best)!;
      for (const it of items) for (const k of this.keysOf(it)) mk.set(k, (mk.get(k) ?? 0) + 1);
      this.inflight.set(best, (this.inflight.get(best) ?? 0) + 1);
      this.active++;
      this.inflightItems.set(best, (this.inflightItems.get(best) ?? 0) + items.length);
      void this.runMarket(best, sub, items)
        .catch((e) =>
          log('error', `dispatcher: ${redact(e)} (fills stay in their durable state and are picked up by recover())`),
        )
        .finally(() => {
          {
            const n = (this.inflight.get(best!) ?? 1) - 1;
            if (n <= 0) this.inflight.delete(best!);
            else this.inflight.set(best!, n);
            const k = (this.inflightItems.get(best!) ?? 0) - items.length;
            if (k <= 0) this.inflightItems.delete(best!);
            else this.inflightItems.set(best!, k);
          }
          {
            const mm = this.inflightMakers.get(best!);
            if (mm) {
              for (const it of taken)
                for (const k of this.keysOf(it)) {
                  const c = (mm.get(k) ?? 1) - 1;
                  if (c <= 0) mm.delete(k);
                  else mm.set(k, c);
                }
              if (mm.size === 0) this.inflightMakers.delete(best!);
            }
          }
          this.active--;
          this.idle.push(sub);
          this.pump();
          if (this.depth() === 0 && this.active === 0) {
            const w = this.waiters.splice(0);
            w.forEach((r) => r());
          }
        });
    }
  }

  /** Settles `items` (one market, FIFO); on refusal bisects. Holds the market's in-flight lock for the whole recursion, so order is preserved. */
  /** Phase 4.3.3: remove a still-queued fill (a provisional ancestor failed). A fill already inside a batch being processed is skipped at its next submission attempt. No terminal callback: the order-entry service already did the revert. */
  private cancelled = new Set<string>();
  async cancel(fillId: string, note: string): Promise<boolean> {
    for (const [m, items] of this.q) {
      const i = items.findIndex((x) => x.fill.fillId === fillId);
      if (i >= 0) {
        items.splice(i, 1);
        this.liveFills.delete(fillId);
        await this.c.pool.query(`UPDATE clob_fills SET state='FAILED', error=$2, settled_ms=$3 WHERE fill_id=$1`, [
          fillId,
          note.slice(0, 200),
          Date.now(),
        ]);
        void m;
        return true;
      }
    }
    this.cancelled.add(fillId);
    return false;
  }
  private async runMarket(market: string, sub: string, items: Item[], depth = 0): Promise<void> {
    if (this.cancelled.size) {
      const dead = items.filter((i) => this.cancelled.has(i.fill.fillId));
      if (dead.length) {
        items = items.filter((i) => !this.cancelled.has(i.fill.fillId));
        for (const d of dead) {
          this.cancelled.delete(d.fill.fillId);
          this.liveFills.delete(d.fill.fillId);
          await this.c.pool.query(
            `UPDATE clob_fills SET state='FAILED', error='DEPENDENCY_FAILED', settled_ms=$2 WHERE fill_id=$1`,
            [d.fill.fillId, Date.now()],
          );
        }
      }
    }
    if (!items.length) return;
    const cut = this.c.cutoffMs?.(market);
    if (cut !== undefined && Date.now() + (this.c.minSubmitLeadMs ?? 8000) >= cut) {
      // too late to confirm before the immutable cutoff: expire instead of submitting
      for (const i of items)
        await this.fail(i, 'CutoffExpired', 'not submitted: would not confirm before the on-chain cutoff');
      return;
    }
    const batchId = randomBytes(6).toString('hex');
    await this.c.pool.query(
      `UPDATE clob_fills SET state='PENDING_SETTLEMENT', attempts=attempts+1, submitted_at=now(), batch_id=$2, submitter=$3 WHERE fill_id = ANY($1)`,
      [items.map((i) => i.fill.fillId), batchId, sub],
    );
    if (depth === 0) {
      this.c.onSubmit?.(items.map((i) => i.fill.fillId));
      this.c.onBatch?.({
        batchId,
        fillIds: items.map((i) => i.fill.fillId),
        formedMs: Date.now(),
        oldestEnqMs: Math.min(...items.map((i) => i.enqMs)),
      });
    }
    const startMs = Date.now();
    const rec = (p: Partial<BatchRecord>) =>
      this.batches.push({
        batchId,
        market,
        size: items.length,
        submitter: sub,
        startMs,
        endMs: Date.now(),
        ok: false,
        stage: 'ok',
        bisectDepth: depth,
        ...p,
      });
    try {
      const r = await this.c.chain.settleBatch(
        sub,
        items.map((i) => i.fill),
      );
      await this.mark(
        items.map((i) => i.fill.fillId),
        'SETTLED',
        r.txHash,
        null,
      );
      this.c.model?.observe(Date.now() - startMs);
      if (this.window < this.c.submitters.length)
        this.window = Math.min(this.c.submitters.length, this.window + 1 / this.window); // additive increase: about one more batch in flight per round
      const done = Date.now();
      for (const i of items) this.settledAt.set(i.fill.fillId, { enq: i.enqMs, done });
      rec({ ok: true, tx: r.txHash });
      return;
    } catch (e) {
      const err = e as Error;
      const ce = e instanceof ContractError ? e : null;
      if (ce && PERMANENT.has(ce.name2)) {
        rec({ stage: /simulation/i.test(ce.message) ? 'simulation-rejected' : 'tx-failed', err: ce.name2 });
        if (MARKET_LEVEL.has(ce.name2)) {
          const rest = this.q.get(market)?.splice(0) ?? [];
          for (const i of [...items, ...rest]) await this.fail(i, ce.name2, 'market no longer accepts fills');
          return;
        }
        if (items.length === 1) {
          await this.fail(items[0]!, ce.name2, redact(ce.message));
          return;
        }
        const h = items.length >> 1; // bisect: halves are tried in order, so FIFO is preserved
        await this.runMarket(market, sub, items.slice(0, h), depth + 1);
        await this.runMarket(market, sub, items.slice(h), depth + 1);
        return;
      }
      if (ce && ce.name2 === 'AlreadySettled') {
        // someone (another submitter, a previous process) already settled part of this batch
        rec({ stage: 'already-settled', err: 'AlreadySettled' });
        const todo: Item[] = [];
        for (const i of items) {
          if (await this.probe(i.fill.fillId)) {
            await this.mark([i.fill.fillId], 'SETTLED', null, 'AlreadySettled');
            this.settledAt.set(i.fill.fillId, { enq: i.enqMs, done: Date.now() });
          } else todo.push(i);
        }
        await this.runMarket(market, sub, todo, depth + 1);
        return;
      }
      // the batch is too expensive for ONE transaction (Stellar's transaction fee field is a 32-bit stroop count, ~429 XLM; new ledger entries are priced at the current rent): it was provably never built or sent, so split it in order (same lock, FIFO preserved); a single fill that still cannot be built fails cleanly
      if (ce && ce.name2 === 'Sdk:FeeCap') {
        rec({ stage: 'not-submitted', err: 'FeeCap' });
        if (items.length === 1) {
          await this.fail(items[0]!, 'FeeCap', redact(ce.message));
          return;
        }
        const h = items.length >> 1;
        await this.runMarket(market, sub, items.slice(0, h), depth + 1);
        await this.runMarket(market, sub, items.slice(h), depth + 1);
        return;
      }
      // not a contract refusal: either provably never sent ('not-submitted') or UNKNOWN. Unknown outcomes keep their reservations and are resolved by the chain only.
      const se = e instanceof SubmissionError ? e : null;
      const notSent = se?.outcome === 'not-submitted';
      rec({ stage: notSent ? 'not-submitted' : 'unknown-outcome', err: redact(err.message).slice(0, 200) });
      if (!notSent) {
        await this.setState(
          items.map((i) => i.fill.fillId),
          'UNKNOWN_OUTCOME',
          redact(err.message).slice(0, 200),
        );
        const until = (se?.sentAtMs ?? startMs) + (this.c.unknownWindowMs ?? 60_000);
        for (;;) {
          // a batch is atomic: all its fill ids are used or none are
          if (await this.probe(items[0]!.fill.fillId)) {
            await this.mark(
              items.map((i) => i.fill.fillId),
              'SETTLED',
              null,
              'recovered after unknown outcome (chain confirms)',
            );
            const done = Date.now();
            for (const i of items) this.settledAt.set(i.fill.fillId, { enq: i.enqMs, done });
            return;
          }
          if (Date.now() >= until) break;
          await new Promise((r) => setTimeout(r, this.c.unknownPollMs ?? 3000));
        }
      } else if (await this.probe(items[0]!.fill.fillId)) {
        await this.mark(
          items.map((i) => i.fill.fillId),
          'SETTLED',
          null,
          'recovered (chain confirms)',
        );
        return;
      }
      // chain confirms the batch is unused AND the uncertain transaction can no longer land => safe to try again (or give up when attempts are exhausted)
      // F-86: an EXPIRED transaction (network proof: in no ledger, time bound passed) or one refused by a full node only says that Stellar is congested. It is no reason to void a matched trade: it is not counted as an attempt
      // and is sent again until the market's cutoff (checked at the top of runMarket). Congestion is answered by sending less (see `window`).
      const congested = se?.name2 === 'Sdk:Expired' || se?.name2 === 'Sdk:TRY_AGAIN_LATER';
      if (congested) this.onCongestion();
      const max = this.c.maxAttempts ?? 4;
      const again: Item[] = [];
      for (const i of items) {
        if (congested && cut !== undefined) {
          again.push(i);
          continue;
        }
        i.attempts++;
        if (i.attempts >= max) await this.fail(i, 'GaveUp', 'chain confirms unused after repeated failed submissions');
        else again.push(i);
      }
      if (again.length) {
        await this.setState(
          again.map((i) => i.fill.fillId),
          'MATCHED',
          'resubmitting after confirmed-unused',
        );
        await new Promise((r) => setTimeout(r, 1500));
        await this.runMarket(market, sub, again, depth);
      }
    }
  }
  private async fail(i: Item, name: string, msg: string) {
    await this.mark([i.fill.fillId], 'FAILED', null, `${name}: ${msg.slice(0, 200)}`);
    this.failedFills.push({ fillId: i.fill.fillId, reason: name });
    log('error', `fill ${i.fill.fillId.slice(0, 12)} refused (${name})`);
  }
  /** Authoritative chain probe that survives transient RPC faults: a failed probe must never be read as 'unused' and never abandon fills (Phase 3.2 benchmark finding). */
  private async probe(fillId: string): Promise<boolean> {
    for (let n = 0; ; n++) {
      try {
        return await this.c.chain.fillUsed(fillId);
      } catch (e) {
        if (n >= 40) throw e;
        log('warn', `chain probe failed (${redact(e).slice(0, 80)}), retrying`);
        await new Promise((r) => setTimeout(r, Math.min(1000 * (n + 1), 5000)));
      }
    }
  }
  private async setState(ids: string[], state: FillState, note: string | null) {
    await this.c.pool.query(`UPDATE clob_fills SET state=$2, error=$3 WHERE fill_id = ANY($1)`, [ids, state, note]);
  }
  private async mark(ids: string[], state: 'SETTLED' | 'FAILED', tx: string | null, note: string | null) {
    await this.c.pool.query(
      `UPDATE clob_fills SET state=$2, tx_hash=COALESCE($3,tx_hash), error=$4, settled_ms=$5, settled_at=CASE WHEN $2='SETTLED' THEN now() ELSE settled_at END WHERE fill_id = ANY($1)`,
      [ids, state, tx, note, Date.now()],
    );
    for (const id of ids) {
      const f = this.liveFills.get(id);
      if (!f) continue;
      this.liveFills.delete(id);
      try {
        if (state === 'SETTLED') this.c.onSettled?.(f, tx);
        else this.c.onFailed?.(f, (note ?? 'FAILED').split(':')[0]!);
      } catch (e) {
        log('error', `dispatcher callback: ${redact(e)}`);
      }
    }
  }
}
