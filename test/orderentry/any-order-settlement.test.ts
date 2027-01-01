import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1, M2 } from './helpers.js';
import type { Fill } from '../../src/clob/engine.js';
// Safety property behind `orderIndependent` settlement: ANY fill the provisional ledger calls ready may settle at ANY time, in any order, across and WITHIN markets, and nobody is ever overdrawn.
// The chain model is strict: every balance and share position is checked after every single settlement (the real contract refuses instead). Accounts are deliberately short of cash and shared between markets.
class R {
  constructor(private s: number) {}
  n() {
    this.s = (this.s * 1103515245 + 12345) & 0x7fffffff;
    return this.s / 0x7fffffff;
  }
}
const SEEDS = Number(process.env['ANY_SEEDS'] ?? 60);
async function run(seed: number, failures: boolean, ignoreReadiness = false) {
  const x = mkService({
    markets: [{ id: M1 }, { id: M2 }],
    provisional: { maxDepth: 4, maxExposure: 5_000_000_000n, maxPendingPerUser: 200, maxChildren: 6 } as never,
    fees: { taker: 200, maker: 0 },
    minOrderValue: 0n,
  });
  const names = ['alice', 'bob', 'carol', 'dave'];
  for (const u of names) x.addUser(u, 12n);
  for (const m of [M1, M2])
    for (const u of ['bob', 'dave']) for (const o of [0, 1] as const) x.chain.giveShares(m, u, o, 15n * U);
  const k = x.apiKeys as Record<string, string>,
    rng = new R(seed),
    ms = [M1, M2];
  let pruned = 0,
    n = 0,
    reordered = 0,
    settled = 0,
    parented = 0;
  const bad: string[] = [];
  const strict = () => {
    for (const [a, v] of x.chain.bal) if (v < 0n) bad.push(`cash ${a.slice(0, 6)} ${v}`);
    for (const [a, v] of x.chain.sh) if (v < 0n) bad.push(`shares ${a.slice(0, 20)} ${v}`);
  };
  const one = () => {
    // settle a RANDOM ready fill (never FIFO), or a random atomic batch in queue order with parents inside
    const q = x.settle.queue,
      ready = q.map((e, i) => ({ e, i })).filter(({ e }) => ignoreReadiness || x.svc.provReady(e.f.fillId, new Set()));
    if (!ready.length) return false;
    const pick = ready[Math.floor(rng.n() * ready.length)]!;
    if (pick.i > 0) reordered++;
    const batch: { f: Fill; m: string }[] = [],
      inB = new Set<string>();
    if (rng.n() < 0.4) {
      for (const e of q)
        if (e.m === pick.e.m && rng.n() < 0.7 && x.svc.provReady(e.f.fillId, inB)) {
          if (!x.svc.provReady(e.f.fillId, new Set())) parented++;
          batch.push(e);
          inB.add(e.f.fillId);
        }
    }
    if (!batch.length) batch.push(pick.e);
    for (const e of batch) q.splice(q.indexOf(e), 1);
    x.svc.onSubmitted(batch.map((e) => e.f.fillId));
    if (failures && rng.n() < 0.06) {
      for (const e of batch) {
        x.settle.mark(e.f.fillId, 'FAILED', 'test');
        x.svc.onFailed(e.f, 'GaveUp');
      }
      return true;
    }
    for (const e of batch) {
      x.chain.apply(e.f);
      strict();
      settled++;
    }
    for (const e of batch) x.svc.onSettled(e.f, 'tx');
    if (rng.n() < 0.3) pruned += x.svc.prov!.prune();
    return true;
  };
  for (let i = 0; i < 500; i++) {
    const m = ms[Math.floor(rng.n() * 2)]!,
      o = (rng.n() < 0.5 ? 0 : 1) as 0 | 1,
      u = names[Math.floor(rng.n() * 4)]!,
      qty = BigInt(1 + Math.floor(rng.n() * 6)),
      base = o === 0 ? 500_000 : 500_000,
      d = Math.floor(rng.n() * 8) * 10_000,
      side = (rng.n() < 0.5 ? 0 : 1) as 0 | 1,
      tif = rng.n() < 0.5 ? ('IOC' as const) : ('GTC' as const);
    const price = BigInt(base + (tif === 'IOC' ? (side === 0 ? d : -d) : side === 0 ? -d + 30_000 : d - 30_000));
    await x.svc.submit(k[u]!, {
      clientOrderId: `z${n++}`,
      signed: order(u, m, o, side, price, qty, { maxFee: U }),
      tif,
    });
    if (rng.n() < 0.35) for (let j = 0; j < 1 + Math.floor(rng.n() * 4); j++) one();
    const inv = x.svc.checkInvariants();
    if (inv.length) bad.push(...inv);
  }
  for (let g = 0; g < 5000 && x.settle.queue.length; g++) if (!one()) break;
  const inv = x.svc.checkInvariants();
  bad.push(...inv);
  for (const u of names) {
    const b = BigInt((x.svc.balances(k[u]!) as { confirmedCash: string }).confirmedCash),
      c = x.chain.bal.get(x.svc['accts'].get(u)!.maker) ?? 0n;
    if (b !== c) bad.push(`${u} service ${b} chain ${c}`);
  }
  return {
    pruned,
    bad,
    anomalies: x.svc.provStats.anomalies,
    left: x.settle.queue.length,
    reordered,
    settled,
    parented,
    kinds: x.svc.provStats.applied,
  };
}
describe('any-order settlement of ready fills', () => {
  for (const failures of [false, true])
    it(`${SEEDS} random histories${failures ? ' with failed batches' : ''}: no overdraft, no anomaly, service equals chain, nothing stuck`, async () => {
      let pruned = 0,
        reordered = 0,
        settled = 0,
        parented = 0;
      for (let s = 1; s <= SEEDS; s++) {
        const r = await run(s, failures);
        expect({ s, bad: r.bad.slice(0, 3), a: r.anomalies, left: r.left }).toEqual({ s, bad: [], a: 0, left: 0 });
        pruned += r.pruned;
        reordered += r.reordered;
        settled += r.settled;
        parented += r.parented;
      }
      expect(settled).toBeGreaterThan(SEEDS * 20);
      expect(reordered).toBeGreaterThan(SEEDS * 5);
      expect(parented).toBeGreaterThan(0);
      expect(pruned).toBeGreaterThan(SEEDS * 10); // clean-up of finished fills at random moments changes nothing
      // the test really exercised reordering and in-batch parents
    }, 240_000);
  it('negative control: the same histories WITHOUT the readiness rule do overdraw accounts (the test can detect a violation)', async () => {
    let overdrafts = 0;
    for (let s = 1; s <= 30; s++) {
      const r = await run(s, false, true);
      overdrafts += r.bad.filter((b) => b.startsWith('cash') || b.startsWith('shares')).length;
    }
    expect(overdrafts).toBeGreaterThan(0);
  }, 240_000);
});
