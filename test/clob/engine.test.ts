import { describe, it, expect } from 'vitest';
import { Harness, hashOf, contractAccepts, KEYS, MARKET, T0, CUT, DOMAIN } from './helpers.js';
import { signCancel, type SignedOrder } from '../../src/clob/message.js';
import { boundedLimitPrice, Engine } from '../../src/clob/engine.js';
import { createHash } from 'node:crypto';

const k = (n: bigint) => n * 1000n; // price helper: 600 -> 600_000

describe('matching: the four pair kinds', () => {
  it('Buy Yes x Sell Yes = TRADE at the resting price', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 10n); // rests: ask 500k
    h.order('alice', 0, 0, k(600n), 10n); // crosses
    expect(h.fills).toHaveLength(1);
    const f = h.fills[0]!;
    expect([f.kind, f.qty, f.price]).toEqual(['TRADE', 10n, 500_000n]);
    expect(f.a.order.maker).toBe('alice');
    expect(f.b.order.maker).toBe('bob');
    expect(h.eng.orders.size).toBe(0);
  });
  it('Buy Yes x Buy No = MINT (prices sum to >= 1)', () => {
    const h = new Harness();
    h.order('bob', 1, 0, k(450n), 10n); // Buy No@450k -> ask Yes@550k
    h.order('alice', 0, 0, k(600n), 10n); // Buy Yes@600k crosses
    const f = h.fills[0]!;
    expect([f.kind, f.price]).toEqual(['MINT', 550_000n]);
    expect(f.a.order.outcome).toBe(0);
    expect(f.b.order.outcome).toBe(1);
    expect(contractAccepts(f)).toBeNull();
  });
  it('Sell Yes x Sell No = MERGE (prices sum to <= 1)', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 10n); // Sell Yes@500k rests (ask)
    h.order('alice', 1, 1, k(400n), 10n); // Sell No@400k -> bid Yes@600k crosses
    const f = h.fills[0]!;
    expect([f.kind, f.price]).toEqual(['MERGE', 500_000n]);
    expect(f.a.order.side).toBe(1);
    expect(f.a.order.outcome).toBe(0);
    expect(f.b.order.outcome).toBe(1);
    expect(contractAccepts(f)).toBeNull();
  });
  it('Buy No x Sell No = TRADE of outcome 1 priced in No terms', () => {
    const h = new Harness();
    h.order('bob', 1, 1, k(300n), 10n); // Sell No@300k -> bid Yes@700k
    h.order('alice', 1, 0, k(400n), 10n); // Buy No@400k -> ask Yes@600k crosses (bid 700k >= ask 600k)
    const f = h.fills[0]!;
    expect([f.kind, f.price]).toEqual(['TRADE', 300_000n]); // resting Sell No price
    expect(f.a.order.maker).toBe('alice');
    expect(f.a.order.outcome).toBe(1);
    expect(contractAccepts(f)).toBeNull();
  });
});

