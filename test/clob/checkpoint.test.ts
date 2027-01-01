// A start from the saved state must give exactly the same order book as a replay of the whole journal, and a saved state that does not fit must be ignored.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway, JournalCorrupt, enc } from '../../src/clob/journal.js';
import { newKey, orderHash, signCancel, signOrder, type Domain, type Order } from '../../src/clob/message.js';

const domain: Domain = {
  networkId: '11'.repeat(32),
  contractId: 'CBY3ZDDB2QQKLXFPROUOU4LK7IA3LZPAYLZQ4XETTWWMFSOVCKWCFNH5',
  tag: 'PMORDER3',
};
const marketId = '22'.repeat(32),
  cfg = { domain, marketId, cutoff: 2_000_000_000, takerFeeBps: 200, makerFeeBps: 0 },
  keys = { a: newKey(), b: newKey(), c: newKey() };
let dir: string, file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-'));
  file = path.join(dir, 'm.jsonl');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
let s = 7;
const rnd = (n: number) => {
  s = (s * 1103515245 + 12345) % 2147483648;
  return (s >>> 9) % n; // the low bits of this generator repeat
};
let nonce = 1n,
  ts = 10;
const mine: { m: keyof typeof keys; h: string }[] = [];
function trade(g: Gateway, n: number) {
  for (const m of ['a', 'b', 'c'] as const)
    g.submit({
      t: 'SYNC',
      ts,
      maker: m,
      key: keys[m].publicKey,
      balance: '900000000000',
      shares0: '90000000000',
      shares1: '90000000000',
    });
  for (let i = 0; i < n; i++) {
    const m = (['a', 'b', 'c'] as const)[rnd(3)]!;
    ts += rnd(3);
    if (rnd(5) === 0 && mine.length) {
      const o = mine[rnd(mine.length)]!;
      g.submit({ t: 'CANCEL', ts, hash: o.h, sig: signCancel(keys[o.m], o.h) });
      continue;
    }
    const o = {
      marketId,
      maker: m,
      outcome: rnd(2),
      side: rnd(2),
      price: BigInt(400_000 + rnd(20) * 10_000),
      qty: BigInt(1 + rnd(30)) * 10_000_000n,
      maxFee: 100_000_000n,
      expiry: BigInt(ts + 20 + rnd(400)),
      nonce: nonce++,
    } as Order;
    g.submit({ t: 'ORDER', ts, signed: signOrder(domain, keys[m], o), tif: rnd(4) ? 'GTC' : 'IOC', postOnly: false });
    mine.push({ m, h: orderHash(domain, o, keys[m].publicKey) });
  }
}
const all = (g: Gateway) =>
  enc([g.engine.dump(), g.fills, g.journal.last, [...g.engine.bids, ...g.engine.asks].map((r) => [r.hash, r.rem])]);
const reopen = (c = cfg) => {
  const g = Gateway.open(file, c, { noFsync: true });
  g.journal.close();
  return g;
};

describe('saved state of an order book', () => {
  it('gives the same book, matches and journal position as the whole journal, also with newer entries after it', () => {
    let g = Gateway.open(file, cfg, { noFsync: true });
    for (let round = 0; round < 6; round++) {
      trade(g, 150);
      expect(g.checkpoint(1)).toBe(true);
      if (round % 2) trade(g, 60);
      const now = all(g);
      g.journal.close();
      const quick = reopen();
      expect(quick.skipped).toBeGreaterThan(0);
      expect(all(quick)).toBe(now);
      fs.renameSync(`${file}.state`, `${file}.aside`);
      const full = reopen();
      expect(full.skipped).toBe(0);
      expect(all(full)).toBe(now);
      fs.renameSync(`${file}.aside`, `${file}.state`);
      g = Gateway.open(file, cfg, { noFsync: true }); // goes on from the saved state
      expect(g.fills.length).toBeGreaterThan(10);
    }
    g.journal.close();
  });
  it('is ignored when damaged, made for other rules, or ahead of the journal', () => {
    const g = Gateway.open(file, cfg, { noFsync: true });
    trade(g, 80);
    const early = fs.readFileSync(file, 'utf8');
    trade(g, 80);
    g.checkpoint(1);
    const now = all(g),
      state = fs.readFileSync(`${file}.state`, 'utf8');
    g.journal.close();
    expect(reopen().skipped).toBeGreaterThan(0);
    fs.writeFileSync(`${file}.state`, state.replace(/"rem":"\$big:(\d)/, '"rem":"$big:9$1'));
    const x = reopen();
    expect([x.skipped, all(x)]).toEqual([0, now]);
    fs.writeFileSync(`${file}.state`, state);
    expect(reopen({ ...cfg, takerFeeBps: 100 }).skipped).toBe(0);
    fs.writeFileSync(file, early);
    expect(reopen().skipped).toBe(0);
  });
  it('does not hide a damaged journal: an old entry that was changed is still found', () => {
    const g = Gateway.open(file, cfg, { noFsync: true });
    trade(g, 50);
    g.checkpoint(1);
    g.journal.close();
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"tif":"GTC"', '"tif":"IOC"'));
    expect(() => reopen()).toThrow(JournalCorrupt);
  });
  it('saves only when enough is new', () => {
    const g = Gateway.open(file, cfg, { noFsync: true });
    expect(g.checkpoint(1)).toBe(false);
    trade(g, 20);
    expect(g.checkpoint(1000)).toBe(false);
    expect(g.checkpoint(5)).toBe(true);
    expect(g.checkpoint(1)).toBe(false);
    g.journal.close();
  });
});
