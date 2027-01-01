import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Harness, KEYS, MARKET, T0, CUT, DOMAIN } from './helpers.js';
import { Gateway, replay } from '../../src/clob/journal.js';
import { signOrder } from '../../src/clob/message.js';

// The duplicate list may only forget an order that can never trade again.
describe('list of accepted orders is bounded by order expiry', () => {
  it('keeps a live order (also a cancelled one) as DUPLICATE, forgets it after its expiry, and it still never trades', () => {
    const h = new Harness();
    const again = (signed: ReturnType<Harness['order']>['signed']) =>
      h.reasons(h.ev({ t: 'ORDER', ts: h.ts, signed, tif: 'GTC', postOnly: false }));
    const short = h.order('alice', 0, 0, 400_000n, 5n, { expiry: BigInt(T0 + 100) }),
      long = h.order('alice', 0, 0, 390_000n, 5n, { expiry: BigInt(T0 + 500) });
    const hash = [...h.eng.orders.keys()][0]!;
    h.cancel('alice', hash);
    expect(h.eng.orders.size).toBe(1);
    h.ts = T0 + 99;
    h.ev({ t: 'TICK', ts: h.ts });
    expect(h.eng.seen.size).toBe(2);
    expect(again(short.signed)).toEqual(['DUPLICATE']); // one second before expiry
    h.ts = T0 + 200;
    h.ev({ t: 'TICK', ts: h.ts });
    expect([...h.eng.seen.keys()]).not.toContain(hash);
    expect(h.eng.seen.size).toBe(1);
    expect(again(short.signed)).toEqual(['EXPIRED']);
    expect(again(long.signed)).toEqual(['DUPLICATE']);
    expect(h.eng.seen.size).toBe(1);
  });
  it('stays bounded under a long stream of short orders, and a journal replay reaches the identical state', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'seen-')), 'j.log');
    const cfg = { domain: DOMAIN, marketId: MARKET, cutoff: CUT };
    const g = Gateway.open(f, cfg, undefined, { noFsync: true });
    g.submit({
      t: 'SYNC',
      ts: T0,
      maker: 'alice',
      key: KEYS['alice']!.publicKey,
      balance: '100000000',
      shares0: '0',
      shares1: '0',
    });
    let max = 0;
    for (let i = 0; i < 900; i++) {
      const ts = T0 + i;
      g.submit({
        t: 'ORDER',
        ts,
        signed: signOrder(DOMAIN, KEYS['alice']!, {
          marketId: MARKET,
          maker: 'alice',
          outcome: 0,
          side: 0,
          price: 400_000n,
          qty: 5n,
          expiry: BigInt(ts + 30),
          nonce: BigInt(i + 1),
        }),
        tif: 'GTC',
        postOnly: false,
      });
      g.submit({ t: 'TICK', ts });
      max = Math.max(max, g.engine.seen.size);
    }
    expect(max).toBeGreaterThan(30);
    expect(max).toBeLessThanOrEqual(91);
    expect(g.engine.seq).toBe(900);
    const want = g.engine.stateHash(),
      keys = [...g.engine.seen.keys()];
    g.journal.close();
    const r = replay(f, cfg).engine;
    expect(r.stateHash()).toBe(want);
    expect([...r.seen.keys()]).toEqual(keys);
  });
});
