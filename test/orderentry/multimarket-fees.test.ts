import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1, M2 } from './helpers.js';
// Phase 4.4.1: ONE account trading in TWO markets with taker fees and provisional proceeds (the situation the first scalability screening hit: "settled debit exceeds the market allocation").
// Seeded random flow; after every settlement round the service invariants must hold and no provisional anomaly may be counted.
class R {
  constructor(private s: number) {}
  n() {
    this.s = (this.s * 1103515245 + 12345) & 0x7fffffff;
    return this.s / 0x7fffffff;
  }
}
for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
  it(`shared account, two fee-bearing markets, resale + re-buy, seed ${seed}`, async () => {
    const x = mkService({
      markets: [{ id: M1 }, { id: M2 }],
      provisional: true,
      fees: { taker: 200, maker: 0 },
      minOrderValue: 0n,
    });
    for (const u of ['alice', 'bob']) x.addUser(u, 300n);
    x.chain.giveShares(M1, 'bob', 0, 100n * U);
    x.chain.giveShares(M2, 'bob', 0, 100n * U);
    const k = x.apiKeys as Record<string, string>;
    const rng = new R(seed);
    let n = 0;
    const ms = [M1, M2];
    const sub = async (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC') =>
      x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
    for (let i = 0; i < 150; i++) {
      const m = ms[Math.floor(rng.n() * 2)]!,
        q = BigInt(1 + Math.floor(rng.n() * 5));
      const p = BigInt(400_000 + Math.floor(rng.n() * 200) * 1000);
      const op = Math.floor(rng.n() * 4);
      if (op === 0)
        await sub('bob', order('bob', m, 0, 1, p, q, { maxFee: U }), 'GTC'); // seller asks
      else if (op === 1)
        await sub('alice', order('alice', m, 0, 0, p + 20_000n, q, { maxFee: U }), 'IOC'); // buyer takes
      else if (op === 2)
        await sub('alice', order('alice', m, 0, 1, p + 30_000n, q, { maxFee: U }), 'GTC'); // buyer resells provisional shares
      else await sub('bob', order('bob', m, 0, 0, p + 40_000n, q, { maxFee: U }), 'IOC'); // seller buys back (taker sell-side proceeds reuse)
      if (i % 10 === 9) x.settle.settleAll();
      expect(x.svc.checkInvariants()).toEqual([]);
    }
    x.settle.settleAll();
    expect(x.svc.checkInvariants()).toEqual([]);
    expect(x.svc.provStats.anomalies).toBe(0);
  });
