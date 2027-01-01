import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { listedId, type ListedRules } from '../../src/market/listed.js';
import { roundId, slotOf } from '../../src/oracle/series.js';
const v = JSON.parse(fs.readFileSync('fixtures/markets/id-vectors.json', 'utf8')) as Record<string, string>;
const r: ListedRules = {
  metadataHash: '09'.repeat(32),
  marketType: 2,
  cutoff: 1_205_000,
  resolveNotBefore: 1_205_000,
  voidAfter: 1_290_000,
  voidPayoutYes: 500_000,
  takerFeeBps: 200,
  makerFeeBps: 0,
  keepDays: 30,
};
describe('market ids of contract v6.8', () => {
  it('equal the contract (shared vectors)', () => {
    expect(listedId(r)).toBe(v['listedTemporary']);
    expect(listedId({ ...r, keepDays: 0 })).toBe(v['listedPermanent']);
    expect(roundId(8, 1_200_000, 30, { slots: 2, lengthS: 300 })).toBe(v['roundWithSlots']);
  });
  it('every rule changes the id', () => {
    const ids = new Set(
      [
        r,
        { ...r, metadataHash: '08'.repeat(32) },
        { ...r, marketType: 3 },
        { ...r, cutoff: r.cutoff + 1 },
        { ...r, resolveNotBefore: r.resolveNotBefore + 1 },
        { ...r, voidAfter: r.voidAfter + 1 },
        { ...r, voidPayoutYes: 1 },
        { ...r, takerFeeBps: 0 },
        { ...r, makerFeeBps: 1 },
        { ...r, keepDays: 31 },
      ].map(listedId),
    );
    expect(ids.size).toBe(10);
  });
  it('slots: consecutive rounds alternate; without reuse there is none; the old id format is unchanged', () => {
    const o = { slots: 2, lengthS: 300 };
    expect([0, 1, 2].map((n) => slotOf(roundId(8, 1_200_000 + n * 300, 30, o))!.slot)).toEqual([0, 1, 0]);
    expect(slotOf(roundId(8, 1_200_000, 30))).toBeNull();
    expect(slotOf(listedId(r))).toBeNull();
    expect(roundId(21, 1_798_089_900, 30)).toBe('504d5550444f574e524e4431000000151e00000000000000000000006b2cacac');
    expect(() => roundId(8, 1_200_000, 30, { slots: 2, lengthS: 90 })).toThrow();
  });
});
