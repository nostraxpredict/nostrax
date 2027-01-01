import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1, M2 } from './helpers.js';
// Phase 4.4.1 RELEASE-BLOCKER regression (finding F-80): accounts that trade in SEVERAL markets while their fills settle in DIFFERENT orders per market (concurrent submitters).
// Live evidence: evidence/phase441/accounting-finding/ ("settled debit exceeds the market allocation", alloc > confirmed). Exact accounting is required for shared and independent accounts alike.
class R {
  constructor(private s: number) {}
  n() {
    this.s = (this.s * 1103515245 + 12345) & 0x7fffffff;
    return this.s / 0x7fffffff;
  }
}
const run = async (seed: number, shared: boolean, conc = 1) => {
  const x = mkService({
    markets: [{ id: M1 }, { id: M2 }],
    provisional: true,
    fees: { taker: 200, maker: 0 },
    minOrderValue: 0n,
  });
  const names = shared ? ['alice', 'bob'] : ['alice', 'bob', 'carol', 'dave'];
  for (const u of names) x.addUser(u, 40n);
  for (const u of names.filter((n) => ['bob', 'dave'].includes(n))) {
    x.chain.giveShares(M1, u, 0, 100n * U);
    x.chain.giveShares(M2, u, 0, 100n * U);
  }
  const k = x.apiKeys as Record<string, string>;
  const rng = new R(seed);
  let n = 0;
  const ms = [M1, M2];
  const sellers = names.filter((u) => ['bob', 'dave'].includes(u)),
    buyers = names.filter((u) => ['alice', 'carol'].includes(u));
  const sub = (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC') =>
    x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
  let violations = 0;
  const check = () => {
    const inv = x.svc.checkInvariants();
    if (inv.length) violations++;
  };
  for (let i = 0; i < 400; i += conc) {
    const ps: Promise<unknown>[] = [];
    for (let c = 0; c < conc; c++) {
      const m = ms[Math.floor(rng.n() * 2)]!,
        q = BigInt(1 + Math.floor(rng.n() * 6));
      const p = BigInt(400_000 + Math.floor(rng.n() * 200) * 1000);
      const who = (a: string[]) => a[Math.floor(rng.n() * a.length)]!;
      const op = Math.floor(rng.n() * 6);
      if (op === 0) ps.push(sub(who(sellers), order(who(sellers), m, 0, 1, p, q, { maxFee: U }), 'GTC'));
      else if (op === 1) {
        const b = who(buyers);
        ps.push(sub(b, order(b, m, 0, 0, p + 20_000n, q, { maxFee: U }), 'IOC'));
      } else if (op === 2) {
        const b = who(buyers);
        ps.push(sub(b, order(b, m, 0, 1, p + 30_000n, q, { maxFee: U }), 'GTC'));
      } // resale of provisional shares
      else if (op === 3) {
        const s = who(sellers);
        ps.push(sub(s, order(s, m, 0, 0, p + 40_000n, q, { maxFee: U }), 'IOC'));
      } // seller reuses provisional proceeds (cross-market)
      else if (op === 4) {
        const s = who(sellers);
        ps.push(sub(s, order(s, m, 0, 0, p - 100_000n, q, { maxFee: U }), 'GTC'));
      } // seller rests a BUY order (reserves cash in this market)
      else {
        for (let j = 0; j < 3; j++) x.settle.settleNextOfMarket(ms[Math.floor(rng.n() * 2)]!);
      } // concurrent submitters: markets confirm independently
    }
    await Promise.all(ps);
    check();
  }
  for (let g = 0; g < 2000 && x.settle.queue.length; g++) {
    if (!x.settle.settleNextOfMarket(ms[g % 2]!) && !x.settle.settleNext()) break;
    check();
  }
  return {
    violations,
    anomalies: x.svc.provStats.anomalies,
    inv: x.svc.checkInvariants(),
    left: x.settle.queue.length,
  };
};
for (const seed of [21, 22, 23, 24, 25, 26])
  for (const shared of [true, false])
    it(`CONCURRENT submits (4 in flight), ${shared ? 'shared' : 'independent'} accounts, seed ${seed}`, async () => {
      const r = await run(seed, shared, 4);
      expect({ v: r.violations, a: r.anomalies, inv: r.inv }).toEqual({ v: 0, a: 0, inv: [] });
    });
describe('F-80: exact accounting with shared accounts across markets and independently confirming markets', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    for (const shared of [true, false])
      it(`${shared ? 'shared' : 'independent'} accounts, seed ${seed}`, async () => {
        const r = await run(seed, shared, 1);
        expect({ v: r.violations, a: r.anomalies, inv: r.inv }).toEqual({ v: 0, a: 0, inv: [] });
      });
});

