import { describe, it, expect } from 'vitest';
import {
  average,
  checkProof,
  decide,
  diffBps,
  makeProof,
  parseWindow,
  RULE,
  toE8,
  WINDOW,
  type ProofInput,
} from '../../src/oracle/proof.js';
import { roundAt, SERIES } from '../../src/oracle/series.js';
const S = 1_798_071_300,
  E = S + 300;
const flat = (p: string) => Array<string>(WINDOW).fill(p);
const kl = (at: number, c: string[]) =>
  c.map((p, i) => {
    const t = (at - WINDOW + i) * 1000;
    return [t, p, p, p, p, '0.1', t + 999, '1', 1, '0', '0', '0'];
  });
const inp = (bs: string | string[], be: string | string[], rs: string | null, re: string | null): ProofInput => ({
  asset: 'BTC',
  startS: S,
  endS: E,
  toleranceBps: 50,
  binance: {
    symbol: 'BTCUSDT',
    rule: RULE,
    start: average(Array.isArray(bs) ? bs : flat(bs), S),
    end: average(Array.isArray(be) ? be : flat(be), E),
  },
  reflector: {
    network: 'testnet',
    contract: 'C',
    start: rs ? { atS: S, e8: toE8(rs).toString() } : null,
    end: re ? { atS: E, e8: toE8(re).toString() } : null,
    readAtLedger: 1,
  },
});
const v = (i: ProofInput) => {
  const d = decide(i).verdict;
  return [d.status, d.outcome, d.reasons.join('+')].filter(Boolean).join(' ');
};
describe('up/down proof: the 60-second Binance average decides, Reflector checks', () => {
  it('direction, close finishes and every reason not to pay automatically', () => {
    expect(v(inp('100', '101', '100', '101'))).toBe('CONFIRMED UP');
    expect(v(inp('101', '100', '101', '100'))).toBe('CONFIRMED DOWN');
    expect(v(inp('100', '100.01', '100.02', '100.01'))).toBe('CLOSE UP MOVE_SMALLER_THAN_TOLERANCE');
    expect(v(inp('100', '101', null, '101'))).toBe('HOLD REFLECTOR_MISSING');
    expect(v(inp('100', '101', '100', null))).toBe('HOLD REFLECTOR_MISSING');
    expect(v(inp('100', '103', '100', '101'))).toBe('HOLD END_PRICES_TOO_FAR_APART');
    expect(v(inp('105', '101', '100', '101'))).toBe('HOLD START_PRICES_TOO_FAR_APART');
    expect(v(inp('100', '100.6', '100.4', '100.3'))).toBe('HOLD DIRECTIONS_CONTRADICT');
  });
  it('a tie is an exact tie of the SUMS: one tick in one of 60 seconds breaks it, even when the displayed averages are equal', () => {
    expect(v(inp('0.1150', '0.1150', '0.1150', '0.1151'))).toBe('TIE EXACT_TIE');
    const one = flat('0.1150');
    one[7] = '0.1151';
    expect(v(inp('0.1150', one, '0.1150', '0.1150'))).toBe('CLOSE UP MOVE_SMALLER_THAN_TOLERANCE');
    const tiny = flat('0.11500000');
    tiny[0] = '0.11500001';
    const i = inp('0.11500000', tiny, '0.1150', '0.1150');
    expect(i.binance.start.e8).toBe(i.binance.end.e8);
    expect(v(i)).toBe('CLOSE UP MOVE_SMALLER_THAN_TOLERANCE');
    expect(v(inp('0.1150', '0.1150', '0.1150', null))).toBe('HOLD REFLECTOR_MISSING'); // a tie needs the check as well
  });
  it('a one-second spike moves the result by at most 1/60 of the spike', () => {
    const spike = flat('100');
    spike[59] = '106';
    expect(average(spike, E).e8).toBe(toE8('100.1').toString());
  });
  it('only the exact 60 seconds before the mark are accepted', () => {
    const k = kl(S, flat('100'));
    expect(parseWindow(JSON.stringify(k), S).e8).toBe(toE8('100').toString());
    expect(() => parseWindow(JSON.stringify(k), S + 1)).toThrow(/another second/);
    expect(() => parseWindow(JSON.stringify(k.slice(1)), S)).toThrow(/count/);
    const gap = kl(S, flat('100'));
    gap[30]![0] = (gap[30]![0] as number) + 1000;
    expect(() => parseWindow(JSON.stringify(gap), S)).toThrow(/another second/);
    expect(() => parseWindow('{"code":-1}', S)).toThrow();
    const w = inp('100', '101', '100', '101');
    w.binance.end.atS = E - 1;
    expect(v(w)).toBe('HOLD BINANCE_WRONG_SECOND');
    const r = inp('100', '101', '100', '101');
    r.reflector.end!.atS = E - 300;
    expect(v(r)).toBe('HOLD REFLECTOR_WRONG_TIME');
    const a = inp('100', '101', '100', '101');
    a.binance.end.e8 = toE8('102').toString();
    expect(v(a)).toMatch(/^HOLD/);
  });
  it('tolerance boundary is exact, differences are never understated, decimals are exact', () => {
    expect(diffBps(10_050n, 10_000n)).toBe(50);
    expect(diffBps(10_050_001n, 10_000_000n)).toBe(51);
    expect(v(inp('100.5', '102', '100', '102'))).toBe('CONFIRMED UP');
    expect(v(inp('100.50000001', '102', '100', '102'))).toBe('HOLD START_PRICES_TOO_FAR_APART');
    expect(toE8('47050.74000000')).toBe(4_705_074_000_000n);
    for (const x of ['', '-1', '1e5', '1,000', 'NaN', '0', '1.', ' 1']) expect(() => toE8(x)).toThrow();
  });
  it('the proof is deterministic, survives storage, and any change is detected', () => {
    const mk = () => makeProof(inp('47050.74', '47114.75', '46988.59', '47024.68'));
    const p = mk();
    expect(mk().hash).toBe(p.hash);
    const c = () => JSON.parse(JSON.stringify(p)) as typeof p;
    expect(checkProof(c())).toEqual([]);
    const a = c();
    a.verdict = { status: 'CONFIRMED', outcome: 'DOWN', reasons: [] };
    expect(checkProof(a)).toEqual(expect.arrayContaining(['HASH_MISMATCH', 'VERDICT_NOT_FROM_RULE']));
    const b = c();
    b.input.reflector.end!.e8 = '1';
    expect(checkProof(b)).toContain('HASH_MISMATCH');
    const f = c();
    f.input.binance.end.closes[3] = '1.00';
    expect(checkProof(makeProof(f.input))).toEqual(['PRICE_NOT_FROM_CLOSES']); // a re-hashed forgery still contradicts its own 60 prices
  });
  it('series: XLM is hourly; rounds are back to back on 5-minute marks', () => {
    expect(SERIES.map((s) => `${s.asset}${s.lengthS / 60}`)).toEqual(['BTC5', 'BTC15', 'ETH5', 'ETH15', 'XLM60']);
    for (const s of SERIES) {
      const r = roundAt(s, S + 1234);
      expect(r.startS % 300).toBe(0);
      expect(r.endS - r.startS).toBe(s.lengthS);
      expect(roundAt(s, r.endS).startS).toBe(r.endS);
      expect(roundAt(s, r.endS - 1)).toEqual(r);
    }
  });
});