describe('priority, partial fills and order types', () => {
  it('price priority then time priority', () => {
    const h = new Harness();
    const a = h.order('bob', 0, 1, k(520n), 5n),
      b = h.order('carol', 0, 1, k(510n), 5n),
      c = h.order('dave', 0, 1, k(510n), 5n);
    h.order('alice', 0, 0, k(600n), 12n);
    expect(h.fills.map((f) => [f.b.order.maker, f.qty, f.price])).toEqual([
      ['carol', 5n, 510_000n],
      ['dave', 5n, 510_000n],
      ['bob', 2n, 520_000n],
    ]);
    expect(h.eng.orders.get(hashOf(a.eff))!.rem).toBe(3n);
    void b;
    void c;
  });
  it('partial fill rests the remainder (GTC) and IOC cancels it', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 4n);
    const g = h.order('alice', 0, 0, k(600n), 10n);
    expect(h.eng.orders.get(hashOf(g.eff))!.rem).toBe(6n);
    const h2 = new Harness();
    h2.order('bob', 0, 1, k(500n), 4n);
    const i = h2.order('alice', 0, 0, k(600n), 10n, { tif: 'IOC' });
    expect(h2.reasons(i.eff)).toEqual(['IOC_REMAINDER']);
    expect(h2.eng.orders.size).toBe(0);
    expect(h2.fills[0]!.qty).toBe(4n);
  });
  it('FOK fills entirely or not at all', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 4n);
    expect(h.reasons(h.order('alice', 0, 0, k(600n), 10n, { tif: 'FOK' }).eff)).toEqual(['FOK_NOT_FILLABLE']);
    expect(h.fills).toHaveLength(0);
    expect(h.eng.orders.size).toBe(1);
    h.order('carol', 0, 1, k(500n), 6n);
    h.order('alice', 0, 0, k(600n), 10n, { tif: 'FOK' });
    expect(h.fills.reduce((s, f) => s + f.qty, 0n)).toBe(10n);
  });
  it('post-only is rejected if it would cross and rests otherwise', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 4n);
    expect(h.reasons(h.order('alice', 0, 0, k(600n), 4n, { postOnly: true }).eff)).toEqual(['POST_ONLY_WOULD_CROSS']);
    const ok = h.order('alice', 0, 0, k(400n), 4n, { postOnly: true });
    expect(ok.eff.some((e) => e.e === 'RESTING')).toBe(true);
  });
  it('self-trade prevention cancels the taker remainder and never self-fills', () => {
    const h = new Harness();
    h.order('alice', 0, 1, k(500n), 4n);
    const r = h.order('alice', 0, 0, k(600n), 4n);
    expect(h.reasons(r.eff)).toEqual(['SELF_TRADE_PREVENTED']);
    expect(h.fills).toHaveLength(0);
    expect(h.eng.orders.size).toBe(1);
  });
  it('a limit that does not cross rests; the book never stays crossed', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(600n), 4n);
    h.order('alice', 0, 0, k(500n), 4n);
    const t = h.eng.top();
    expect(t.bid).toBe(500_000n);
    expect(t.ask).toBe(600_000n);
  });
  it('marketable limit price is bounded by the slippage the user allows', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 4n);
    expect(boundedLimitPrice(h.eng, 0, 0, 20_000n)).toBe(520_000n);
    expect(boundedLimitPrice(h.eng, 0, 0, 0n)).toBe(500_000n);
    expect(boundedLimitPrice(new Harness().eng, 0, 0, 5n)).toBeNull();
  });
});