// Same flow, but submissions and confirmations genuinely INTERLEAVE across the awaits of the service (slow durable inserts, confirmations arriving while orders are being admitted).
const runRace = async (seed: number, shared: boolean) => {
  const x = mkService({
    markets: [{ id: M1 }, { id: M2 }],
    provisional: true,
    fees: { taker: 200, maker: 0 },
    minOrderValue: 0n,
  });
  const names = shared ? ['alice', 'bob'] : ['alice', 'bob', 'carol', 'dave'];
  for (const u of names) x.addUser(u, 40n);
  for (const u of names.filter((n) => ['bob', 'dave'].includes(n))) {
    x.chain.giveShares(M1, u, 0, 100n * U);
    x.chain.giveShares(M2, u, 0, 100n * U);
  }
  const k = x.apiKeys as Record<string, string>;
  const rng = new R(seed);
  let n = 0;
  const ms = [M1, M2];
  const sellers = names.filter((u) => ['bob', 'dave'].includes(u)),
    buyers = names.filter((u) => ['alice', 'carol'].includes(u));
  const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
  let violations = 0;
  const sub = async (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC') => {
    await sleep(Math.floor(rng.n() * 3));
    return x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
  };
  x.settle.delays = Array.from({ length: 400 }, () => Math.floor(rng.n() * 4));
  const worker = async (steps: number) => {
    for (let i = 0; i < steps; i++) {
      const m = ms[Math.floor(rng.n() * 2)]!,
        q = BigInt(1 + Math.floor(rng.n() * 6));
      const p = BigInt(400_000 + Math.floor(rng.n() * 200) * 1000);
      const pick = (a: string[]) => a[Math.floor(rng.n() * a.length)]!;
      const op = Math.floor(rng.n() * 6);
      if (op === 0) {
        const s = pick(sellers);
        await sub(s, order(s, m, 0, 1, p, q, { maxFee: U }), 'GTC');
      } else if (op === 1) {
        const b = pick(buyers);
        await sub(b, order(b, m, 0, 0, p + 20_000n, q, { maxFee: U }), 'IOC');
      } else if (op === 2) {
        const b = pick(buyers);
        await sub(b, order(b, m, 0, 1, p + 30_000n, q, { maxFee: U }), 'GTC');
      } else if (op === 3) {
        const s = pick(sellers);
        await sub(s, order(s, m, 0, 0, p + 40_000n, q, { maxFee: U }), 'IOC');
      } else if (op === 4) {
        const s = pick(sellers);
        await sub(s, order(s, m, 0, 0, p - 100_000n, q, { maxFee: U }), 'GTC');
      } else {
        await sleep(Math.floor(rng.n() * 3));
        x.settle.settleNextOfMarket(m);
      }
      if (x.svc.checkInvariants().length) violations++;
    }
  };
  await Promise.all([worker(100), worker(100), worker(100), worker(100)]);
  for (let g = 0; g < 4000 && x.settle.queue.length; g++) {
    const before = x.svc.provStats.anomalies;
    const nxt = x.settle.queue.find((q) => q.m === ms[g % 2]!) ?? x.settle.queue[0];
    if (!x.settle.settleNextOfMarket(ms[g % 2]!) && !x.settle.settleNext()) break;
    if (process.env['F80_TRACE'] && x.svc.checkInvariants().length && !violations++) {
      const L = (x.svc as any).ledgers.get(nxt!.f.a.order.maker);
      console.log(
        'FIRST VIOLATION after settling',
        nxt!.f.fillId.slice(0, 12),
        nxt!.m.slice(0, 8),
        nxt!.f.kind,
        'anomaliesBefore',
        before,
        'confirmed',
        L?.confirmedCash,
        'alloc',
        JSON.stringify([...(L?.alloc ?? [])].map(([k, v]: any) => [k.slice(0, 6), String(v)])),
        x.svc.checkInvariants(),
      );
    }
  }
  return { violations, anomalies: x.svc.provStats.anomalies, inv: x.svc.checkInvariants() };
};
describe('F-80 (race): interleaved submits and confirmations', () => {
  for (const seed of Array.from({ length: Number(process.env['F80_SEEDS'] ?? 40) }, (_, i) => 31 + i))
    for (const shared of [true, false])
      it(`${shared ? 'shared' : 'independent'} accounts, interleaved, seed ${seed}`, async () => {
        const r = await runRace(seed, shared);
        expect({ v: r.violations, a: r.anomalies, inv: r.inv }).toEqual({ v: 0, a: 0, inv: [] });
      });
});

