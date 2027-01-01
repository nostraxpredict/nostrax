import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1 } from './helpers.js';
// F-85: finished orders leave memory; nothing that is still needed does.
describe('retention of finished orders', () => {
  it('drops finished orders and old idempotency answers; keeps open orders and orders of unsettled fills; a replayed signed order never trades again', async () => {
    const x = mkService({ markets: [{ id: M1 }], provisional: true, minOrderValue: 0n });
    (x.svc as unknown as { c: { retainFinishedS: number } }).c.retainFinishedS = -1; // everything finished is old enough
    x.addUser('alice', 1000n);
    x.addUser('bob', 1000n);
    x.chain.giveShares(M1, 'bob', 0, 1000n * U);
    const k = x.apiKeys as Record<string, string>;
    let n = 0;
    const sub = (u: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC', id = `r-${n++}`) =>
      x.svc.submit(k[u]!, { clientOrderId: id, signed: so, tif });
    for (let i = 0; i < 20; i++) {
      await sub('bob', order('bob', M1, 0, 1, 500_000n, 1n, { maxFee: U }), 'GTC');
      await sub('alice', order('alice', M1, 0, 0, 500_000n, 1n, { maxFee: U }), 'IOC');
    }
    const open = order('alice', M1, 0, 0, 100_000n, 1n, { maxFee: U });
    await sub('alice', open, 'GTC');
    expect(x.svc.memoryTables()['orders']).toBe(41);
    x.svc.tick();
    expect(x.svc.memoryTables()['orders']).toBe(41); // every finished order still belongs to an unsettled fill
    x.settle.settleAll();
    (x.svc as unknown as { lastDropS: number }).lastDropS = 0;
    x.svc.tick();
    expect(x.svc.memoryTables()).toMatchObject({ orders: 1, idem: 0, clientIdx: 1, book: 1 });
    expect((x.svc.openOrders(k['alice']!) as { orders: unknown[] }).orders.length).toBe(1);
    expect(x.svc.checkInvariants()).toEqual([]);
    const again = await sub('alice', open, 'GTC', 'another-id');
    expect(again.ok ? 'accepted' : again.code).toBe('DUPLICATE'); // the engine still knows every accepted order hash
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 1n, { maxFee: U }), 'GTC');
    expect((await sub('alice', order('alice', M1, 0, 0, 500_000n, 1n, { maxFee: U }), 'IOC')).ok).toBe(true);
    x.settle.settleAll();
    expect(x.svc.checkInvariants()).toEqual([]);
  });
});
