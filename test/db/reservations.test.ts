import { describe, it, expect, beforeAll } from 'vitest';
import { RegistryStore } from '../../src/registry/store.js';
import { ChainReservations, type ReservationChain } from '../../src/orderentry/reservations.js';
import { SubmissionError } from '../../src/clob/transport.js';
import { ContractError } from '../../src/onchain/pm.js';
import { signWalletOrder, orderHash, keyFromSeed } from '../../src/clob/message.js';
import { DOMAIN } from '../clob/helpers.js';

const url = process.env['TEST_DATABASE_URL']!;
const k = keyFromSeed('11'.repeat(32));
const so = (n: bigint) =>
  signWalletOrder(DOMAIN, k, {
    marketId: 'ab'.repeat(32),
    maker: 'GTEST',
    outcome: 0,
    side: 0,
    price: 500_000n,
    qty: 1000n,
    expiry: 2_000_000_000n,
    nonce: n,
    maxFee: 10n,
  });
class FakeChain implements ReservationChain {
  reserved = new Set<string>();
  sends = 0;
  unknownOnce = false;
  refuse = new Set<string>();
  tx = 0;
  async reserveOrders(_s: string, orders: ReturnType<typeof so>[]) {
    this.sends++;
    for (const o of orders)
      if (this.refuse.has(orderHash(DOMAIN, o.order, k.publicKey)))
        throw new ContractError(35, 'AlreadyReserved', 'refused');
    for (const o of orders) this.reserved.add(orderHash(DOMAIN, o.order, k.publicKey));
    if (this.unknownOnce) {
      this.unknownOnce = false;
      throw new SubmissionError('Sdk:ConfirmTimeout', 'no confirmation', 'unknown');
    }
    return { txHash: `tx${++this.tx}`, ms: 1 };
  }
  async cancelOrders(_s: string, orders: { nonce: bigint }[]) {
    this.sends++;
    for (const o of orders)
      for (const h of [...this.reserved])
        if (h === orderHash(DOMAIN, { ...so(o.nonce).order }, k.publicKey)) this.reserved.delete(h);
    return { txHash: `tx${++this.tx}`, ms: 1 };
  }
  async reservedOf(h: string) {
    return this.reserved.has(h) ? 1n : 0n;
  }
}
describe('durable reservation manager (Postgres)', () => {
  let store: RegistryStore;
  beforeAll(async () => {
    store = RegistryStore.connect(url);
    await store.migrate();
    await store.pool.query('DELETE FROM clob_reservations');
  });
  it('persists RESERVING -> RESERVED -> RELEASED, batches orders, and refunds idempotently', async () => {
    const ch = new FakeChain();
    const r = new ChainReservations({ chain: ch, pool: store.pool, domain: DOMAIN, slots: ['a'], flushMs: 80 });
    const [o1, o2, o3] = [so(1n), so(2n), so(3n)];
    const res = await Promise.all([o1, o2, o3].map((o) => r.reserve(o, k.publicKey)));
    expect(res.every((x) => x.ok)).toBe(true);
    expect(ch.sends).toBeLessThan(3); // micro-batched: fewer transactions than orders
    const h1 = orderHash(DOMAIN, o1.order, k.publicKey);
    expect(
      (await store.pool.query('SELECT state FROM clob_reservations WHERE order_hash=$1', [h1])).rows[0].state,
    ).toBe('RESERVED');
    await r.release(o1.order, k.publicKey);
    expect(
      (await store.pool.query('SELECT state FROM clob_reservations WHERE order_hash=$1', [h1])).rows[0].state,
    ).toBe('RELEASED');
    expect(ch.reserved.has(h1)).toBe(false);
  });
  it('an UNKNOWN submission outcome is reconciled against the chain and never resent blindly', async () => {
    const ch = new FakeChain();
    ch.unknownOnce = true;
    const r = new ChainReservations({
      chain: ch,
      pool: store.pool,
      domain: DOMAIN,
      slots: ['a'],
      flushMs: 5,
      unknownWindowMs: 5_000,
    });
    const res = await r.reserve(so(10n), k.publicKey);
    expect(res.ok).toBe(true);
    expect(ch.sends).toBe(1); // the chain already shows the reservation: no second transaction
  });
  it('a contract refusal of one order in a batch bisects: the others still reserve, the refused one is reported', async () => {
    const ch = new FakeChain();
    const bad = so(21n);
    ch.refuse.add(orderHash(DOMAIN, bad.order, k.publicKey));
    const r = new ChainReservations({ chain: ch, pool: store.pool, domain: DOMAIN, slots: ['a', 'b'], flushMs: 100 });
    const res = await Promise.all([so(20n), bad, so(22n), so(23n)].map((o) => r.reserve(o, k.publicKey)));
    expect(res.map((x) => x.ok)).toEqual([true, false, true, true]);
    expect(r.stats.bisections).toBeGreaterThan(0);
  });
  it('recovery finishes interrupted reservations from the chain', async () => {
    const ch = new FakeChain();
    const o = so(30n);
    const h = orderHash(DOMAIN, o.order, k.publicKey);
    ch.reserved.add(h);
    await store.pool.query(
      `INSERT INTO clob_reservations (order_hash, market_id, maker, side, payload, state, created_ms, updated_ms) VALUES ($1,'m','GTEST',0,'{}','RESERVING',1,1) ON CONFLICT (order_hash) DO UPDATE SET state='RESERVING'`,
      [h],
    );
    const o2 = so(31n);
    const h2 = orderHash(DOMAIN, o2.order, k.publicKey);
    await store.pool.query(
      `INSERT INTO clob_reservations (order_hash, market_id, maker, side, payload, state, created_ms, updated_ms) VALUES ($1,'m','GTEST',0,'{}','RESERVING',1,1) ON CONFLICT (order_hash) DO UPDATE SET state='RESERVING'`,
      [h2],
    );
    const r = new ChainReservations({ chain: ch, pool: store.pool, domain: DOMAIN, slots: ['a'] });
    const out = await r.recover();
    expect(out.reserving).toBeGreaterThanOrEqual(2);
    expect((await store.pool.query('SELECT state FROM clob_reservations WHERE order_hash=$1', [h])).rows[0].state).toBe(
      'RESERVED',
    );
    expect(
      (await store.pool.query('SELECT state FROM clob_reservations WHERE order_hash=$1', [h2])).rows[0].state,
    ).toBe('REJECTED');
  });
});
describe('orphan sweep', () => {
  it('refunds reservations left behind by a crashed process and leaves nothing reserved', async () => {
    const { RegistryStore: RS } = await import('../../src/registry/store.js');
    const st = RS.connect(url);
    await st.migrate();
    const ch = new FakeChain();
    const r = new ChainReservations({ chain: ch, pool: st.pool, domain: DOMAIN, slots: ['a'], flushMs: 5 });
    const a = so(40n),
      b = so(41n);
    await r.reserve(a, k.publicKey);
    await r.reserve(b, k.publicKey);
    const hb = orderHash(DOMAIN, b.order, k.publicKey);
    ch.reserved.delete(hb); // b already refunded on-chain
    const r2 = new ChainReservations({ chain: ch, pool: st.pool, domain: DOMAIN, slots: ['a'], flushMs: 5 });
    const out = await r2.sweepOrphans();
    expect(out.released).toBeGreaterThanOrEqual(1);
    expect(out.alreadyZero).toBeGreaterThanOrEqual(1);
    expect(ch.reserved.has(orderHash(DOMAIN, a.order, k.publicKey))).toBe(false);
    expect(
      (await st.pool.query(`SELECT count(*)::int c FROM clob_reservations WHERE state IN ('RESERVED','RELEASING')`))
        .rows[0].c,
    ).toBe(0);
    await st.close();
  });
});
