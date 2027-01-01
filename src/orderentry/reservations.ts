// Phase 4.2: order-specific collateral reservations for wallet-funded orders.
// A wallet BUY order is admitted only after `reserve_orders` has pulled its full worst-case collateral from the wallet into the vault (bounded allowance, signed order);
// a wallet SELL order only after its shares are locked in the vault. Funds/shares of a reserved order cannot be spent elsewhere, revoked or oversubscribed.
// When the order's book life ends the reservation is refunded to the wallet (`cancel_orders`, destination fixed to the order's maker). State is persisted for recovery.
import type { Pool } from 'pg';
import { randomBytes } from 'node:crypto';
import type { Order, SignedOrder, Domain } from '../clob/message.js';
import { orderHash } from '../clob/message.js';
import { enc, dec } from '../clob/journal.js';
import { ContractError } from '../onchain/pm.js';
import { SubmissionError } from '../clob/transport.js';
import { log, redact } from '../redact.js';

export type ReserveResult = { ok: true } | { ok: false; code: string; message: string };
export interface ReservationPort {
  /** Reserves collateral / locks shares for a signed wallet order; resolves only when the chain has confirmed. */
  reserve(so: SignedOrder, keyHex: string): Promise<ReserveResult>;
  /** Cancels the wallet order on-chain and refunds its remaining reservation to the wallet. Resolves when confirmed. Idempotent. */
  release(o: Order, keyHex: string): Promise<void>;
}
export interface ReservationChain {
  reserveOrders(slot: string, orders: SignedOrder[]): Promise<{ txHash: string | null; ms: number }>;
  cancelOrders(slot: string, orders: Order[]): Promise<{ txHash: string | null; ms: number }>;
  reservedOf(orderHashHex: string): Promise<bigint>;
}
export interface ReservationCfg {
  chain: ReservationChain;
  pool?: Pool;
  domain: Domain;
  slots: string[];
  maxBatch?: number; // default 20 (contract limit 30; keeps the transaction well inside the event budget)
  flushMs?: number; // micro-batching window, default 150 ms
  unknownWindowMs?: number; // default 60 s
  /** chain write attempts for transient (not-submitted) failures */
  attempts?: number;
}
interface Q<T> {
  item: T;
  key: string;
  res: (v: any) => void;
  rej: (e: unknown) => void;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ChainReservations implements ReservationPort {
  private rq: Q<SignedOrder>[] = [];
  private cq: Q<Order>[] = [];
  private idle: string[];
  private timer?: NodeJS.Timeout;
  private busy = 0;
  readonly txs: { kind: 'reserve' | 'release'; hash: string; n: number }[] = [];
  readonly stats = {
    reserveTx: 0,
    reserveOk: 0,
    reserveRejected: 0,
    releaseTx: 0,
    releaseOk: 0,
    bisections: 0,
    failedTx: 0,
  };
  private waiters: ((s: string) => void)[] = [];
  constructor(private readonly c: ReservationCfg) {
    this.idle = [...c.slots];
  }
  private hash(o: Order, key: string) {
    return orderHash(this.c.domain, o, key);
  }
  private async db(sql: string, p: unknown[]) {
    if (this.c.pool) await this.c.pool.query(sql, p);
  }
  private slot(): Promise<string> {
    const s = this.idle.shift();
    return s ? Promise.resolve(s) : new Promise((r) => this.waiters.push(r));
  }
  private give(s: string) {
    const w = this.waiters.shift();
    if (w) w(s);
    else this.idle.push(s);
  }
  private kick() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.c.flushMs ?? 150);
  }

  async reserve(so: SignedOrder, keyHex: string): Promise<ReserveResult> {
    const h = this.hash(so.order, keyHex);
    const now = Date.now();
    await this.db(
      `INSERT INTO clob_reservations (order_hash, market_id, maker, side, payload, state, created_ms, updated_ms) VALUES ($1,$2,$3,$4,$5,'RESERVING',$6,$6) ON CONFLICT (order_hash) DO NOTHING`,
      [h, so.order.marketId, so.order.maker, so.order.side, enc(so), now],
    );
    return new Promise((res, rej) => {
      this.rq.push({ item: so, key: h, res, rej });
      this.kick();
    });
  }
  release(o: Order, keyHex: string): Promise<void> {
    return new Promise((res, rej) => {
      this.cq.push({ item: o, key: this.hash(o, keyHex), res, rej });
      this.kick();
    });
  }
  private async flush() {
    const max = this.c.maxBatch ?? 20;
    while ((this.rq.length || this.cq.length) && (this.idle.length || this.busy < this.c.slots.length)) {
      const useReserve = this.rq.length >= this.cq.length || !this.cq.length; // cancels/refunds never starve reservations, and vice versa
      const slot = await this.slot();
      this.busy++;
      if (useReserve && this.rq.length) {
        const b = this.rq.splice(0, max);
        void this.runReserve(slot, b).finally(() => {
          this.busy--;
          this.give(slot);
          this.kick();
        });
      } else if (this.cq.length) {
        const b = this.cq.splice(0, max);
        void this.runRelease(slot, b).finally(() => {
          this.busy--;
          this.give(slot);
          this.kick();
        });
      } else {
        this.busy--;
        this.give(slot);
        break;
      }
    }
  }
  private async runReserve(slot: string, b: Q<SignedOrder>[]): Promise<void> {
    if (!b.length) return;
    this.stats.reserveTx++;
    try {
      const tx = await this.withRetry(
        () =>
          this.c.chain.reserveOrders(
            slot,
            b.map((x) => x.item),
          ),
        () => this.allReserved(b),
      );
      if (tx) this.txs.push({ kind: 'reserve', hash: tx, n: b.length });
      for (const x of b) {
        this.stats.reserveOk++;
        await this.db(
          `UPDATE clob_reservations SET state='RESERVED', reserve_tx=$2, updated_ms=$3 WHERE order_hash=$1`,
          [x.key, tx, Date.now()],
        );
        x.res({ ok: true });
      }
    } catch (e) {
      const ce = e instanceof ContractError ? e : null;
      if (ce && b.length > 1 && ce.code !== null) {
        this.stats.bisections++;
        const h = b.length >> 1;
        await this.runReserve(slot, b.slice(0, h));
        await this.runReserve(slot, b.slice(h));
        return;
      }
      this.stats.failedTx++;
      for (const x of b) {
        // a refusal is only reported after the CHAIN confirms nothing is reserved (an ambiguous tx may have landed: Phase 4.2 trace of 36 orders / 13,860 base units)
        let on: boolean | null = null;
        try {
          on = (await this.c.chain.reservedOf(x.key)) > 0n;
        } catch {
          on = null;
        }
        if (on) {
          this.stats.reserveOk++;
          await this.db(
            `UPDATE clob_reservations SET state='RESERVED', error='reconciled: landed despite reported failure', updated_ms=$2 WHERE order_hash=$1`,
            [x.key, Date.now()],
          );
          x.res({ ok: true });
          continue;
        }
        this.stats.reserveRejected++;
        x.res({ ok: false, code: ce?.name2 ?? 'RESERVE_FAILED', message: redact(e).slice(0, 160) });
        await this.db(`UPDATE clob_reservations SET state=$4, error=$2, updated_ms=$3 WHERE order_hash=$1`, [
          x.key,
          (ce?.name2 ?? 'RESERVE_FAILED') + (on === null ? ' (chain check failed)' : ''),
          Date.now(),
          on === null ? 'RESERVING' : 'REJECTED',
        ]);
      }
    }
  }
  private async runRelease(slot: string, b: Q<Order>[]): Promise<void> {
    if (!b.length) return;
    this.stats.releaseTx++;
    for (const x of b)
      await this.db(
        `UPDATE clob_reservations SET state='RELEASING', updated_ms=$2 WHERE order_hash=$1 AND state IN ('RESERVED','RESERVING')`,
        [x.key, Date.now()],
      );
    try {
      const tx = await this.withRetry(
        () =>
          this.c.chain.cancelOrders(
            slot,
            b.map((x) => x.item),
          ),
        async () => (await Promise.all(b.map((x) => this.c.chain.reservedOf(x.key)))).every((r) => r === 0n),
      );
      if (tx) this.txs.push({ kind: 'release', hash: tx, n: b.length });
      for (const x of b) {
        this.stats.releaseOk++;
        await this.db(
          `UPDATE clob_reservations SET state='RELEASED', release_tx=$2, updated_ms=$3 WHERE order_hash=$1`,
          [x.key, tx, Date.now()],
        );
        x.res(undefined);
      }
    } catch (e) {
      const ce = e instanceof ContractError ? e : null;
      if (ce && b.length > 1 && ce.code !== null) {
        this.stats.bisections++;
        const h = b.length >> 1;
        await this.runRelease(slot, b.slice(0, h));
        await this.runRelease(slot, b.slice(h));
        return;
      }
      this.stats.failedTx++;
      for (const x of b) x.rej(e);
    }
  }
  private async allReserved(b: Q<SignedOrder>[]): Promise<boolean> {
    for (const x of b) if ((await this.c.chain.reservedOf(x.key)) === 0n) return false;
    return true;
  }
  /** Sends one transaction; an UNKNOWN outcome is reconciled against the chain (never blindly resent): `landed()` is true when the effect is visible on-chain. */
  private async withRetry(
    send: () => Promise<{ txHash: string | null }>,
    landed: () => Promise<boolean>,
  ): Promise<string | null> {
    const n = this.c.attempts ?? 4;
    for (let a = 0; ; a++) {
      try {
        return (await send()).txHash;
      } catch (e) {
        const se = e instanceof SubmissionError ? e : null;
        if (!se) throw e;
        if (se.outcome === 'unknown') {
          const until = se.sentAtMs + (this.c.unknownWindowMs ?? 60_000);
          for (;;) {
            if (await landed()) return null;
            if (Date.now() >= until) break;
            await sleep(3000);
          }
        }
        if (a + 1 >= n) throw e;
        await sleep(1500);
      }
    }
  }
  /** Crash recovery: finish interrupted reservations/releases using the chain as the authority. Returns what it resolved. */
  async recover(): Promise<{ reserving: number; releasing: number }> {
    if (!this.c.pool) return { reserving: 0, releasing: 0 };
    let reserving = 0,
      releasing = 0;
    for (const r of (
      await this.c.pool.query(
        `SELECT order_hash, payload, state FROM clob_reservations WHERE state IN ('RESERVING','RELEASING')`,
      )
    ).rows) {
      const so = dec<SignedOrder>(r.payload);
      if (r.state === 'RESERVING') {
        const on = (await this.c.chain.reservedOf(r.order_hash)) > 0n;
        await this.c.pool.query(`UPDATE clob_reservations SET state=$2, error=$3, updated_ms=$4 WHERE order_hash=$1`, [
          r.order_hash,
          on ? 'RESERVED' : 'REJECTED',
          on ? null : 'recovered: not reserved on-chain',
          Date.now(),
        ]);
        reserving++;
      } else {
        log('info', `reservation ${String(r.order_hash).slice(0, 12)} release resumed`);
        releasing++;
        void so;
      }
    }
    return { reserving, releasing };
  }
  /** Startup sweep (call ONLY when the order book is empty, i.e. before accepting orders): every reservation still RESERVED/RELEASING belongs to an order that no longer exists in memory, so refund it
   *  (platform cancel_orders pays only the wallet). Chain is the truth: entries already at 0 on-chain are just marked RELEASED. Returns {released, alreadyZero}. */
  async sweepOrphans(): Promise<{ released: number; alreadyZero: number }> {
    if (!this.c.pool) return { released: 0, alreadyZero: 0 };
    let released = 0,
      alreadyZero = 0;
    const todo: Promise<void>[] = [];
    for (const r of (
      await this.c.pool.query(
        `SELECT order_hash, payload FROM clob_reservations WHERE state IN ('RESERVED','RELEASING','REJECTED')`,
      )
    ).rows) {
      // REJECTED included: a refusal reported to the caller must never leave a landed reservation behind (chain is the truth)
      const so = dec<SignedOrder>(r.payload);
      if ((await this.c.chain.reservedOf(r.order_hash)) === 0n) {
        await this.c.pool.query(
          `UPDATE clob_reservations SET state='RELEASED', error='sweep: already 0 on-chain', updated_ms=$2 WHERE order_hash=$1`,
          [r.order_hash, Date.now()],
        );
        alreadyZero++;
        continue;
      }
      todo.push(
        new Promise<void>((res, rej) => {
          this.cq.push({ item: so.order, key: r.order_hash, res, rej });
          this.kick();
        }),
      );
      released++;
    }
    await Promise.all(todo);
    return { released, alreadyZero };
  }
}

/** In-memory port for unit tests: honours the same contract semantics (one reservation per order, atomic refusal) without a chain. */
export class MockReservations implements ReservationPort {
  readonly reserved = new Map<string, SignedOrder>();
  readonly released = new Set<string>();
  refuse = new Set<string>();
  delayMs = 0;
  calls = { reserve: 0, release: 0 };
  constructor(private readonly domain: Domain) {}
  async reserve(so: SignedOrder, keyHex: string): Promise<ReserveResult> {
    this.calls.reserve++;
    if (this.delayMs) await sleep(this.delayMs);
    const h = orderHash(this.domain, so.order, keyHex);
    if (this.refuse.has(so.order.maker))
      return { ok: false, code: 'InsufficientBalance', message: 'wallet cannot fund the reservation' };
    if (this.reserved.has(h)) return { ok: false, code: 'AlreadyReserved', message: 'order already reserved' };
    this.reserved.set(h, so);
    return { ok: true };
  }
  async release(o: Order, keyHex: string): Promise<void> {
    this.calls.release++;
    this.released.add(orderHash(this.domain, o, keyHex));
  }
}
void randomBytes;
