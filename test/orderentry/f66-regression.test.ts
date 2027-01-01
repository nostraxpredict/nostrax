// Phase 4.4 WP5/WP6: F-66 regression + withdrawal protection + crash recovery. Deterministic (seeded); the long runs live in scripts/phase44-f66-fuzz.sh.
import { describe, it, expect } from 'vitest';
import { genOps, runScenario, WIDE, DEEP, WIDE_CRASH, DEEP_CRASH, type Op, type Profile } from './f66-fuzz.js';
import { mkService, order, U, M1 } from './helpers.js';

async function fuzz(prof: Profile, seeds: number[], faults: number, noWd = false) {
  for (const seed of seeds) {
    let ops = genOps(seed, 150, faults, prof);
    if (noWd) ops = ops.filter((o) => !o.k.startsWith('wd'));
    const r = await runScenario(ops, { prof });
    expect({ seed, v: r.violations, od: r.overdrafts, an: r.cov.anomalies }).toEqual({ seed, v: [], od: [], an: 0 });
  }
}
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe('F-66 fuzz regression (real service vs strict chain mirror)', () => {
  it('previously failing seeds (pre-fix findings) stay fixed: WIDE 5 (no withdrawals), DEEP 27/249/256', async () => {
    await fuzz(WIDE, [5], 0.12, true);
    await fuzz(DEEP, [27, 249, 256], 0.12);
  }, 120_000);
  it('WIDE profile, 1..40 with failures and withdrawals', async () => {
    await fuzz(WIDE, range(1, 40), 0.12);
  }, 240_000);
  it('DEEP profile, 1..40 with failures and withdrawals', async () => {
    await fuzz(DEEP, range(1, 40), 0.12);
  }, 240_000);
});

describe('stale resync race (F-74)', () => {
  it('a chain read that started before a settlement/executed withdrawal cannot overwrite the newer confirmed cash (DEEP_CRASH seed 218 minimal repro)', async () => {
    const ops: Op[] = [
      { k: 'submit', who: 'a3', mkt: 0, outcome: 1, side: 0, price: 400000, qty: 1, tif: 'GTC' },
      { k: 'submit', who: 'a1', mkt: 0, outcome: 0, side: 0, price: 700000, qty: 6, tif: 'IOC' },
      { k: 'crash', loseEnq: false },
      { k: 'wdreq', who: 'a3', frac: 0.73 },
      { k: 'settle', n: 1, fail: [] },
      { k: 'wdexec', idx: 1 },
      { k: 'resync', who: 'a2' },
      { k: 'wdreq', who: 'a3', frac: 0.8 },
    ];
    const r = await runScenario(ops, { prof: DEEP_CRASH });
    expect(r.violations).toEqual([]);
  });
  it('DEEP_CRASH seed 218 stays fixed', async () => {
    await fuzz(DEEP_CRASH, [218], 0.12);
  }, 60_000);
});

describe('WP6: crash + restart recovery (journals + durable settlement table + lock table + chain)', () => {
  it('WIDE with crashes (some losing the last durable inserts) 1..25', async () => {
    await fuzz(WIDE_CRASH, range(1, 25), 0.12);
  }, 240_000);
  it('DEEP with crashes 1..25', async () => {
    await fuzz(DEEP_CRASH, range(1, 25), 0.12);
  }, 240_000);
  it('a crash with a live fill keeps the digest, quarantines the account, drops resting orders and blocks new orders until the fill settles', async () => {
    const ops: Op[] = [
      { k: 'submit', who: 'a1', mkt: 0, outcome: 0, side: 1, price: 500000, qty: 2, tif: 'GTC' },
      { k: 'submit', who: 'a2', mkt: 0, outcome: 0, side: 0, price: 500000, qty: 2, tif: 'IOC' },
      { k: 'crash', loseEnq: false },
      { k: 'settle', n: 5, fail: [] },
      { k: 'crash', loseEnq: false },
    ];
    const r = await runScenario(ops, { prof: WIDE });
    expect(r.violations).toEqual([]);
    expect(r.cov.crashes).toBe(2);
    expect(r.cov.quarantined).toBeGreaterThanOrEqual(2);
    expect(r.cov.digestMismatches).toBe(0);
  });
});

describe('withdrawal protection (service-side lock)', () => {
  async function setup() {
    const t = mkService({ provisional: true });
    t.addUser('alice', 100n);
    t.addUser('bob', 100n);
    await t.svc.syncAccount('alice');
    await t.svc.syncAccount('bob');
    return t;
  }
  it('grants a lock only up to settled, unlocked cash and refuses more (never provisional proceeds)', async () => {
    const t = await setup();
    const k = t.apiKeys['alice']!;
    const over = await t.svc.requestWithdrawal(k, 101n * U);
    expect(over.ok).toBe(false);
    const ok = await t.svc.requestWithdrawal(k, 60n * U);
    expect(ok.ok).toBe(true);
    const more = await t.svc.requestWithdrawal(k, 41n * U);
    expect(more.ok).toBe(false); // 60 locked, only 40 left
    expect(t.svc.checkInvariants()).toEqual([]);
  });
  it('a locked amount cannot back new orders, and the lock expires', async () => {
    const t = await setup();
    const k = t.apiKeys['alice']!;
    const g = await t.svc.requestWithdrawal(k, 90n * U, 1000);
    expect(g.ok).toBe(true);
    const so = order('alice', M1, 0, 0, 500000n, 40n); // 40 shares @0.5 needs 20 USDC > 10 unlocked? 20 > 10
    const r = await t.svc.submit(k, { clientOrderId: 'x1', signed: so, tif: 'GTC' });
    expect(r.ok).toBe(false);
    t.clock.adv(2000);
    t.svc.tick();
    const r2 = await t.svc.submit(k, {
      clientOrderId: 'x2',
      signed: order('alice', M1, 0, 0, 500000n, 40n),
      tif: 'GTC',
    });
    expect(r2.ok).toBe(true);
  });
  it('the lock is written durably BEFORE it is granted (a failing store means no grant) and a recovered service re-applies it', async () => {
    const mem = new Map<string, { accountId: string; id: string; amount: bigint; untilMs: number }>();
    let fail = true;
    const locks = {
      put: async (accountId: string, id: string, amount: bigint, untilMs: number) => {
        if (fail) throw new Error('db down');
        mem.set(id, { accountId, id, amount, untilMs });
      },
      del: async (id: string) => {
        mem.delete(id);
      },
      all: async () => [...mem.values()],
    };
    const t = mkService({ provisional: true, locks });
    t.addUser('alice', 100n);
    await t.svc.syncAccount('alice');
    const k = t.apiKeys['alice']!;
    expect((await t.svc.requestWithdrawal(k, 50n * U)).ok).toBe(false); // store down -> not granted
    fail = false;
    const g = await t.svc.requestWithdrawal(k, 50n * U);
    expect(g.ok).toBe(true);
    expect(mem.size).toBe(1);
    const t2 = mkService({ provisional: true, locks, shared: { clock: t.clock, chain: t.chain, settle: t.settle } });
    t2.addUser('alice', 0n);
    const rr = await t2.svc.recover();
    expect(rr.locks).toBe(1);
    expect((await t2.svc.requestWithdrawal(t2.apiKeys['alice']!, 51n * U)).ok).toBe(false); // 50 still locked after the restart
  });
});
