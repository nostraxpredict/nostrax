import { describe, it, expect } from 'vitest';
import { mkService, order, hashOf, cancelSig, U, keys, M1, M2 } from './helpers.js';

const setup = (over: Parameters<typeof mkService>[0] = {}, users = ['alice', 'bob', 'carol']) => {
  const x = mkService(over);
  for (const u of users) x.addUser(u, 1000n);
  return x;
};
const BOOK = (x: ReturnType<typeof setup>, m = M1) => {
  const b = x.svc.book(m);
  if (!b.ok) throw new Error('book');
  return b;
};

describe('order-entry service: access, authorization, idempotency, rate limits', () => {
  it('rejects unknown API keys and never reveals which part was wrong', async () => {
    const x = setup();
    const r = await x.svc.submit('nope-nope-nope', {
      clientOrderId: 'c1',
      signed: order('alice', M1, 0, 0, 500_000n, 1n),
    });
    expect(r).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
  });
  it('an authenticated account cannot submit an order for another maker, nor with a foreign key', async () => {
    const x = setup();
    const forMaker = await x.svc.submit(x.apiKeys['bob']!, {
      clientOrderId: 'c1',
      signed: order('alice', M1, 0, 0, 500_000n, 1n),
    });
    expect(forMaker).toMatchObject({ ok: false, code: 'FORBIDDEN_MAKER' });
    const o = order('bob', M1, 0, 0, 500_000n, 1n);
    const forged = { ...o, order: { ...o.order, maker: 'bob' }, sig: order('alice', M1, 0, 0, 500_000n, 1n).sig };
    expect(await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'c2', signed: forged })).toMatchObject({
      ok: false,
      code: 'BAD_SIGNATURE',
    });
  });
  it('idempotency: a retry returns the original result without a second order; a changed payload under the same id is refused', async () => {
    const x = setup();
    const so = order('alice', M1, 0, 0, 500_000n, 2n);
    const a = await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'same', signed: so });
    const b = await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'same', signed: so });
    expect(a.ok && b.ok && (b as { duplicate?: boolean }).duplicate).toBe(true);
    expect(BOOK(x).bids.length).toBe(1);
    expect(
      await x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: 'same',
        signed: order('alice', M1, 0, 0, 510_000n, 2n),
      }),
    ).toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    // the same SIGNED order under a new clientOrderId is refused by the engine (DUPLICATE), never doubled
    expect(await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'other', signed: so })).toMatchObject({
      ok: false,
      code: 'DUPLICATE',
    });
  });
  it('rate limiting is per account and identical for every account (no privileged role)', async () => {
    const x = setup({ ratePerSec: 2, burst: 3 });
    let limited = 0,
      ok = 0;
    for (let i = 0; i < 10; i++) {
      const r = await x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: `r${i}`,
        signed: order('alice', M1, 0, 0, 400_000n + BigInt(i) * 1000n, 1n),
      });
      if (r.ok) ok++;
      else if (r.code === 'RATE_LIMITED') limited++;
    }
    expect(ok).toBeLessThanOrEqual(4);
    expect(limited).toBeGreaterThanOrEqual(6);
    expect(
      (await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'b1', signed: order('bob', M1, 0, 0, 400_000n, 1n) })).ok,
    ).toBe(true); // another account is unaffected
    x.clock.adv(2000);
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 'later',
          signed: order('alice', M1, 0, 0, 390_000n, 1n),
        })
      ).ok,
    ).toBe(true);
  });
  it('queries are scoped to the authenticated account', async () => {
    const x = setup();
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'c1',
      signed: order('alice', M1, 0, 0, 500_000n, 1n),
    });
    expect(r.ok).toBe(true);
    const hash = (r as { hash: string }).hash;
    expect(x.svc.orderStatus(x.apiKeys['bob']!, hash)).toMatchObject({ ok: false });
    expect(x.svc.openOrders(x.apiKeys['bob']!)).toMatchObject({ ok: true, orders: [] });
    expect((x.svc.openOrders(x.apiKeys['alice']!) as { orders: unknown[] }).orders.length).toBe(1);
  });
});

