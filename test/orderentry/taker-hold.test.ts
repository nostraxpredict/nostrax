import { describe, it, expect } from 'vitest';
import { mkService, order, cancelSig, U, M1, M2 } from './helpers.js';
// Hold on orders that would trade at once (games being played): the same for everybody; post-only orders and cancels never wait; every check is repeated afterwards.
const world = (hold: (m: string) => number, during: () => Promise<void> | void = () => undefined) => {
  const waits: number[] = [];
  const x = mkService({
    markets: [{ id: M1 }, { id: M2 }],
    minOrderValue: 0n,
    takerHoldMs: hold,
    sleep: async (ms: number) => {
      waits.push(ms);
      await during();
    },
  });
  for (const u of ['alice', 'bob']) x.addUser(u, 1000n);
  for (const m of [M1, M2]) x.chain.giveShares(m, 'bob', 0, 1000n * U);
  const k = x.apiKeys as Record<string, string>;
  let n = 0;
  const sub = (u: string, m: string, side: 0 | 1, price: bigint, tif: 'GTC' | 'IOC', postOnly = false) =>
    x.svc.submit(k[u]!, {
      clientOrderId: `h-${n++}`,
      signed: order(u, m, 0, side, price, 5n, { maxFee: U }),
      tif,
      postOnly,
    });
  return { x, k, waits, sub };
};
describe('hold on orders that trade at once', () => {
  it('only orders that would trade wait, once, and only in the markets concerned', async () => {
    const { waits, sub, x } = world((m) => (m === M1 ? 3000 : 0));
    expect((await sub('bob', M1, 1, 500_000n, 'GTC')).ok).toBe(true);
    expect((await sub('alice', M1, 0, 400_000n, 'GTC')).ok).toBe(true);
    expect((await sub('alice', M1, 0, 450_000n, 'GTC', true)).ok).toBe(true);
    expect(waits).toEqual([]);
    const r = await sub('alice', M1, 0, 500_000n, 'IOC');
    expect(r).toMatchObject({ ok: true, status: 'FILLED' });
    expect(waits).toEqual([3000]);
    await sub('bob', M2, 1, 500_000n, 'GTC');
    expect(await sub('alice', M2, 0, 500_000n, 'IOC')).toMatchObject({ status: 'FILLED' });
    expect(waits).toEqual([3000]);
    expect(x.svc.stats.held).toBe(1);
  });
  it('a post-only order that would trade is refused without a hold', async () => {
    const { waits, sub } = world(() => 3000);
    await sub('bob', M1, 1, 500_000n, 'GTC');
    expect((await sub('alice', M1, 0, 500_000n, 'GTC', true)).ok).toBe(false);
    expect(waits).toEqual([]);
  });
  it('the offer is taken away during the hold: nothing is bought', async () => {
    let go: () => Promise<void> = async () => undefined;
    const { x, k, sub } = world(
      () => 3000,
      () => go(),
    );
    const o = await sub('bob', M1, 1, 500_000n, 'GTC');
    if (!o.ok) throw new Error('x');
    go = async () => {
      expect((await x.svc.cancel(k['bob']!, { marketId: M1, hash: o.hash, sig: cancelSig('bob', o.hash) })).ok).toBe(
        true,
      );
    };
    const r = await sub('alice', M1, 0, 500_000n, 'IOC');
    expect(r.ok && r.fills.length > 0).toBe(false);
    expect(x.settle.queue).toHaveLength(0);
  });
  it('the market closes or trading is halted during the hold: refused', async () => {
    let go: () => void = () => undefined;
    const { x, sub } = world(
      () => 3000,
      () => go(),
    );
    await sub('bob', M1, 1, 500_000n, 'GTC');
    go = () => x.svc.haltAll('test');
    expect(await sub('alice', M1, 0, 500_000n, 'IOC')).toMatchObject({ ok: false, code: 'HALTED' });
    x.svc.resume();
    go = () => x.svc.closeEarly(M1);
    expect((await sub('alice', M1, 0, 500_000n, 'IOC')).ok).toBe(false);
    expect(x.settle.queue).toHaveLength(0);
  });
  it('two held orders cannot spend the same money', async () => {
    const { x, k } = world(
      () => 3000,
      async () => {
        await new Promise((r) => setTimeout(r, 5));
      },
    );
    x.addUser('carol', 4n);
    const big = (u: string, m: string, side: 0 | 1, q: bigint, id: string, tif: 'GTC' | 'IOC') =>
      x.svc.submit(k[u]!, { clientOrderId: id, signed: order(u, m, 0, side, 500_000n, q, { maxFee: U }), tif });
    await big('bob', M1, 1, 6n, 'b1', 'GTC');
    await big('bob', M2, 1, 6n, 'b2', 'GTC');
    const r = await Promise.all([big('carol', M1, 0, 6n, 'c1', 'IOC'), big('carol', M2, 0, 6n, 'c2', 'IOC')]);
    expect(r.filter((z) => z.ok && z.status === 'FILLED')).toHaveLength(1);
    x.settle.settleAll();
    expect(x.svc.checkInvariants()).toEqual([]);
  });
  it('clearing a book takes every waiting order and leaves the market open', async () => {
    const { x, sub } = world(() => 0);
    await sub('bob', M1, 1, 600_000n, 'GTC');
    await sub('alice', M1, 0, 400_000n, 'GTC');
    await sub('alice', M2, 0, 400_000n, 'GTC');
    expect(x.svc.clearBook(M1, 'GAME_STARTED')).toBe(2);
    expect(x.svc.book(M1, 5)).toMatchObject({ bids: [], asks: [] });
    expect((x.svc.book(M2, 5) as { bids: unknown[] }).bids).toHaveLength(1);
    expect((await sub('alice', M1, 0, 400_000n, 'GTC')).ok).toBe(true);
    expect(x.svc.checkInvariants()).toEqual([]);
  });
});
