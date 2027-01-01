import { describe, it, expect } from 'vitest';
import { mkService, order, keys, hashOf, cancelSig, U, M1, M2 } from './helpers.js';
import { signOrder } from '../../src/clob/message.js';
import { DOMAIN } from '../clob/helpers.js';

/** Phase 4.3.3 objective 4: provisional balances cannot cause double spending, unbacked withdrawals, unauthorized transfers, unbounded cascades, insolvency or settlement after cutoff. */
function world(over: Parameters<typeof mkService>[0] = {}) {
  const x = mkService({ markets: [{ id: M1 }, { id: M2 }], provisional: true, ...over });
  x.addUser('alice', 5n);
  x.addUser('bob', 0n);
  x.addUser('carol', 100n);
  x.addUser('dave', 100n);
  x.addUser('eve', 100n);
  x.chain.giveShares(M1, 'bob', 0, 20n * U);
  x.chain.giveShares(M2, 'bob', 0, 20n * U);
  const k = x.apiKeys as Record<string, string>;
  let n = 0;
  const sub = (who: string, so: ReturnType<typeof order>, extra: object = {}) =>
    x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, ...extra });
  return { x, k, sub };
}
describe('provisional safety (real service)', () => {
  it("a forged signature (order signed with another user's key) is refused and changes nothing", async () => {
    const { x, sub } = world();
    const forged = signOrder(DOMAIN, keys['eve']!, {
      marketId: M1,
      maker: 'alice',
      outcome: 0,
      side: 0,
      price: 500_000n,
      qty: 5n * U,
      expiry: 2_000_000_000n,
      nonce: 9_000n,
    });
    const r = await sub('alice', forged);
    expect(r).toMatchObject({ ok: false, code: 'BAD_SIGNATURE' });
    expect(x.svc.checkInvariants()).toEqual([]);
    expect(x.svc.pendingFillCount()).toBe(0);
  });
  it('an account cannot trade as another maker even with a valid signature of its own key (unauthorized transfer)', async () => {
    const { sub } = world();
    const o = signOrder(DOMAIN, keys['eve']!, {
      marketId: M1,
      maker: 'bob',
      outcome: 0,
      side: 1,
      price: 400_000n,
      qty: 5n * U,
      expiry: 2_000_000_000n,
      nonce: 9_001n,
    });
    const r = await sub('eve', o);
    expect(r.ok).toBe(false);
  });
  it("cancelling another user's order is refused", async () => {
    const { x, k, sub } = world();
    const ask = order('bob', M1, 0, 1, 500_000n, 10n);
    const r1 = await sub('bob', ask);
    expect(r1.ok).toBe(true);
    const h = hashOf('bob', ask);
    const c = await x.svc.cancel(k['eve']!, { marketId: M1, hash: h, sig: cancelSig('eve', h) });
    expect(c.ok).toBe(false);
  });
  it('replaying an already-accepted signed order is refused (no double fill)', async () => {
    const { sub } = world();
    const o = order('alice', M1, 0, 0, 500_000n, 5n);
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n));
    const a = await sub('alice', o, { tif: 'IOC' });
    expect(a.ok).toBe(true);
    const b = await sub('alice', o, { tif: 'IOC' });
    expect(b.ok && b.fills.length > 0).toBe(false);
  });
  it('concurrent double spend of the same provisional proceeds: only one of two simultaneous buys is admitted', async () => {
    const { x, sub } = world();
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n));
    await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n), { tif: 'IOC' }); // alice spends all 5 USDC -> 10 provisional YES
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n));
    await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n), { tif: 'IOC' }); // resale -> 6 USDC provisional proceeds
    const ask2 = await sub('bob', order('bob', M2, 0, 1, 500_000n, 20n));
    expect(ask2.ok).toBe(true);
    const mk = (nonceTag: bigint) => order('alice', M2, 0, 0, 500_000n, 12n, { nonce: nonceTag }); // each needs the full 6 USDC
    const [a, b] = await Promise.all([
      sub('alice', mk(70_001n), { tif: 'IOC' }),
      sub('alice', mk(70_002n), { tif: 'IOC' }),
    ]);
    const filled = [a, b].filter((r) => r.ok && r.fills.length > 0).length;
    expect(filled).toBe(1);
    expect(x.svc.checkInvariants()).toEqual([]);
  });
  it('provisional proceeds are never withdrawable; withdrawable equals settled idle cash only', async () => {
    const { x, k, sub } = world();
    await x.svc.syncAccount('alice');
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n));
    await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n), { tif: 'IOC' });
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n));
    await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n), { tif: 'IOC' });
    const w = x.svc.withdrawableCash(k['alice']!);
    expect(w.ok && BigInt(w.amount)).toBe(0n);
    const pb = x.svc.provisionalBalances(k['alice']!);
    expect(pb.ok && BigInt(pb.cash.provisionalProceeds)).toBeGreaterThan(0n);
  });
  it('a failed ROOT fill reverts only its bounded dependency subtree and conserves cash and shares', async () => {
    const { x, sub } = world();
    const before = await Promise.all(['alice', 'bob', 'carol', 'dave', 'eve'].map((n) => x.chain.balance(n)));
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n));
    await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n), { tif: 'IOC' });
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n));
    await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n), { tif: 'IOC' });
    expect(x.svc.pendingFillCount()).toBe(2);
    x.settle.failNext('SimulatedRevert'); // fail the root
    expect(x.svc.pendingFillCount()).toBe(0);
    const after = await Promise.all(['alice', 'bob', 'carol', 'dave', 'eve'].map((n) => x.chain.balance(n)));
    expect(after).toEqual(before);
    expect(x.svc.checkInvariants()).toEqual([]);
  });
  it('an order for a market whose cutoff has passed is refused (no settlement can be queued after cutoff)', async () => {
    const { x, sub } = world({ markets: [{ id: M1, cutoffS: Math.floor(1_800_000_000_000 / 1000) + 5 }] });
    x.clock.adv(10_000);
    x.svc.tick();
    const r = await sub('bob', order('bob', M1, 0, 1, 500_000n, 5n));
    expect(r.ok).toBe(false);
  });
});