describe('authorization and risk checks', () => {
  it('rejects forged, wrong-market, expired, duplicate, unfunded and key-less orders', () => {
    const h = new Harness();
    const good = h.order('alice', 0, 0, k(400n), 5n);
    expect(h.reasons(h.ev({ t: 'ORDER', ts: h.ts, signed: good.signed, tif: 'GTC', postOnly: false }))).toEqual([
      'DUPLICATE',
    ]);
    const forged: SignedOrder = { ...good.signed, order: { ...good.signed.order, price: k(900n), nonce: 99n } };
    expect(h.reasons(h.ev({ t: 'ORDER', ts: h.ts, signed: forged, tif: 'GTC', postOnly: false }))).toEqual([
      'BAD_SIGNATURE',
    ]);
    expect(h.reasons(h.order('alice', 0, 0, k(400n), 5n, { market: '08'.repeat(32) }).eff)).toEqual(['WRONG_MARKET']);
    expect(h.reasons(h.order('alice', 0, 0, k(400n), 5n, { expiry: BigInt(T0) }).eff)).toEqual(['EXPIRED']);
    expect(h.reasons(h.order('alice', 0, 0, k(900n), 2_000_000n).eff)).toEqual(['INSUFFICIENT_FUNDS']);
    expect(h.reasons(h.order('bob', 0, 1, k(500n), 5000n).eff)).toEqual(['INSUFFICIENT_FUNDS']); // short on shares
    expect(h.reasons(h.order('alice', 0, 0, 0n, 5n).eff)).toEqual(['BAD_ORDER']);
    const h2 = new Harness(false); // nobody has a registered key
    expect(h2.reasons(h2.order('alice', 0, 0, k(400n), 5n).eff)).toEqual(['NO_TRADING_KEY']);
  });
  it('resting orders reserve funds: the same cash cannot back two orders', () => {
    const h = new Harness(true, 1000n, 0n);
    h.order('alice', 0, 0, k(600n), 1000n); // reserves 600
    expect(h.reasons(h.order('alice', 0, 0, k(600n), 1000n).eff)).toEqual(['INSUFFICIENT_FUNDS']);
    expect(h.eng.available('alice').cash).toBe(400n);
  });
  it('a withdrawal (SYNC) cancels the newest uncovered orders; no order is left unfunded', () => {
    const h = new Harness(true, 1000n, 0n);
    const o1 = h.order('alice', 0, 0, k(500n), 1000n),
      o2 = h.order('alice', 0, 0, k(100n), 1000n);
    const eff = h.sync('alice', 500n, 0n, 0n);
    expect(eff.filter((e) => e.e === 'CANCELLED').map((e) => (e as any).hash)).toEqual([hashOf(o2.eff)]);
    expect(h.eng.orders.has(hashOf(o1.eff))).toBe(true);
    expect(h.eng.available('alice').cash).toBeGreaterThanOrEqual(0n);
  });
  it('cancel requires the maker key; cancel-all (by nonce) cancels earlier orders only', () => {
    const h = new Harness();
    const o = h.order('alice', 0, 0, k(400n), 5n);
    expect(h.reasons(h.cancel('alice', hashOf(o.eff), 'bob'))).toEqual(['BAD_CANCEL_SIGNATURE']);
    expect(h.eng.orders.size).toBe(1);
    expect(h.reasons(h.cancel('alice', hashOf(o.eff)))).toEqual(['USER_CANCEL']);
    expect(h.reasons(h.cancel('alice', hashOf(o.eff)))).toEqual(['UNKNOWN_ORDER']);
    const a = h.order('alice', 0, 0, k(400n), 5n, { nonce: 10n }),
      b = h.order('alice', 0, 0, k(410n), 5n, { nonce: 20n });
    const msg = createHash('sha256').update(`PMCANCELALL1|${MARKET}|alice|15`).digest('hex');
    const eff = h.ev({
      t: 'CANCEL_ALL',
      ts: h.ts,
      maker: 'alice',
      beforeNonce: '15',
      sig: signCancel(KEYS['alice']!, msg),
    });
    expect(eff.map((e) => e.e)).toEqual(['CANCELLED']);
    expect(h.eng.orders.has(hashOf(b.eff))).toBe(true);
    void a;
    expect(h.reasons(h.order('alice', 0, 0, k(300n), 1n, { nonce: 14n }).eff)).toEqual(['CANCELLED_BY_NONCE']);
  });
  it('expired resting orders are skipped and removed, and the cutoff closes the market', () => {
    const h = new Harness();
    h.order('bob', 0, 1, k(500n), 5n, { expiry: BigInt(T0 + 50) });
    h.ts = T0 + 60;
    h.order('alice', 0, 0, k(600n), 5n);
    expect(h.fills).toHaveLength(0);
    expect(h.log.some((e) => e.e === 'CANCELLED' && e.reason === 'EXPIRED')).toBe(true);
    h.ts = CUT;
    expect(h.reasons(h.order('alice', 0, 0, k(100n), 1n).eff)).toEqual(['MARKET_CLOSED']);
    expect(h.eng.closed || h.eng.now >= CUT).toBe(true);
  });
  it('time may not go backwards', () => {
    const h = new Harness();
    h.ts = T0 + 100;
    h.ev({ t: 'TICK', ts: h.ts });
    expect(() => h.ev({ t: 'TICK', ts: T0 + 50 })).toThrow();
  });
});

describe('accounting mirrors the contract', () => {
  it('trade/mint/merge cash and share movements match the on-chain formulas (ceil to the buyer)', () => {
    const h = new Harness(true, 1000n, 100n);
    h.order('bob', 0, 1, 500_000n, 10n);
    h.order('alice', 0, 0, 600_000n, 10n); // 10 @ 0.5 = 5
    expect([h.eng.accts.get('alice')!.balance, h.eng.accts.get('bob')!.balance]).toEqual([995n, 1005n]);
    h.order('carol', 0, 1, 550_000n, 3n);
    h.order('dave', 0, 0, 550_000n, 3n); // 1.65 -> ceil 2
    expect([h.eng.accts.get('dave')!.balance, h.eng.accts.get('carol')!.balance]).toEqual([998n, 1002n]);
    const sumBal = [...h.eng.accts.values()].reduce((s, a) => s + a.balance, 0n);
    expect(sumBal).toBe(4000n); // trades only move cash
  });
});
