import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1, M2 } from './helpers.js';
// F-84 (realistic-traffic run REAL1-mix: 704 of 3,933 matches were voided with PROV_PENDING_CAP): an account that nears its unsettled-trade cap is taken off the books before a match has to be voided.
const world = () => {
  const x = mkService({
    markets: [{ id: M1 }, { id: M2 }],
    provisional: { maxDepth: 4, maxExposure: 5_000_000_000n, maxPendingPerUser: 40, maxChildren: 1000 } as never,
    minOrderValue: 0n,
  });
  for (const u of ['alice', 'bob', 'carol']) x.addUser(u, 1000n);
  for (const m of [M1, M2]) x.chain.giveShares(m, 'bob', 0, 1000n * U);
  return x;
};
describe('unsettled-trade cap', () => {
  it('a busy market maker is paused, never over-matched: no fill is voided, and it can quote again after settlement', async () => {
    const x = world();
    const k = x.apiKeys as Record<string, string>;
    let n = 0,
      refused = 0;
    const sub = async (u: string, m: string, side: 0 | 1, qty: bigint, tif: 'GTC' | 'IOC') =>
      x.svc.submit(k[u]!, {
        clientOrderId: `p-${n++}`,
        signed: order(u, m, 0, side, 500_000n, qty, { maxFee: U }),
        tif,
      });
    for (let i = 0; i < 80; i++) {
      const m = i % 2 ? M1 : M2;
      const q = await sub('bob', m, 1, 1n, 'GTC');
      if (!q.ok) {
        expect(q.code).toBe('QUEUE_LIMIT');
        refused++;
      }
      await sub(i % 4 < 2 ? 'alice' : 'carol', m, 0, 1n, 'IOC');
    }
    expect(refused).toBeGreaterThan(0);
    expect(x.svc.provStats.capRejected).toBe(0);
    expect(x.svc.fillViews().filter((f) => f.state === 'REVERTED')).toEqual([]);
    expect(x.svc.checkInvariants()).toEqual([]);
    x.settle.settleAll();
    expect(x.svc.checkInvariants()).toEqual([]);
    expect((await sub('bob', M1, 1, 1n, 'GTC')).ok).toBe(true);
  });
  it('one order sweeping many quotes of the same maker stays inside the reserve; the quotes left are withdrawn from EVERY market', async () => {
    const x = world();
    const k = x.apiKeys as Record<string, string>;
    let n = 0;
    const sub = async (u: string, m: string, side: 0 | 1, qty: bigint, tif: 'GTC' | 'IOC') => {
      const r = await x.svc.submit(k[u]!, {
        clientOrderId: `s-${n++}`,
        signed: order(u, m, 0, side, 500_000n, qty, { maxFee: U }),
        tif,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    };
    for (let i = 0; i < 60; i++) await sub('bob', M1, 1, 1n, 'GTC');
    for (let i = 0; i < 5; i++) await sub('bob', M2, 1, 1n, 'GTC');
    await sub('alice', M1, 0, 29n, 'IOC');
    expect((x.svc.openOrders(k['bob']!) as { orders: unknown[] }).orders.length).toBe(36); // 29 pending: below 40 - 10
    await sub('alice', M1, 0, 8n, 'IOC');
    expect(x.svc.provStats.capRejected).toBe(0);
    expect((x.svc.openOrders(k['bob']!) as { orders: unknown[] }).orders).toEqual([]);
    expect(x.svc.provStats.quotesWithdrawn).toBe(28);
    expect(x.svc.checkInvariants()).toEqual([]);
  });
  it('F-87: spending ONE unfinished sale in many small trades is paused before the fan-out cap; nothing matched is voided, confirmed money is never blocked', async () => {
    const x = mkService({ markets: [{ id: M1 }, { id: M2 }], provisional: true, minOrderValue: 0n });
    x.addUser('alice', 0n);
    x.addUser('bob', 1000n);
    x.addUser('carol', 1000n);
    x.chain.giveShares(M1, 'alice', 0, 100n * U);
    x.chain.giveShares(M2, 'bob', 0, 1000n * U);
    const k = x.apiKeys as Record<string, string>;
    let n = 0;
    const sub = async (u: string, m: string, side: 0 | 1, qty: bigint, tif: 'GTC' | 'IOC') =>
      x.svc.submit(k[u]!, {
        clientOrderId: `f-${n++}`,
        signed: order(u, m, 0, side, 500_000n, qty, { maxFee: U }),
        tif,
      });
    await sub('bob', M1, 0, 40n, 'GTC');
    expect((await sub('alice', M1, 1, 40n, 'IOC')).ok).toBe(true); // 20 of provisional cash, nothing confirmed
    const code: string[] = [];
    for (let i = 0; i < 12; i++) {
      await sub('bob', M2, 1, 1n, 'GTC');
      const r = await sub('alice', M2, 0, 1n, 'IOC');
      code.push(r.ok ? 'ok' : r.code);
    }
    expect(code.filter((z) => z === 'ok').length).toBe(4);
    expect(new Set(code.slice(4))).toEqual(new Set(['QUEUE_LIMIT']));
    expect(x.svc.provStats.capRejected).toBe(0);
    expect(x.svc.fillViews().filter((f) => f.state === 'REVERTED')).toEqual([]);
    for (let i = 0; i < 12; i++) {
      await sub('bob', M2, 1, 1n, 'GTC');
      expect((await sub('carol', M2, 0, 1n, 'IOC')).ok).toBe(true);
    } // carol has confirmed cash
    x.settle.settleAll();
    expect(x.svc.checkInvariants()).toEqual([]);
    expect((await sub('alice', M2, 0, 1n, 'IOC')).ok).toBe(true); // confirmed now
  });
  it('F-87: a chain of trades on unfinished money is paused at the depth cap instead of voiding the next match', async () => {
    const x = mkService({
      markets: [{ id: M1 }],
      provisional: { maxDepth: 2, maxExposure: 5_000_000_000n, maxPendingPerUser: 200, maxChildren: 6 } as never,
      minOrderValue: 0n,
    });
    x.addUser('alice', 10n);
    x.addUser('bob', 1000n);
    x.chain.giveShares(M1, 'bob', 0, 1000n * U);
    const k = x.apiKeys as Record<string, string>;
    let n = 0;
    const sub = async (u: string, side: 0 | 1, qty: bigint, tif: 'GTC' | 'IOC') =>
      x.svc.submit(k[u]!, {
        clientOrderId: `c-${n++}`,
        signed: order(u, M1, 0, side, 500_000n, qty, { maxFee: U }),
        tif,
      });
    const out: string[] = [];
    for (let i = 0; i < 6; i++) {
      const side = (i % 2) as 0 | 1;
      await sub('bob', (1 - side) as 0 | 1, 20n, 'GTC');
      const r = await sub('alice', side, 20n, 'IOC');
      out.push(r.ok ? 'ok' : r.code);
      if (!r.ok) break;
    }
    expect(out.at(-1)).toBe('QUEUE_LIMIT');
    expect(out.filter((z) => z === 'ok').length).toBe(3);
    expect(x.svc.provStats.capRejected).toBe(0);
    expect(x.svc.fillViews().filter((f) => f.state === 'REVERTED')).toEqual([]);
    x.settle.settleAll();
    expect(x.svc.checkInvariants()).toEqual([]);
  });
});
