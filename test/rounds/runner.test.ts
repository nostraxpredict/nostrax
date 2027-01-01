import { describe, it, expect } from 'vitest';
import { RoundRunner, type RunnerDeps, type RoundView, type RunnerCfg } from '../../src/rounds/runner.js';
import { average, makeProof, RULE, toE8, WINDOW, type Asset, type Proof } from '../../src/oracle/proof.js';
import { roundId } from '../../src/oracle/series.js';
const T0 = 1_798_071_300;
const S = { series: 1, asset: 'BTC' as Asset, lengthS: 300, keepDays: 30, firstStartS: T0 };
const id = (i: number) => roundId(1, T0 + i * 300, 30);
const flat = (p: string) => Array<string>(WINDOW).fill(p);
const proof = (
  a: Asset,
  s: number,
  e: number,
  bs = '100',
  be = '101',
  rs: string | null = '100',
  re: string | null = '101',
): Proof =>
  makeProof({
    asset: a,
    startS: s,
    endS: e,
    toleranceBps: 50,
    binance: { symbol: 'x', rule: RULE, start: average(flat(bs), s), end: average(flat(be), e) },
    reflector: {
      network: 'testnet',
      contract: 'C',
      start: rs ? { atS: s, e8: toE8(rs).toString() } : null,
      end: re ? { atS: e, e8: toE8(re).toString() } : null,
      readAtLedger: 1,
    },
  });
