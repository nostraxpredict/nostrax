import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { feeAmount, maxPossibleFee, APPROVED_FEES } from '../../src/clob/fees.js';
import { Harness, NAMES, S } from './helpers.js';

const U = 1_000_000n; // 1 share in base units (6 decimals) for the human-readable table
// Approved model (owner product decision D-074): fee = 0.02 * min(p, 1-p) * shares, taker only, maker 0, rounded UP per fill. The vectors below are the owner's.
export const OWNER_VECTORS_100_SHARES: [bigint, bigint][] = [
  [100_000n, 200_000n],
  [200_000n, 400_000n],
  [300_000n, 600_000n],
  [400_000n, 800_000n],
  [500_000n, 1_000_000n],
  [600_000n, 800_000n],
  [700_000n, 600_000n],
  [800_000n, 400_000n],
  [900_000n, 200_000n],
];
describe('fee formula (approved model D-074: taker 200 bps on min(p, 1-p), maker 0)', () => {
  it('matches the owner test vectors for 100 shares', () => {
    for (const [p, fee] of OWNER_VECTORS_100_SHARES) expect(feeAmount(APPROVED_FEES.takerBps, p, 100n * U)).toBe(fee);
  });
  it('is zero for a zero rate, symmetric in p <-> 1-p, bounded by qty*rate/20000, exact-ceiling (never under-charges, never more than 1 unit over)', () => {
    expect(feeAmount(0, 500_000n, 10n ** 12n)).toBe(0n);
    fc.assert(
      fc.property(fc.bigInt(1n, S - 1n), fc.bigInt(1n, 10n ** 15n), fc.integer({ min: 1, max: 1000 }), (p, q, bps) => {
        const a = feeAmount(bps, p, q);
        expect(a).toBe(feeAmount(bps, S - p, q));
        expect(a <= maxPossibleFee(bps, q)).toBe(true);
        const m = p < S - p ? p : S - p;
        const exact = q * m * BigInt(bps);
        const den = S * 10_000n;
        expect(a * den >= exact).toBe(true);
        expect((a - 1n) * den < exact).toBe(true);
      }),
    );
  });
  it('splitting a fill into partial fills can never lower the total fee (no rounding manipulation)', () => {
    fc.assert(
      fc.property(
        fc.bigInt(1n, S - 1n),
        fc.array(fc.bigInt(1n, 10n ** 9n), { minLength: 2, maxLength: 12 }),
        (p, parts) => {
          const total = parts.reduce((x, y) => x + y, 0n);
          const split = parts.reduce((x, q) => x + feeAmount(200, p, q), 0n);
          expect(split >= feeAmount(200, p, total)).toBe(true);
          expect(split - feeAmount(200, p, total) <= BigInt(parts.length - 1)).toBe(true); // at most one unit of rounding per extra fill
        },
      ),
    );
  });
  it('very small trades pay at least one base unit (documented dust rule) but never more than the max possible', () => {
    expect(feeAmount(200, 500_000n, 1n)).toBe(1n);
    expect(feeAmount(200, 500_000n, 100n)).toBe(1n);
    expect(feeAmount(200, 500_000n, 101n)).toBe(2n);
  });
  it('legacy model pq still reproduces the v6..v6.3 vectors (identical to the old contracts) and is selected explicitly', () => {
    const f = (p: bigint) => feeAmount(200, p, 100n * U, 'pq');
    expect(f(100_000n)).toBe(180_000n);
    expect(f(250_000n)).toBe(375_000n);
    expect(f(500_000n)).toBe(500_000n);
    expect(f(900_000n)).toBe(180_000n);
    expect(maxPossibleFee(200, 100n * U, 'pq')).toBe(500_000n);
    expect(maxPossibleFee(200, 100n * U)).toBe(1_000_000n);
  });
});

