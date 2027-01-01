import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Harness, contractAccepts, KEYS, MARKET, NAMES, T0, CUT, DOMAIN } from './helpers.js';
import { Gateway, Journal, JournalCorrupt, replay, enc } from '../../src/clob/journal.js';
import { Engine, type Ev, type Effect } from '../../src/clob/engine.js';
import { signOrder, signCancel, type Order } from '../../src/clob/message.js';
import { createHash } from 'node:crypto';

type Act =
  | {
      k: 'order';
      u: number;
      outcome: 0 | 1;
      side: 0 | 1;
      price: number;
      qty: number;
      tif: 'GTC' | 'IOC' | 'FOK';
      post: boolean;
      ttl: number;
    }
  | { k: 'cancel'; u: number; pick: number }
  | { k: 'cancelAll'; u: number; n: number }
  | { k: 'sync'; u: number; bal: number; s0: number; s1: number }
  | { k: 'tick'; dt: number };
const act = fc.oneof(
  {
    weight: 12,
    arbitrary: fc.record({
      k: fc.constant('order' as const),
      u: fc.nat(3),
      outcome: fc.constantFrom<0 | 1>(0, 1),
      side: fc.constantFrom<0 | 1>(0, 1),
      price: fc.oneof(
        { weight: 9, arbitrary: fc.integer({ min: 480_000, max: 520_000 }) },
        { weight: 1, arbitrary: fc.integer({ min: 1, max: 999_999 }) },
      ),
      qty: fc.integer({ min: 1, max: 60 }),
      tif: fc.constantFrom<'GTC' | 'IOC' | 'FOK'>('GTC', 'GTC', 'GTC', 'GTC', 'IOC', 'FOK'),
      post: fc.integer({ min: 0, max: 9 }).map((x) => x === 0),
      ttl: fc.integer({ min: 30, max: 5000 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('cancel' as const), u: fc.nat(3), pick: fc.nat(1000) }) },
  {
    weight: 1,
    arbitrary: fc.record({ k: fc.constant('cancelAll' as const), u: fc.nat(3), n: fc.integer({ min: 0, max: 15 }) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('sync' as const),
      u: fc.nat(3),
      bal: fc.integer({ min: 0, max: 200_000 }),
      s0: fc.integer({ min: 0, max: 500 }),
      s1: fc.integer({ min: 0, max: 500 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('tick' as const), dt: fc.integer({ min: 0, max: 20 }) }) },
);

/** Runs actions against a Gateway (journaled); returns the events it produced so they can be replayed. */
function run(
  acts: Act[],
  file: string,
  check: (h: Harness, eff: Effect[], before: { bal: bigint; s0: bigint; s1: bigint }) => void,
) {
  const gw = Gateway.open(file, { domain: DOMAIN, marketId: MARKET, cutoff: CUT });
  const h = new Harness(false);
  (h as any).eng = gw.engine;
  (h as any).ev = (ev: Ev) => {
    const eff = gw.submit(ev);
    for (const e of eff) {
      h.log.push(e);
      if (e.e === 'FILL') h.fills.push(e.fill);
    }
    return eff;
  };
  for (const n of NAMES) h.sync(n, 200_000n, 500n, 500n);
  const hashes: string[] = [];
  let nonce = 1n;
  const tot = () => {
    let bal = 0n,
      s0 = 0n,
      s1 = 0n;
    for (const a of gw.engine.accts.values()) {
      bal += a.balance;
      s0 += a.shares[0];
      s1 += a.shares[1];
    }
    return { bal, s0, s1 };
  };
  for (const a of acts) {
    if (h.ts >= CUT - 1 && a.k !== 'tick') break;
    const before = tot();
    let eff: Effect[] = [];
    const u = NAMES[('u' in a ? a.u : 0) % 4]!;
    switch (a.k) {
      case 'order': {
        const r = h.order(u, a.outcome, a.side, BigInt(a.price), BigInt(a.qty), {
          nonce: nonce++,
          tif: a.tif,
          postOnly: a.post,
          expiry: BigInt(h.ts + a.ttl),
        });
        eff = r.eff;
        const acc = r.eff.find((e) => e.e === 'ACCEPTED');
        if (acc) hashes.push((acc as any).hash);
        break;
      }
      case 'cancel': {
        const hs = [...gw.engine.orders.keys()];
        const t = hs.length ? hs[a.pick % hs.length]! : '00'.repeat(32);
        eff = h.ev({ t: 'CANCEL', ts: h.ts, hash: t, sig: signCancel(KEYS[u]!, t) });
        break;
      }
      case 'cancelAll': {
        const m = createHash('sha256').update(`PMCANCELALL1|${MARKET}|${u}|${a.n}`).digest('hex');
        eff = h.ev({ t: 'CANCEL_ALL', ts: h.ts, maker: u, beforeNonce: String(a.n), sig: signCancel(KEYS[u]!, m) });
        break;
      }
      case 'sync': {
        eff = h.sync(u, BigInt(a.bal), BigInt(a.s0), BigInt(a.s1));
        break;
      }
      case 'tick': {
        h.ts = Math.min(h.ts + a.dt, CUT + 5);
        eff = h.ev({ t: 'TICK', ts: h.ts });
        break;
      }
    }
    check(h, eff, before);
  }
  gw.journal.close();
  return { gw, h, hashes };
}
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clob-')), 'journal.log');

describe('PROPERTY: a TICK that would change nothing can be left out', () => {
  it('one tick per second or only the needed ones: the same effects, book, accounts and duplicate list after every event', () => {
    let skipped = 0,
      kept = 0;
    fc.assert(
      fc.property(fc.array(act, { minLength: 60, maxLength: 150, size: 'max' }), (acts) => {
        const file = tmp();
        run(acts, file, () => {});
        const events = Journal.read(file).events;
        const cfg = { domain: DOMAIN, marketId: MARKET, cutoff: CUT };
        const all = new Engine(cfg),
          few = new Engine(cfg);
        const sigs = new Map<string, Ev>(); // the moment at which an EXPIRED order is forgotten may differ (it is refused as EXPIRED before that list is looked at); a live one must be on both lists
        const live = (e: Engine, ts: number) => [...e.seen].filter(([, x]) => ts < x).map(([h]) => h);
        const same = (ts: number) => {
          expect([...few.orders.keys()], 'book').toEqual([...all.orders.keys()]);
          expect(live(few, ts), 'duplicate list').toEqual(live(all, ts));
          expect(enc([...few.accts]), 'accounts').toBe(enc([...all.accts]));
          expect(few.closed, 'closed').toBe(all.closed);
          expect([few.seq, few.fillSeq], 'counters').toEqual([all.seq, all.fillSeq]);
        };
        const tick = (ts: number) => {
          const a = all.apply({ t: 'TICK', ts });
          if (few.tickNeeded(ts)) {
            kept++;
            expect(enc(few.apply({ t: 'TICK', ts })), 'effects of a needed tick').toBe(enc(a));
          } else {
            skipped++;
            expect(a, 'effects of a skipped tick').toEqual([]);
          }
        };
        let t = 0;
        for (const ev of events) {
          for (let x = t ? t + 1 : ev.ts; x <= ev.ts; x++) {
            tick(x);
            same(x);
          }
          t = ev.ts;
          if (ev.t === 'TICK') continue;
          if (ev.t === 'ORDER') sigs.set(ev.signed.sig, ev);
          expect(enc(few.apply(ev)), 'effects of an event').toBe(enc(all.apply(ev)));
          same(t);
        }
        for (let x = t + 1; x <= t + 90; x++) {
          tick(x);
          same(x);
        }
        t += 90;
        for (const ev of sigs.values())
          expect(enc(few.apply({ ...ev, ts: t })), 'every order sent again').toBe(enc(all.apply({ ...ev, ts: t })));
        same(t);
        for (const x of [CUT, CUT + 61, CUT + 200])
          if (x > t) {
            tick(x);
            same(x);
            t = x;
          }
      }),
      { numRuns: 60 },
    );
    expect(skipped, 'skipped').toBeGreaterThan(1000);
    expect(kept, 'kept').toBeGreaterThan(50);
  }, 120_000);
});

describe('PROPERTY: engine invariants over random event streams', () => {
  let propFills = 0,
    propRests = 0,
    propCancels = 0;
  const reasonCount: Record<string, number> = {};
  it('fills respect both limits, accounts stay non-negative and covered, books never cross, conservation holds, and replay is identical', async () => {
    await fc.assert(
      fc.property(fc.array(act, { minLength: 60, maxLength: 150, size: 'max' }), (acts) => {
        const file = tmp();
        const filled = new Map<string, bigint>();
        const { gw } = run(acts, file, (h, eff, before) => {
          for (const e of eff) {
            if (e.e === 'REJECTED') reasonCount[e.reason] = (reasonCount[e.reason] ?? 0) + 1;
            if (e.e === 'RESTING') propRests++;
            if (e.e === 'CANCELLED') propCancels++;
          }
          for (const e of eff)
            if (e.e === 'FILL') {
              propFills++;
              expect(contractAccepts(e.fill)).toBeNull();
              for (const so of [e.fill.a, e.fill.b]) {
                const hh = createHash('sha256')
                  .update(JSON.stringify([so.sig]))
                  .digest('hex');
                filled.set(hh, (filled.get(hh) ?? 0n) + e.fill.qty);
                expect(filled.get(hh)!).toBeLessThanOrEqual(so.order.qty);
              }
            }
          const eng = h.eng;
          for (const [m, a] of eng.accts) {
            expect(a.balance).toBeGreaterThanOrEqual(0n);
            expect(a.shares[0]).toBeGreaterThanOrEqual(0n);
            expect(a.shares[1]).toBeGreaterThanOrEqual(0n);
            const av = eng.available(m);
            expect(av.cash).toBeGreaterThanOrEqual(0n);
            expect(av.sh[0]).toBeGreaterThanOrEqual(0n);
            expect(av.sh[1]).toBeGreaterThanOrEqual(0n);
          }
          const live = (r: { signed: { order: Order } }) => BigInt(eng.now) < r.signed.order.expiry;
          const bid = eng.bids.filter(live)[0],
            ask = eng.asks.filter(live)[0];
          if (bid && ask) expect(bid.uPrice).toBeLessThan(ask.uPrice);
          if (!eff.some((e) => e.e === 'FILL')) return;
          // conservation across a matching step: cash + yes-shares is invariant; yes and no supplies move together
          let bal = 0n,
            s0 = 0n,
            s1 = 0n;
          for (const a of eng.accts.values()) {
            bal += a.balance;
            s0 += a.shares[0];
            s1 += a.shares[1];
          }
          expect(bal + s0).toBe(before.bal + before.s0);
          expect(s0 - before.s0).toBe(s1 - before.s1);
        });
        // deterministic replay from the journal reproduces the identical state and the identical effects
        const { engine: re } = replay(file, { domain: DOMAIN, marketId: MARKET, cutoff: CUT });
        expect(re.stateHash()).toBe(gw.engine.stateHash());
        const evs = Journal.read(file).events;
        const e2 = new Engine({ domain: DOMAIN, marketId: MARKET, cutoff: CUT });
        const e3 = new Engine({ domain: DOMAIN, marketId: MARKET, cutoff: CUT });
        const a2 = evs.flatMap((ev) => e2.apply(ev)),
          a3 = evs.flatMap((ev) => e3.apply(ev));
        expect(enc(a2)).toBe(enc(a3));
      }),
      { numRuns: 120, seed: 20261220 },
    );
    // the generator must actually exercise matching, resting and cancelling, otherwise the invariants above prove nothing
    expect(propFills).toBeGreaterThan(200);
    expect(propRests).toBeGreaterThan(200);
    expect(propCancels).toBeGreaterThan(50);
    fs.writeFileSync(
      path.join(os.tmpdir(), 'clob-prop-coverage.json'),
      JSON.stringify({ propFills, propRests, propCancels }),
    );
  }, 120_000);
});

describe('journal: durability, tamper evidence, crash recovery', () => {
  const cfg = { domain: DOMAIN, marketId: MARKET, cutoff: CUT };
  const feed = (gw: Gateway) => {
    for (const n of NAMES)
      gw.submit({
        t: 'SYNC',
        ts: T0,
        maker: n,
        key: KEYS[n]!.publicKey,
        balance: '5000',
        shares0: '100',
        shares1: '100',
      });
    let nonce = 1n;
    const o = (m: string, outcome: 0 | 1, side: 0 | 1, price: bigint, qty: bigint) =>
      gw.submit({
        t: 'ORDER',
        ts: T0,
        signed: signOrder(DOMAIN, KEYS[m]!, {
          marketId: MARKET,
          maker: m,
          outcome,
          side,
          price,
          qty,
          expiry: BigInt(T0 + 9000),
          nonce: nonce++,
        }),
        tif: 'GTC',
        postOnly: false,
      });
    o('bob', 0, 1, 500_000n, 10n);
    o('alice', 0, 0, 600_000n, 4n);
    o('carol', 1, 0, 450_000n, 3n);
  };
  it('a restart rebuilds the identical state from the journal, and continues the chain', () => {
    const f = tmp();
    const g1 = Gateway.open(f, cfg);
    feed(g1);
    const h1 = g1.engine.stateHash();
    g1.journal.close();
    const g2 = Gateway.open(f, cfg);
    expect(g2.engine.stateHash()).toBe(h1);
    g2.submit({ t: 'TICK', ts: T0 + 1 });
    g2.journal.close();
    expect(Journal.read(f).events).toHaveLength(g2.journal.length);
  });
  it('a torn last line (crash mid-write) is dropped and every earlier event survives', () => {
    const f = tmp();
    const g = Gateway.open(f, cfg);
    feed(g);
    const good = g.engine.stateHash();
    const n = g.journal.length;
    g.journal.close();
    fs.appendFileSync(f, '999\tdeadbeef\tpartial-without-newline');
    expect(() => Journal.read(f)).toThrow(JournalCorrupt); // strict readers refuse it
    const g2 = Gateway.open(f, cfg);
    expect(g2.journal.length).toBe(n);
    expect(g2.engine.stateHash()).toBe(good);
  });
  it('tampering with, deleting or reordering a journal entry is detected', () => {
    const f = tmp();
    const g = Gateway.open(f, cfg);
    feed(g);
    g.journal.close();
    const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
    const edited = [...lines];
    edited[4] = edited[4]!.replace('"bob"', '"mallory"');
    fs.writeFileSync(f, edited.join('\n') + '\n');
    expect(() => Journal.read(f)).toThrow(JournalCorrupt);
    fs.writeFileSync(f, lines.filter((_, i) => i !== 4).join('\n') + '\n');
    expect(() => Journal.read(f)).toThrow(JournalCorrupt);
    const swapped = [...lines];
    [swapped[4], swapped[5]] = [swapped[5]!, swapped[4]!];
    fs.writeFileSync(f, swapped.join('\n') + '\n');
    expect(() => Journal.read(f)).toThrow(JournalCorrupt);
  });
  it('an event is journaled before it is applied (write-ahead)', () => {
    const f = tmp();
    const g = Gateway.open(f, cfg);
    feed(g);
    const n0 = g.journal.length;
    expect(() => g.submit({ t: 'TICK', ts: 1 })).toThrow(); // non-monotonic: rejected BEFORE journaling
    expect(g.journal.length).toBe(n0);
  });
});

describe('STRESS (functional): large order flow stays consistent', () => {
  it('20,000 random orders: invariants hold and the whole run replays to the same hash', () => {
    const f = tmp();
    const gw = Gateway.open(f, { domain: DOMAIN, marketId: MARKET, cutoff: CUT + 100_000 });
    for (const n of NAMES)
      gw.submit({
        t: 'SYNC',
        ts: T0,
        maker: n,
        key: KEYS[n]!.publicKey,
        balance: '100000000',
        shares0: '100000',
        shares1: '100000',
      });
    let s = 0x9e3779b9;
    const rnd = (m: number) => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % m;
    };
    let fills = 0;
    for (let i = 0; i < 20_000; i++) {
      const u = NAMES[rnd(4)]!;
      const mid = 500_000 + rnd(2000) - 1000;
      const eff = gw.submit({
        t: 'ORDER',
        ts: T0,
        signed: signOrder(DOMAIN, KEYS[u]!, {
          marketId: MARKET,
          maker: u,
          outcome: rnd(2) as 0 | 1,
          side: rnd(2) as 0 | 1,
          price: BigInt(mid + rnd(400) - 200),
          qty: BigInt(1 + rnd(50)),
          expiry: BigInt(T0 + 99_999),
          nonce: BigInt(i + 1),
        }),
        tif: rnd(5) === 0 ? 'IOC' : 'GTC',
        postOnly: false,
      });
      for (const e of eff)
        if (e.e === 'FILL') {
          fills++;
          expect(contractAccepts(e.fill)).toBeNull();
        }
    }
    gw.journal.close();
    expect(fills).toBeGreaterThan(1000);
    expect(replay(f, { domain: DOMAIN, marketId: MARKET, cutoff: CUT + 100_000 }).engine.stateHash()).toBe(
      gw.engine.stateHash(),
    );
  }, 300_000);
});
