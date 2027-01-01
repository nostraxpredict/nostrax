import { describe, it, expect } from 'vitest';
import {
  battlePayoutYes,
  checkBattleProof,
  decideBattle,
  makeBattleProof,
  type BattleInput,
} from '../../src/oracle/battle.js';
import { average, RULE, toE8, WINDOW } from '../../src/oracle/proof.js';
const S = 1_798_300_800,
  E = S + 300;
const flat = (p: string, at: number) => average(Array<string>(WINDOW).fill(p), at);
type R = string | null;
const mk = (bs: string, be: string, ss: string, se: string, r: [R, R, R, R] = [bs, be, ss, se]): BattleInput => {
  const pt = (p: R, at: number) => (p ? { atS: at, e8: toE8(p).toString() } : null);
  return {
    startS: S,
    endS: E,
    toleranceBps: 50,
    reflector: { network: 'testnet', contract: 'C', readAtLedger: 1 },
    legs: {
      BTC: {
        symbol: 'BTCUSDT',
        rule: RULE,
        start: flat(bs, S),
        end: flat(be, E),
        reflectorStart: pt(r[0], S),
        reflectorEnd: pt(r[1], E),
      },
      SOL: {
        symbol: 'SOLUSDT',
        rule: RULE,
        start: flat(ss, S),
        end: flat(se, E),
        reflectorStart: pt(r[2], S),
        reflectorEnd: pt(r[3], E),
      },
    },
  };
};
describe('BTC vs SOL result', () => {
  it('the higher percentage return wins, not the higher price move', () => {
    const v = decideBattle(mk('100000', '100500', '100', '101'));
    expect(v).toEqual({ status: 'CONFIRMED', outcome: 'SOL', reasons: [] });
    expect(battlePayoutYes(v)).toBe(0);
    expect(battlePayoutYes(decideBattle(mk('100000', '101000', '100', '100.5')))).toBe(1_000_000);
  });
  it('both fall: the one that loses less wins', () => {
    expect(decideBattle(mk('100000', '99900', '100', '99')).outcome).toBe('BTC');
    expect(decideBattle(mk('100000', '99000', '100', '99.9')).outcome).toBe('SOL');
  });
  it('exactly equal returns pay 50/50, also when nothing moved', () => {
    for (const v of [
      decideBattle(mk('100000', '101000', '100', '101')),
      decideBattle(mk('100000', '100000', '100', '100')),
    ]) {
      expect(v.status).toBe('TIE');
      expect(battlePayoutYes(v)).toBe(500_000);
    }
  });
  it('the smallest possible difference decides (no rounding of returns)', () => {
    const i = mk('100000', '100000', '100', '100');
    i.legs.BTC.end = average([...Array<string>(59).fill('100000'), '100000.01'], E);
    expect(decideBattle(i).outcome).toBe('BTC');
  });
  it('Reflector missing or far away on any of the four prices: nobody is paid', () => {
    for (let k = 0; k < 4; k++) {
      const p = ['100000', '100500', '100', '101'] as [R, R, R, R];
      const miss = [...p] as typeof p;
      miss[k] = null;
      expect(decideBattle(mk('100000', '100500', '100', '101', miss)).status).toBe('HOLD');
      const far = [...p] as typeof p;
      far[k] = String(Number(p[k]) * 1.02);
      const v = decideBattle(mk('100000', '100500', '100', '101', far));
      expect(v.status).toBe('HOLD');
      expect(() => battlePayoutYes(v)).toThrow();
    }
  });
  it('a close finish where Reflector sees the other winner counts as CLOSE and Binance decides', () => {
    const v = decideBattle(mk('100000', '100010', '100', '100.005', ['100000', '100000', '100', '100.01']));
    expect(v.status).toBe('CLOSE');
    expect(v.outcome).toBe('BTC');
  });
  it('sources that contradict each other clearly are put on hold even when every single price is within the tolerance', () => {
    const v = decideBattle(mk('100000', '100700', '100', '100.1', ['100450', '100550', '99.8', '100.4']));
    expect(v).toEqual({ status: 'HOLD', outcome: null, reasons: ['WINNERS_CONTRADICT'] });
  });
  it('a proof can be re-checked and every change is noticed', () => {
    const p = makeBattleProof(mk('100000', '100500', '100', '101'));
    expect(checkBattleProof(p, S, E)).toEqual([]);
    expect(p.returnPpm).toEqual({ BTC: 5000, SOL: 10000 });
    expect(checkBattleProof(p, S + 300, E + 300)).toContain('PROOF_OF_ANOTHER_ROUND');
    const c = () => JSON.parse(JSON.stringify(p)) as typeof p;
    const a = c();
    a.input.legs.BTC.end.closes[3] = '100501';
    expect(checkBattleProof(a, S, E)).toEqual(expect.arrayContaining(['HASH_MISMATCH', 'PRICE_NOT_FROM_CLOSES']));
    const b = c();
    b.verdict = { status: 'CONFIRMED', outcome: 'BTC', reasons: [] };
    expect(checkBattleProof(b, S, E)).toEqual(expect.arrayContaining(['HASH_MISMATCH', 'VERDICT_NOT_FROM_RULE']));
    const f = makeBattleProof({
      ...p.input,
      legs: { ...p.input.legs, BTC: { ...p.input.legs.BTC, symbol: 'ETHUSDT' } },
    });
    expect(checkBattleProof(f, S, E)).toContain('WRONG_SYMBOL');
    expect(checkBattleProof({} as never, S, E).length).toBeGreaterThan(0);
  });
});