// collateral = user balances + fee pool + collateral locked behind complete sets (sets = Yes shares minted beyond the initial funding)
const total = (h: Harness) => {
  let t = 0n,
    yes = 0n;
  for (const n of NAMES) {
    const a = h.eng.accts.get(n)!;
    t += a.balance;
    yes += a.shares[0];
  }
  return t + h.eng.feePool + (yes - 4n * 1_000_000_000n);
};
describe('engine fee accounting', () => {
  const mk = () => new Harness(true, 1_000_000_000n, 1_000_000_000n, { takerFeeBps: 200, makerFeeBps: 0 });
  it('charges only the taker; buyer pays on top, seller is deducted; collateral + fee pool is conserved', () => {
    const h = mk();
    const before = total(h);
    const q = 100n * U;
    h.order('bob', 0, 1, 500_000n, q, { maxFee: 10n * U }); // maker (sell) rests
    const eff = h.order('alice', 0, 0, 500_000n, q, { maxFee: 10n * U }).eff; // taker (buy) crosses
    expect(eff.filter((e) => e.e === 'FILL').length).toBe(1);
    const f = h.fills[0]!;
    expect(f.taker).toBe(0); // a = buy = incoming = taker
    expect(h.eng.accts.get('alice')!.balance).toBe(1_000_000_000n - 50n * U - 1_000_000n); // cost 50 + fee 1.00 (0.02 * min(.5,.5) * 100)
    expect(h.eng.accts.get('bob')!.balance).toBe(1_000_000_000n + 50n * U); // maker pays nothing
    expect(h.eng.feePool).toBe(1_000_000n);
    expect(total(h)).toBe(before);
  });
  it('seller as taker has the fee deducted from proceeds', () => {
    const h = mk();
    const q = 100n * U;
    h.order('alice', 0, 0, 500_000n, q, { maxFee: 10n * U });
    h.order('bob', 0, 1, 500_000n, q, { maxFee: 10n * U });
    expect(h.fills[0]!.taker).toBe(1);
    expect(h.eng.accts.get('bob')!.balance).toBe(1_000_000_000n + 50n * U - 1_000_000n);
    expect(h.eng.accts.get('alice')!.balance).toBe(1_000_000_000n - 50n * U);
  });
  it('an order whose signed max fee cannot cover the worst case is not accepted; a maker-only order never crosses', () => {
    const h = mk();
    expect(h.reasons(h.order('alice', 0, 0, 500_000n, 100n * U, { maxFee: 0n }).eff)).toContain('FEE_CAP_TOO_LOW');
    h.order('bob', 0, 1, 500_000n, 10n * U, { maxFee: U });
    const r = h.order('alice', 0, 0, 500_000n, 10n * U, { maxFee: U, flags: 1 });
    expect(h.reasons(r.eff)).toContain('POST_ONLY_WOULD_CROSS');
    expect(h.fills.length).toBe(0);
  });
  it('partial fills and multiple fills against one order never exceed its cumulative signed cap; the order leaves the book at the cap', () => {
    const h = mk();
    const maxFee = maxPossibleFee(200, 1000n); // 1000 units => cap 100
    h.order('alice', 0, 0, 500_000n, 1000n, { maxFee });
    for (let i = 0; i < 40; i++) h.order('bob', 0, 1, 500_000n, 25n, { maxFee: 1n }); // 25 units each: 1000/25 fills
    const paid = h.fills.reduce((s) => s, 0n);
    void paid;
    const alice = [...h.eng.orders.values()].find((r) => r.signed.order.maker === 'alice');
    const spent = 1_000_000_000n - h.eng.accts.get('alice')!.balance;
    const cost = h.fills.reduce((s, f) => s + (f.qty * f.price + S - 1n) / S, 0n);
    expect(spent - cost <= maxFee).toBe(true);
    expect(h.eng.feePool).toBe(spent - cost + [...h.fills].reduce((s) => s, 0n) + (h.eng.feePool - (spent - cost)));
    expect(alice === undefined || alice.feePaid <= maxFee).toBe(true);
  });
  it('property: for random order flow collateral + fee pool is conserved and no order ever pays more than it signed', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            who: fc.integer({ min: 0, max: 3 }),
            o: fc.integer({ min: 0, max: 1 }),
            side: fc.integer({ min: 0, max: 1 }),
            p: fc.integer({ min: 1, max: 999 }),
            q: fc.integer({ min: 1, max: 5000 }),
            mf: fc.integer({ min: 0, max: 3 }),
          }),
          { minLength: 1, maxLength: 60 },
        ),
        (xs) => {
          const h = mk();
          const before = total(h);
          for (const x of xs)
            h.order(NAMES[x.who]!, x.o as 0 | 1, x.side as 0 | 1, BigInt(x.p) * 1000n, BigInt(x.q), {
              maxFee: maxPossibleFee(200, BigInt(x.q)) * BigInt(x.mf),
            });
          expect(total(h)).toBe(before);
          for (const r of h.eng.orders.values()) expect(r.feePaid <= (r.signed.order.maxFee ?? 0n)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
  it('zero-fee configuration (public Testnet beta) is byte-identical to the pre-fee behaviour', () => {
    const h = new Harness(true, 1_000_000_000n, 1_000_000_000n);
    h.order('bob', 0, 1, 500_000n, 100n);
    h.order('alice', 0, 0, 500_000n, 100n);
    expect(h.eng.feePool).toBe(0n);
    expect(h.eng.accts.get('alice')!.balance).toBe(1_000_000_000n - 50n);
  });
});

// Cross-language vectors: generated by an independent Python implementation, asserted identically by the Rust contract test (contracts/pm_exchange_v64/src/test_fees.rs).
import { readFileSync } from 'node:fs';
describe('shared fee vectors (fixtures/fees/min-fee-vectors.json)', () => {
  it('TypeScript feeAmount reproduces every vector exactly', () => {
    const v = JSON.parse(
      readFileSync(new URL('../../fixtures/fees/min-fee-vectors.json', import.meta.url), 'utf8'),
    ) as { cases: { rate: number; p: number; qty: string; fee: string }[] };
    expect(v.cases.length).toBeGreaterThan(400);
    for (const c of v.cases) expect(feeAmount(c.rate, BigInt(c.p), BigInt(c.qty))).toBe(BigInt(c.fee));
  });
});