describe('F-80 (directed): a parentless debit settles in market 2 while all confirmed cash is committed to matched fills of market 1', () => {
  it('borrows the shortfall, never over-allocates, and both markets settle exactly', async () => {
    const x = mkService({
      markets: [{ id: M1 }, { id: M2 }],
      provisional: true,
      fees: { taker: 0, maker: 0 },
      minOrderValue: 0n,
    });
    x.addUser('alice', 10n);
    x.addUser('bob', 100n);
    x.addUser('carol', 100n);
    x.chain.giveShares(M1, 'alice', 0, 20n * U);
    x.chain.giveShares(M1, 'bob', 0, 100n * U);
    x.chain.giveShares(M2, 'bob', 0, 100n * U);
    const k = x.apiKeys as Record<string, string>;
    let n = 0;
    const P = 500_000n;
    const go = async (w: string, m: string, side: 0 | 1, qty: bigint, tif: 'GTC' | 'IOC') => {
      const r = await x.svc.submit(k[w]!, {
        clientOrderId: `d-${n++}`,
        signed: order(w, m, 0, side, P, qty, { maxFee: U }),
        tif,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    };
    // 1. alice's 10 of confirmed cash is reserved by a RESTING buy in M1   2. she sells 20 shares in M1 -> +10 provisional   3. that provisional 10 funds a buy of 8 in M2 (the dependency ledger sees 10 confirmed: no parent)
    await go('alice', M1, 0, 20n, 'GTC');
    const p2 = 510_000n;
    {
      const b = await x.svc.submit(k['carol']!, {
        clientOrderId: 'c-bid',
        signed: order('carol', M1, 0, 0, p2, 20n, { maxFee: U }),
        tif: 'GTC',
      });
      expect(b.ok).toBe(true);
      const s = await x.svc.submit(k['alice']!, {
        clientOrderId: 'a-sell',
        signed: order('alice', M1, 0, 1, p2, 20n, { maxFee: U }),
        tif: 'IOC',
      });
      expect(s.ok && s.fills.length).toBe(1);
    }
    await go('bob', M2, 1, 16n, 'GTC');
    await go('alice', M2, 0, 16n, 'IOC');
    // 4. only now the resting M1 buy is matched: all confirmed cash is committed there   5. M2 confirms first
    await go('bob', M1, 1, 20n, 'IOC');
    expect(x.settle.queue.length).toBe(3);
    expect(x.svc.checkInvariants()).toEqual([]);
    expect(x.settle.settleNextOfMarket(M2)).toBe(true);
    expect(x.svc.provStats.borrowed).toBe(1);
    expect(x.svc.provStats.anomalies).toBe(0);
    expect(x.svc.checkInvariants()).toEqual([]);
    while (x.settle.queue.length) {
      expect(x.settle.settleNextOfMarket(M1)).toBe(true);
      expect(x.svc.checkInvariants()).toEqual([]);
    }
    expect(x.svc.provStats.anomalies).toBe(0);
    const b = x.svc.balances(k['alice']!) as { confirmedCash: string };
    expect(BigInt(b.confirmedCash)).toBe(x.chain.bal.get(x.svc['accts'].get('alice')!.maker)!);
  });
});
