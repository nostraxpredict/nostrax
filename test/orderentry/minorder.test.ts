import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1 } from './helpers.js';

// Phase 4.4.1 (D-074): minimum order value 1 USDC at ORDER ENTRY on fee-charging markets; zero-fee markets have no minimum.
const mk = (fees: { taker: number; maker: number }) => {
  const x = mkService({ fees });
  for (const u of ['alice', 'bob']) x.addUser(u, 1000n);
  x.chain.giveShares(M1, 'bob', 0, 100n * U);
  return x;
};
describe('minimum order value (1 USDC)', () => {
  it('rejects an order worth less than 1 USDC on a fee-charging market and accepts exactly 1 USDC (qty is in whole shares here)', async () => {
    const x = mk({ taker: 200, maker: 0 });
    expect(
      await x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: 'a',
        signed: order('alice', M1, 0, 0, 500_000n, 1n, { maxFee: U }),
      }),
    ).toMatchObject({ ok: false, code: 'BELOW_MIN_ORDER_VALUE' }); // 0.5 USDC
    expect(
      await x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: 'b',
        signed: order('alice', M1, 0, 0, 400_000n, 2n, { maxFee: U }),
      }),
    ).toMatchObject({ ok: false, code: 'BELOW_MIN_ORDER_VALUE' }); // 0.8 USDC
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 'c',
          signed: order('alice', M1, 0, 0, 500_000n, 2n, { maxFee: U }),
        })
      ).ok,
    ).toBe(true); // exactly 1.0 USDC
  });
  it('applies to sell orders by the same value rule', async () => {
    const x = mk({ taker: 200, maker: 0 });
    expect(
      await x.svc.submit(x.apiKeys['bob']!, {
        clientOrderId: 's',
        signed: order('bob', M1, 0, 1, 900_000n, 1n, { maxFee: U }),
      }),
    ).toMatchObject({ ok: false, code: 'BELOW_MIN_ORDER_VALUE' }); // 0.9 USDC
  });
  it('a zero-fee market has no minimum', async () => {
    const x = mk({ taker: 0, maker: 0 });
    expect(
      (await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'z', signed: order('alice', M1, 0, 0, 500_000n, 1n) }))
        .ok,
    ).toBe(true);
  });
  it('a residual below the minimum after a partial fill keeps resting and fills are never rejected for size', async () => {
    const x = mk({ taker: 200, maker: 0 });
    expect(
      (
        await x.svc.submit(x.apiKeys['bob']!, {
          clientOrderId: 'm',
          signed: order('bob', M1, 0, 1, 500_000n, 4n, { maxFee: U }),
        })
      ).ok,
    ).toBe(true); // 2 USDC resting
    expect(
      (
        await x.svc.submit(x.apiKeys['alice']!, {
          clientOrderId: 't',
          signed: order('alice', M1, 0, 0, 500_000n, 3n, { maxFee: U }),
        })
      ).ok,
    ).toBe(true); // 1.5 USDC taker
    const b = x.svc.book(M1);
    if (!b.ok) throw new Error('book');
    expect(JSON.stringify(b)).toContain('1000000'); // residual 1 share (0.5 USDC) is still on the book
    expect(x.svc.checkInvariants()).toEqual([]);
  });
});
