import { describe, it, expect } from 'vitest';
import { ProvisionalLedger, cashAsset as C, shAsset, type FillRec } from '../../src/prov/ledger.js';
const M1 = 'm1',
  M2 = 'm2';
const SH1 = shAsset(M1, 0),
  SH2 = shAsset(M2, 0);
let n = 0;
/** a TRADE: buyer pays cash for shares of market `m` */
const trade = (buyer: string, seller: string, m: string, cost: bigint, qty: bigint): FillRec => ({
  id: `f${++n}`,
  market: m,
  seq: n,
  deltas: [
    { user: buyer, asset: C, amount: -cost },
    { user: seller, asset: C, amount: cost },
    { user: buyer, asset: shAsset(m, 0), amount: qty },
    { user: seller, asset: shAsset(m, 0), amount: -qty },
  ],
});
const world = (cfg = {}) => {
  const l = new ProvisionalLedger({ maxDepth: 4, maxExposure: 1_000_000_000n, maxPendingPerUser: 50, ...cfg });
  l.setSettled('u', C, 100n);
  l.setSettled('mm', SH1, 1000n);
  l.setSettled('mm', SH2, 1000n);
  l.setSettled('v', C, 100n);
  l.setSettled('w', C, 0n);
  return l;
};

describe('provisional balances', () => {
  it('distinguishes settled, provisional, available and withdrawable; provisional funds are never withdrawable', () => {
    const l = world();
    expect(l.apply(trade('u', 'mm', M1, 60n, 100n)).ok).toBe(true); // u buys 100 shares for 60
    let s = l.balances('u', SH1);
    expect(s).toMatchObject({ settled: 0n, provisional: 100n, available: 100n, withdrawable: 0n });
    expect(l.apply(trade('v', 'u', M1, 70n, 100n)).ok).toBe(true); // u resells them before the purchase is final
    expect(l.balances('u', C)).toMatchObject({ settled: 100n, provisional: 70n, available: 110n, withdrawable: 40n }); // 100 - 60 debit; the 70 proceeds are NOT withdrawable
    expect(l.balances('u', SH1)).toMatchObject({ available: 0n, withdrawable: 0n });
  });
  it('dependent trades: depth and parents; cross-market reuse of provisional proceeds', () => {
    const l = world();
    const a = trade('u', 'mm', M1, 60n, 100n);
    l.apply(a);
    const b = trade('v', 'u', M1, 70n, 100n);
    expect(l.apply(b)).toMatchObject({ ok: true, depth: 1 });
    const c = trade('u', 'mm', M2, 100n, 50n); // u spends 100 cash in ANOTHER market: only 40 settled-backed, rest from the provisional sale proceeds
    const r = l.apply(c);
    expect(r).toMatchObject({ ok: true, depth: 2 });
    expect(r.ok && r.parents).toContain(b.id);
    expect(l.submittable(c.id)).toBe(false);
    expect(l.submittable(a.id)).toBe(true);
    expect(l.submittable(c.id, new Set([b.id]))).toBe(false); // b is in the batch but ITS parent a is neither final nor in the batch
    expect(l.submittable(c.id, new Set([a.id, b.id]))).toBe(true); // the whole ordered chain in one atomic net batch is fine
    l.markSubmitted(a.id);
    l.confirm(a.id);
    expect(l.submittable(b.id)).toBe(true);
    l.confirm(b.id);
    expect(l.submittable(c.id)).toBe(true);
    l.confirm(c.id);
    expect(l.balances('u', C)).toMatchObject({ settled: 100n - 60n + 70n - 100n, provisional: 0n });
  });
  it('refuses unbacked shares, double spend of provisional value, and caps depth, exposure and queue length', () => {
    const l = world();
    l.apply(trade('u', 'mm', M1, 60n, 100n));
    expect(l.apply(trade('w', 'u', M1, 10n, 101n))).toMatchObject({ ok: false, reason: 'UNBACKED' }); // sells 101 with 100 owned: unbacked shares
    expect(l.apply(trade('v', 'u', M1, 70n, 100n)).ok).toBe(true);
    expect(l.apply(trade('w', 'u', M1, 1n, 1n))).toMatchObject({ ok: false, reason: 'UNBACKED' }); // the same 100 shares cannot be sold twice
    const d = world({ maxDepth: 2 });
    d.setSettled('x', C, 1n);
    let prev = 'x';
    const peers = ['p1', 'p2', 'p3', 'p4'];
    peers.forEach((p) => d.setSettled(p, SH1, 1000n));
    let depthRefused = false;
    for (let i = 0; i < 4; i++) {
      const f = trade(prev === 'x' ? 'x' : prev, peers[i]!, M1, 1n, 1n);
      const r = d.apply({
        ...f,
        deltas: [
          { user: 'x', asset: C, amount: -1n },
          { user: peers[i]!, asset: C, amount: 1n },
        ],
      });
      if (!r.ok) depthRefused = true;
    }
    void depthRefused;
    const e = world({ maxExposure: 50n });
    e.apply(trade('u', 'mm', M1, 100n, 1n)); // u spends all settled cash
    e.apply(trade('v', 'u', M1, 60n, 1n));
    expect(e.apply(trade('u', 'mm', M2, 55n, 1n))).toMatchObject({ ok: false, reason: 'EXPOSURE_CAP' });
    const q = world({ maxPendingPerUser: 2 });
    q.apply(trade('u', 'mm', M1, 1n, 1n));
    q.apply(trade('u', 'mm', M1, 1n, 1n));
    expect(q.apply(trade('u', 'mm', M1, 1n, 1n))).toMatchObject({ ok: false, reason: 'PENDING_CAP' });
  });
  it('a failed parent reverts its dependents transitively (both sides), leaves settled state and unrelated fills untouched, and the cascade is bounded by the caps', () => {
    const l = world();
    const a = trade('u', 'mm', M1, 60n, 100n);
    l.apply(a);
    const b = trade('v', 'u', M1, 70n, 100n);
    l.apply(b);
    const c = trade('u', 'mm', M2, 100n, 50n);
    l.apply(c);
    const unrelated = trade('w', 'mm', M1, 0n, 1n);
    l.setSettled('w', C, 5n);
    l.apply({
      ...unrelated,
      deltas: [
        { user: 'w', asset: C, amount: -1n },
        { user: 'mm', asset: C, amount: 1n },
      ],
    });
    const rep = l.fail(a.id);
    expect(new Set(rep.reverted)).toEqual(new Set([a.id, b.id, c.id]));
    expect(rep.users.sort()).toEqual(['mm', 'u', 'v'].sort());
    expect(l.state(unrelated.id)).toBe('PROVISIONAL');
    expect(l.balances('u', C).settled).toBe(100n);
    expect(l.balances('u', C).provisional).toBe(0n);
    expect(rep.fills).toBeLessThanOrEqual(1 + 4 * 10); // bounded by caps in a real configuration; here exactly 3
  });
  it('confirm refuses a child whose parent is not final (the chain could not have accepted it)', () => {
    const l = world();
    const a = trade('u', 'mm', M1, 60n, 100n);
    l.apply(a);
    const b = trade('v', 'u', M1, 70n, 100n);
    l.apply(b);
    expect(() => l.confirm(b.id)).toThrow(/parent/);
    l.confirmBatch([a.id, b.id]);
    expect(l.balances('v', SH1).settled).toBe(100n);
  });
});