describe('order-entry service: market windows and settlement admission (F-33)', () => {
  it('refuses before opening, in the soft-close window and after the cutoff, with distinct reasons', async () => {
    const x = setup({ markets: [{ id: M1, opensAtS: 0 }, { id: M2 }] });
    x.svc.markets.get(M2)!.cfg.opensAtS = x.clock.s + 100;
    x.svc.tick();
    expect(
      await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'a', signed: order('alice', M2, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'NOT_OPEN' });
    x.clock.adv(3600_000 - 20_000); // 20 s before the cutoff, inside the fixed 30 s soft close
    expect(
      await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'b', signed: order('alice', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'SOFT_CLOSE' });
    x.clock.adv(40_000);
    expect(
      await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'c', signed: order('alice', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'MARKET_CLOSED' });
    expect(x.svc.listMarkets().find((m) => m.id === M1)!.status).toBe('CLOSED');
  });
  it('soft-close cancels resting orders and tells subscribers', async () => {
    const x = setup();
    const ev: string[] = [];
    x.svc.subscribe((e) => {
      if (e.type === 'market') ev.push(e.status);
    });
    await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'a', signed: order('alice', M1, 0, 0, 500_000n, 1n) });
    x.clock.adv(3600_000 - 20_000);
    x.svc.tick();
    expect(BOOK(x).bids.length).toBe(0);
    expect(ev).toContain('SOFT_CLOSED');
  });
  it('congestion refuses AGGRESSIVE orders but still accepts passive ones and cancels', async () => {
    const x = setup({ admission: { maxQueueDelayMs: 1000, priorBatchMs: 5000 } });
    const rest = await x.svc.submit(x.apiKeys['bob']!, {
      clientOrderId: 'r',
      signed: order('bob', M1, 0, 1, 500_000n, 50n),
    }); // bob sells yes: needs shares
    expect(rest).toMatchObject({ ok: false, code: 'INSUFFICIENT_FUNDS' });
    x.chain.giveShares(M1, 'bob', 0, 100n * U);
    await x.svc.syncAccount('bob');
    expect(
      (await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'r2', signed: order('bob', M1, 0, 1, 500_000n, 50n) }))
        .ok,
    ).toBe(true);
    // a backlog (40 unsettled fills' worth) makes the market congested
    for (let i = 0; i < 80; i++) x.settle.queue.push({ f: { fillId: `fake${i}` } as never, m: M1 });
    expect(
      await x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: 'take',
        signed: order('alice', M1, 0, 0, 500_000n, 1n),
      }),
    ).toMatchObject({ ok: false, code: 'CONGESTED' });
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 'passive',
          signed: order('alice', M1, 0, 0, 100_000n, 1n),
        })
      ).ok,
    ).toBe(true);
    expect(x.svc.stats.rejected['CONGESTED']).toBeGreaterThanOrEqual(1);
  });
  it('hard queue limits and the settlement-failure breaker protect the chain path', async () => {
    const x = setup({ markets: [{ id: M1, maxUnsettledFills: 3 }] });
    x.chain.giveShares(M1, 'bob', 0, 100n * U);
    await x.svc.syncAccount('bob');
    await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 's', signed: order('bob', M1, 0, 1, 500_000n, 50n) });
    for (let i = 0; i < 3; i++) x.settle.queue.push({ f: { fillId: `q${i}` } as never, m: M1 });
    expect(
      await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 't', signed: order('alice', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'QUEUE_LIMIT' });
    x.settle.queue.length = 0;
    x.svc.chainHealthy = false;
    expect(
      await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'u', signed: order('alice', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'SETTLEMENT_UNAVAILABLE' });
    x.svc.chainHealthy = true;
    expect(
      (await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'v', signed: order('alice', M1, 0, 0, 500_000n, 1n) }))
        .ok,
    ).toBe(true);
  });
  it('emergency halt refuses new orders but still lets users cancel', async () => {
    const x = setup();
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'a',
      signed: order('alice', M1, 0, 0, 500_000n, 1n),
    });
    const h = (r as { hash: string }).hash;
    x.svc.haltAll('test');
    expect(
      await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'b', signed: order('alice', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'HALTED' });
    expect(
      await x.svc.cancel(x.apiKeys['alice']!, { marketId: M1, hash: h, sig: cancelSig('alice', h) }),
    ).toMatchObject({ ok: true });
  });
});