/** A small model of the contract: results are final, payouts happen once, amounts follow the shares. */
function world(cfg: Partial<RunnerCfg> = {}) {
  const w = {
    t: T0,
    rounds: new Map<string, RoundView & { sh: Map<string, [bigint, bigint]>; yes: number }>(),
    known: new Map<string, string[]>(),
    bal: new Map<string, bigint>(),
    proofs: new Map<string, Proof>(),
    log: [] as string[],
    alarms: [] as string[],
    fail: new Set<string>(),
    prove: (a: Asset, s: number, e: number): Proof => proof(a, s, e),
    resolves: 0,
  };
  const f = (n: string) => {
    if (w.fail.has(n)) throw new Error(`${n} down`);
  };
  const deps: RunnerDeps = {
    now: () => w.t,
    readRounds: async (ids) => {
      f('read');
      return new Map(
        ids
          .filter((i) => w.rounds.has(i))
          .map((i) => {
            const r = w.rounds.get(i)!;
            return [i, { status: r.status, locked: r.locked, paid: r.paid }];
          }),
      );
    },
    resolve: async (v) => {
      f('resolve');
      w.resolves++;
      for (const x of v) {
        const r = w.rounds.get(x.id)!;
        expect(w.proofs.has(x.id)).toBe(true);
        if (r.status === 'ACTIVE') {
          r.status = 'RESOLVED';
          r.yes = x.payoutYes;
        }
      }
    },
    payOut: async (i, us) => {
      f('pay');
      expect(us.length).toBeLessThanOrEqual(40);
      const r = w.rounds.get(i)!;
      if (r.status === 'ACTIVE') throw new Error('not finalized');
      for (const u of us) {
        const h = r.sh.get(u);
        if (!h) continue;
        const a = (h[0] * BigInt(r.yes) + h[1] * BigInt(1_000_000 - r.yes)) / 1_000_000n;
        r.sh.delete(u);
        r.paid += a;
        w.bal.set(u, (w.bal.get(u) ?? 0n) + a);
      }
    },
    holders: async (i) => w.known.get(i) ?? [],
    prove: async (a, s, e) => {
      f('prove');
      return w.prove(a, s, e);
    },
    loadProof: async (i) => w.proofs.get(i) ?? null,
    saveProof: async (i, p) => {
      f('save');
      w.proofs.set(i, p);
    },
    alarm: (k, r, d) => w.alarms.push(`${k} ${(r.startS - T0) / 300} ${d}`),
    event: (k, r) => w.log.push(`${k} ${(r.startS - T0) / 300}`),
  };
  const trade = (n: number, sh: [string, bigint, bigint][], known = sh.map((x) => x[0])) => {
    w.rounds.set(id(n), {
      status: 'ACTIVE',
      locked: sh.reduce((a, x) => a + x[1], 0n),
      paid: 0n,
      sh: new Map(sh.map(([u, y, no]) => [u, [y, no]])),
      yes: 0,
    });
    w.known.set(id(n), known);
  };
  const mk = () => new RoundRunner(deps, { series: [S], ...cfg });
  return { w, trade, mk, deps };
}
const run = async (r: RoundRunner, w: { t: number }, secs: number, step = 2) => {
  for (let i = 0; i < secs; i += step) {
    w.t += step;
    await r.tick();
  }
};
const U = 10_000_000n;
describe('automatic rounds', () => {
  it('back-to-back rounds: each one is resolved and paid by itself, nobody presses anything', async () => {
    const { w, trade, mk } = world();
    for (let i = 0; i < 4; i++)
      trade(i, [
        ['ann', 5n * U, 0n],
        ['bob', 0n, 5n * U],
      ]);
    w.prove = (a, s, e) => (((s - T0) / 300) % 2 ? proof(a, s, e, '101', '100', '101', '100') : proof(a, s, e));
    const r = mk();
    await run(r, w, 4 * 300 + 10);
    expect(w.log).toEqual([
      'RESOLVED 0',
      'PAID 0',
      'RESOLVED 1',
      'PAID 1',
      'RESOLVED 2',
      'PAID 2',
      'RESOLVED 3',
      'PAID 3',
    ]);
    expect([w.bal.get('ann'), w.bal.get('bob')]).toEqual([10n * U, 10n * U]);
    expect(w.alarms).toEqual([]);
  });
  it('nothing happens before the end, and an untraded round costs no transaction', async () => {
    const { w, trade, mk } = world();
    trade(0, [['ann', U, U]]);
    const r = mk();
    await run(r, w, 298);
    expect([w.log.length, w.resolves]).toEqual([0, 0]);
    await run(r, w, 900);
    expect(w.log).toEqual(['RESOLVED 0', 'PAID 0']);
    expect(w.resolves).toBe(1);
    expect(r.pending).toBeLessThanOrEqual(1);
  });
  it('a tie pays 50 cents per share', async () => {
    const { w, trade, mk } = world();
    trade(0, [
      ['ann', 3n * U, 0n],
      ['bob', 0n, 3n * U],
    ]);
    w.prove = (a, s, e) => proof(a, s, e, '100', '100', '100', '100');
    await run(mk(), w, 310);
    expect([w.bal.get('ann'), w.bal.get('bob')]).toEqual([15_000_000n, 15_000_000n]);
  });
  it('doubtful prices: pays nobody, raises the alarm at once and repeats it only every 10 minutes', async () => {
    const { w, trade, mk } = world();
    trade(0, [['ann', U, U]]);
    w.prove = (a, s, e) => proof(a, s, e, '100', '110', '100', '101');
    await run(mk(), w, 300 + 1300);
    expect(w.rounds.get(id(0))!.status).toBe('ACTIVE');
    expect(w.bal.size).toBe(0);
    expect(w.alarms.filter((a) => a.startsWith('HOLD 0 END_PRICES'))).toHaveLength(3);
    expect(w.alarms.filter((a) => a.startsWith('UNPAID 0 ACTIVE'))).toHaveLength(2);
  });
  it('Reflector publishes late: waits, then pays; no alarm', async () => {
    const { w, trade, mk } = world();
    trade(0, [['ann', U, U]]);
    w.prove = (a, s, e) => proof(a, s, e, '100', '101', '100', w.t < e + 90 ? null : '101');
    await run(mk(), w, 300 + 84);
    expect(w.log).toEqual([]);
    expect(w.proofs.size).toBe(0);
    await run(mk(), w, 20);
    expect(w.log).toEqual(['RESOLVED 0', 'PAID 0']);
    expect(w.alarms).toEqual([]);
  });
  it('a winner missing from our records: the alarm rings after 10 minutes because the CHAIN still holds the money', async () => {
    const { w, trade, mk } = world();
    trade(
      0,
      [
        ['ann', 2n * U, 0n],
        ['ghost', 3n * U, 0n],
        ['bob', 0n, 5n * U],
      ],
      ['ann', 'bob'],
    );
    const r = mk();
    await run(r, w, 300 + 590);
    expect(w.alarms).toEqual([]);
    await run(r, w, 12);
    expect(w.alarms).toHaveLength(1);
    expect(w.alarms[0]).toMatch(/^UNPAID 0 RESOLVED, 30000000 base units/);
    w.known.set(id(0), ['ann', 'bob', 'ghost']);
    await run(r, w, 6);
    expect(w.bal.get('ghost')).toBe(3n * U);
    expect(w.log.at(-1)).toBe('PAID 0');
  });
  for (const part of ['read', 'prove', 'save', 'resolve', 'pay'])
    it(`outage of "${part}" for 12 minutes: alarm, then everything is paid exactly once`, async () => {
      const { w, trade, mk } = world();
      trade(0, [
        ['ann', 2n * U, 0n],
        ['bob', 0n, 2n * U],
      ]);
      trade(1, [
        ['ann', 2n * U, 0n],
        ['bob', 0n, 2n * U],
      ]);
      const r = mk();
      await run(r, w, 290);
      w.fail.add(part);
      await run(r, w, 740);
      expect(w.alarms.length).toBeGreaterThan(0);
      expect(w.bal.size).toBe(0);
      w.fail.clear();
      await run(r, w, 20);
      expect(w.bal.get('ann')).toBe(4n * U);
      expect(w.log.filter((x) => x.startsWith('PAID'))).toHaveLength(2);
    });
  it('a crash at any moment and a restart days later loses nothing', async () => {
    for (const at of [2, 300, 302, 304, 700]) {
      const { w, trade, mk } = world();
      for (let i = 0; i < 3; i++)
        trade(i, [
          ['ann', U, 0n],
          ['bob', 0n, U],
        ]);
      await run(mk(), w, at);
      w.t += 20 * 86_400;
      await run(mk(), w, 10);
      expect(w.bal.get('ann')).toBe(3n * U);
      expect([...w.rounds.values()].every((x) => x.locked === x.paid)).toBe(true);
    }
  });
  it('the saved proof decides: another answer later cannot change a round; a forged or foreign proof is refused', async () => {
    const a = world();
    a.trade(0, [
      ['ann', U, 0n],
      ['bob', 0n, U],
    ]);
    a.w.fail.add('resolve');
    const r = a.mk();
    await run(r, a.w, 310);
    a.w.prove = (x, s, e) => proof(x, s, e, '101', '100', '101', '100');
    a.w.fail.clear();
    await run(r, a.w, 10);
    expect(a.w.bal.get('ann')).toBe(U);
    const b = world();
    b.trade(0, [['ann', U, 0n]]);
    const p = proof('BTC', T0, T0 + 300);
    b.w.proofs.set(id(0), { ...p, verdict: { status: 'CONFIRMED', outcome: 'DOWN', reasons: [] } });
    await run(b.mk(), b.w, 320);
    expect(b.w.resolves).toBe(0);
    expect(b.w.alarms[0]).toMatch(/^BAD_PROOF 0 HASH_MISMATCH/);
    const c = world();
    c.trade(1, [['ann', U, 0n]]);
    c.w.proofs.set(id(1), p);
    await run(c.mk(), c.w, 620);
    expect(c.w.resolves).toBe(0);
    expect(c.w.alarms[0]).toContain('PROOF_OF_ANOTHER_ROUND');
  });
  it('100 winners are paid in lists of at most 40', async () => {
    const { w, trade, mk } = world();
    trade(
      0,
      Array.from({ length: 100 }, (_, i) => [`u${i}`, U, 0n] as [string, bigint, bigint]),
    );
    await run(mk(), w, 310);
    expect(w.bal.size).toBe(100);
    expect(w.log).toEqual(['RESOLVED 0', 'PAID 0']);
  });
});
describe('up/down round on hold', () => {
  it('asks the owner; the answer is used only because there is no proven result', async () => {
    const { w, trade, mk, deps } = world();
    trade(0, [
      ['ann', U, 0n],
      ['bob', 0n, U],
    ]);
    let ans: number | null = null,
      asked = 0;
    deps.askOwner = async () => {
      asked++;
    };
    deps.ownerDecision = async () => ans;
    w.prove = (a, s, e) => proof(a, s, e, '100', '110', '100', '101');
    const r = mk();
    await run(r, w, 330);
    expect(asked).toBeGreaterThan(0);
    expect(w.bal.size).toBe(0);
    ans = 500_000;
    await run(r, w, 10);
    expect([w.bal.get('ann'), w.bal.get('bob')]).toEqual([5_000_000n, 5_000_000n]);
    const b = world();
    b.trade(0, [
      ['ann', U, 0n],
      ['bob', 0n, U],
    ]);
    b.deps.ownerDecision = async () => 0;
    await run(b.mk(), b.w, 320);
    expect(b.w.bal.get('ann')).toBe(U);
  });
});