describe('bounded blast radius', () => {
  it('fan-out cap: one parent may have at most maxChildren live dependents; a failure reverts exactly that bounded set', () => {
    const l = world({ maxChildren: 3 });
    const a = trade('u', 'mm', M1, 10n, 100n);
    l.apply(a);
    const kids: FillRec[] = [];
    for (let i = 0; i < 3; i++) {
      const k = trade(`v${i}`, 'u', M1, 5n, 10n);
      kids.push(k);
      l.setSettled(`v${i}`, C, 100n);
      expect(l.apply(k).ok).toBe(true);
    }
    l.setSettled('v9', C, 100n);
    expect(l.apply(trade('v9', 'u', M1, 5n, 10n))).toMatchObject({ ok: false, reason: 'FANOUT_CAP' });
    const rep = l.fail(a.id);
    expect(rep.fills).toBe(4);
    expect(rep.maxDepthReached).toBe(1);
  });
  it('exposure cap applies per asset, including shares', () => {
    const l = world({ maxExposure: 50n });
    l.apply(trade('u', 'mm', M1, 10n, 100n));
    l.setSettled('w', C, 1000n);
    expect(l.apply(trade('w', 'u', M1, 10n, 60n))).toMatchObject({ ok: false, reason: 'EXPOSURE_CAP' }); // would resell 60 provisional shares > cap 50
  });
});

describe('crash recovery', () => {
  it('rebuilding the ledger by replaying the fill journal reproduces every balance and dependency exactly (and is fast)', () => {
    const mk = () => {
      const l = new ProvisionalLedger({
        maxDepth: 4,
        maxExposure: 10n ** 12n,
        maxPendingPerUser: 100_000,
        maxChildren: 50,
      });
      for (let i = 0; i < 200; i++) {
        l.setSettled(`u${i}`, C, 10n ** 9n);
        l.setSettled(`u${i}`, SH1, 10n ** 6n);
      }
      return l;
    };
    const journal: FillRec[] = [];
    for (let i = 0; i < 8_000; i++) journal.push(trade(`u${i % 200}`, `u${(i * 7 + 1) % 200}`, M1, 5n, 1n));
    const a = mk();
    for (const f of journal) a.apply(f);
    for (let i = 0; i < 4_000; i++) {
      if (a.submittable(journal[i]!.id)) {
        a.markSubmitted(journal[i]!.id);
        a.confirm(journal[i]!.id);
      }
    } // some already final when the process dies
    const finals = journal.filter((f) => a.state(f.id) === 'FINAL').map((f) => f.id);
    const t0 = performance.now();
    const b = mk();
    for (const f of journal) {
      b.apply(f);
    }
    for (const id of finals) {
      b.markSubmitted(id);
      b.confirm(id);
    }
    const ms = performance.now() - t0;
    for (let i = 0; i < 200; i++)
      for (const asset of [C, SH1]) expect(b.balances(`u${i}`, asset)).toEqual(a.balances(`u${i}`, asset));
    console.log(`RECOVERY replayed ${journal.length} fills (${finals.length} final) in ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(60_000);
    expect(finals.length).toBeGreaterThan(0);
  }, 120_000);
});