describe('order-entry service: collateral, pending vs confirmed, settlement outcomes', () => {
  it('one pool of confirmed cash cannot be promised to two markets at once', async () => {
    const x = setup({ markets: [{ id: M1 }, { id: M2 }] }, ['alice']); // alice has 1000 USDC
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 'a',
          signed: order('alice', M1, 0, 0, 500_000n, 1500n),
        })
      ).ok,
    ).toBe(true); // reserves 750
    expect(
      await x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: 'b',
        signed: order('alice', M2, 0, 0, 500_000n, 1000n),
      }),
    ).toMatchObject({ ok: false, code: 'INSUFFICIENT_FUNDS' }); // needs 500, only 250 left
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 'c',
          signed: order('alice', M2, 0, 0, 500_000n, 400n),
        })
      ).ok,
    ).toBe(true); // 200 fits
    expect(x.svc.checkInvariants()).toEqual([]);
    const b = x.svc.balances(x.apiKeys['alice']!);
    expect(b).toMatchObject({ ok: true, confirmedCash: String(1000n * U), reservedCash: String(950n * U) });
  });
  it('idle collateral in one market is reclaimed for another when nothing is reserved there', async () => {
    const x = setup({ markets: [{ id: M1 }, { id: M2 }] }, ['alice']);
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'a',
      signed: order('alice', M1, 0, 0, 500_000n, 1800n),
    });
    const h = (r as { hash: string }).hash; // 900 reserved in M1
    await x.svc.cancel(x.apiKeys['alice']!, { marketId: M1, hash: h, sig: cancelSig('alice', h) }); // allocation stays in M1 but is idle
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 'b',
          signed: order('alice', M2, 0, 0, 500_000n, 1800n),
        })
      ).ok,
    ).toBe(true);
    expect(x.svc.checkInvariants()).toEqual([]);
  });
  it('fills are pending until the chain confirms; unconfirmed proceeds are not spendable; confirmation updates the confirmed balances exactly', async () => {
    const x = setup({ markets: [{ id: M1 }, { id: M2 }] }, ['alice', 'bob']);
    x.chain.giveShares(M1, 'bob', 0, 10n * U);
    await x.svc.syncAccount('bob');
    await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 's', signed: order('bob', M1, 0, 1, 600_000n, 10n) });
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'b',
      signed: order('alice', M1, 0, 0, 600_000n, 10n),
    });
    expect(r).toMatchObject({ ok: true, status: 'FILLED' });
    const fillId = (r as { fills: string[] }).fills[0]!;
    expect(x.svc.settlementStatus(x.apiKeys['alice']!, fillId)).toMatchObject({
      ok: true,
      fill: { state: 'PENDING_SETTLEMENT' },
    });
    const bb = x.svc.balances(x.apiKeys['bob']!);
    expect(bb).toMatchObject({ confirmedCash: String(1000n * U), pendingCashDelta: String(6n * U) }); // proceeds pending, balance still the confirmed one
    // bob cannot spend the 6 USDC of unconfirmed proceeds in another market while it is pending... but his confirmed 1000 is untouched
    expect(
      (await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'x', signed: order('bob', M2, 0, 0, 500_000n, 2000n) }))
        .ok,
    ).toBe(true); // 1000 confirmed
    expect(
      await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'y', signed: order('bob', M2, 0, 0, 500_000n, 12n) }),
    ).toMatchObject({ ok: false, code: 'INSUFFICIENT_FUNDS' }); // 6 USDC would need the pending proceeds
    x.settle.settleAll();
    expect(x.svc.settlementStatus(x.apiKeys['alice']!, fillId)).toMatchObject({ fill: { state: 'SETTLED' } });
    expect(x.svc.balances(x.apiKeys['bob']!)).toMatchObject({
      confirmedCash: String(1006n * U),
      pendingCashDelta: '0',
    });
    expect(x.svc.balances(x.apiKeys['alice']!)).toMatchObject({ confirmedCash: String(994n * U) });
    expect(x.svc.checkInvariants()).toEqual([]);
    // the service's confirmed numbers equal what the (independent) chain mirror holds
    expect(await x.chain.balance('alice')).toBe(994n * U);
    expect(await x.chain.balance('bob')).toBe(1006n * U);
  });
  it('a refused fill returns balances to the confirmed view and removes both orders from the book', async () => {
    const x = setup({}, ['alice', 'bob']);
    x.chain.giveShares(M1, 'bob', 0, 10n * U);
    await x.svc.syncAccount('bob');
    await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 's', signed: order('bob', M1, 0, 1, 600_000n, 10n) });
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'b',
      signed: order('alice', M1, 0, 0, 600_000n, 4n),
    });
    x.settle.failAll('PriceLimit');
    expect(x.svc.settlementStatus(x.apiKeys['alice']!, (r as { fills: string[] }).fills[0]!)).toMatchObject({
      fill: { state: 'FAILED', reason: 'PriceLimit' },
    });
    expect(x.svc.balances(x.apiKeys['alice']!)).toMatchObject({
      confirmedCash: String(1000n * U),
      pendingCashDelta: '0',
    });
    expect(BOOK(x).asks.length).toBe(0);
    expect(x.svc.checkInvariants()).toEqual([]);
  });
  it('partial fills leave the remainder resting and report PARTIAL', async () => {
    const x = setup({}, ['alice', 'bob']);
    x.chain.giveShares(M1, 'bob', 0, 100n * U);
    await x.svc.syncAccount('bob');
    await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 's', signed: order('bob', M1, 0, 1, 500_000n, 3n) });
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'b',
      signed: order('alice', M1, 0, 0, 500_000n, 10n),
    });
    expect(r).toMatchObject({ ok: true, status: 'PARTIAL', rem: String(7n * U) });
    expect(BOOK(x).bids[0]!.qty).toBe(String(7n * U));
  });
  it('complementary quotes (Buy Yes + Buy No) mint a complete set with cash only', async () => {
    const x = setup({}, ['mm1', 'alice']);
    await x.svc.submit(x.apiKeys['mm1']!, { clientOrderId: 'ask', signed: order('mm1', M1, 1, 0, 450_000n, 10n) }); // buy No @0.45 == ask Yes @0.55
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'buy',
      signed: order('alice', M1, 0, 0, 550_000n, 10n),
    });
    expect(r).toMatchObject({ ok: true, status: 'FILLED' });
    expect(x.svc.fillViews()[0]!.kind).toBe('MINT');
    x.settle.settleAll();
    expect(x.svc.positions(x.apiKeys['mm1']!)).toMatchObject({
      positions: [{ confirmedNo: String(10n * U), confirmedYes: '0' }],
    });
    expect(await x.chain.balance('mm1')).toBe(1000n * U - (45n * U) / 10n);
    expect(await x.chain.balance('alice')).toBe(1000n * U - (55n * U) / 10n);
  });
  it('accounts under common control can never trade with each other (even with different makers)', async () => {
    const x = mkService();
    x.addUser('mm1', 1000n, { group: 'house' });
    x.addUser('mm2', 1000n, { group: 'house' });
    x.addUser('alice', 1000n);
    await x.svc.submit(x.apiKeys['mm1']!, { clientOrderId: 'a', signed: order('mm1', M1, 0, 0, 500_000n, 5n) });
    const r = await x.svc.submit(x.apiKeys['mm2']!, {
      clientOrderId: 'b',
      signed: order('mm2', M1, 1, 0, 500_000n, 5n),
      tif: 'IOC',
    }); // would MINT against mm1's bid
    expect(r).toMatchObject({ ok: true, fills: [] });
    expect(x.svc.fillViews().length).toBe(0);
    const r2 = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'c',
      signed: order('alice', M1, 1, 0, 500_000n, 5n),
      tif: 'IOC',
    });
    expect((r2 as { fills: string[] }).fills.length).toBe(1); // an independent account does trade
  });
  it('signed cancels: only the owner key can cancel; replace is cancel-then-submit and refuses to replace a filled order', async () => {
    const x = setup({}, ['alice', 'bob']);
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'a',
      signed: order('alice', M1, 0, 0, 500_000n, 2n),
    });
    const h = (r as { hash: string }).hash;
    expect(await x.svc.cancel(x.apiKeys['alice']!, { marketId: M1, hash: h, sig: cancelSig('bob', h) })).toMatchObject({
      ok: false,
      code: 'BAD_CANCEL_SIGNATURE',
    });
    expect(await x.svc.cancel(x.apiKeys['bob']!, { marketId: M1, hash: h, sig: cancelSig('bob', h) })).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_MAKER',
    });
    const nx = order('alice', M1, 0, 0, 480_000n, 2n);
    const rp = await x.svc.replace(x.apiKeys['alice']!, {
      marketId: M1,
      cancelHash: h,
      cancelSig: cancelSig('alice', h),
      next: { clientOrderId: 'a2', signed: nx },
    });
    expect(rp.ok).toBe(true);
    expect(BOOK(x).bids.map((b) => b.price)).toEqual(['480000']);
    // replacing an order that already filled fails at the cancel step and never creates a second order
    const f = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'f',
      signed: order('alice', M1, 0, 0, 700_000n, 1n),
    });
    const fh = (f as { hash: string }).hash;
    x.chain.giveShares(M1, 'bob', 0, 5n * U);
    await x.svc.syncAccount('bob');
    await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'bs', signed: order('bob', M1, 0, 1, 700_000n, 1n) });
    const bad = await x.svc.replace(x.apiKeys['alice']!, {
      marketId: M1,
      cancelHash: fh,
      cancelSig: cancelSig('alice', fh),
      next: { clientOrderId: 'f2', signed: order('alice', M1, 0, 0, 710_000n, 1n) },
    });
    expect(bad).toMatchObject({ ok: false, code: 'UNKNOWN_ORDER' });
    expect(BOOK(x).bids.map((b) => b.price)).toEqual(['480000']);
  });
  it('trading fees are charged on the taker only and match the independent chain mirror', async () => {
    const x = mkService({ fees: { taker: 200, maker: 0 } });
    x.addUser('alice', 1000n);
    x.addUser('bob', 1000n);
    x.chain.giveShares(M1, 'bob', 0, 100n * U);
    await x.svc.syncAccount('bob');
    await x.svc.submit(x.apiKeys['bob']!, {
      clientOrderId: 's',
      signed: order('bob', M1, 0, 1, 500_000n, 10n, { maxFee: 5n * U }),
    });
    const r = await x.svc.submit(x.apiKeys['alice']!, {
      clientOrderId: 'b',
      signed: order('alice', M1, 0, 0, 500_000n, 10n, { maxFee: 5n * U }),
    });
    expect(r.ok).toBe(true);
    x.settle.settleAll();
    const fee = (10n * U * 500_000n * 200n + 10n ** 10n - 1n) / 10n ** 10n; // independent mirror of the approved min(p,1-p) curve (D-074)
    expect(await x.chain.balance('alice')).toBe(1000n * U - 5n * U - fee);
    expect(await x.chain.balance('bob')).toBe(1000n * U + 5n * U);
    expect(x.svc.balances(x.apiKeys['alice']!)).toMatchObject({ confirmedCash: String(1000n * U - 5n * U - fee) });
    expect(x.svc.checkInvariants()).toEqual([]);
  });
});
void keys;
