import { basis, estimate, exactPrice, meanClose, type Minute } from '../../src/oracle/window.js';
import { checkOracleProof, decideOracle, makeOracleProof, oraclePayoutYes } from '../../src/oracle/oracleBattle.js';
import { Marks } from '../../src/oracle/feeds.js';
import { buildChart } from '../../src/beta/prices.js';
import { Markets, market, botSeed } from '../../src/beta/markets.js';
import { ONE_USD, type Pair } from '../../src/oracle/coins.js';
import { roundId } from '../../src/oracle/series.js';
import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { DEFAULT_QUOTES as Q, fairYes, normCdf, openVariance, pastSigma, quotes, RelVol } from '../../src/beta/fair.js';
import { SecondBook } from '../../src/beta/prices.js';
import { TokenVerifier } from '../../src/beta/auth.js';
import { bindHash, bindOk, giftDue } from '../../src/beta/onboard.js';
import { usernameProblem } from '../../src/beta/db.js';
import { Rng } from '../../src/sim/prng.js';
describe('fair price', () => {
  it('is 50% without a lead, symmetric, and certain at the end', () => {
    expect(fairYes({ left: 200, lead: 0, known: 0 }, 1e-5).p).toBeCloseTo(0.5, 6);
    const a = fairYes({ left: 100, lead: 1e-4, known: 0 }, 1e-5).p,
      b = fairYes({ left: 100, lead: -1e-4, known: 0 }, 1e-5).p;
    expect(a + b).toBeCloseTo(1, 6);
    expect(a).toBeGreaterThan(0.8);
    expect(fairYes({ left: 0, lead: 1e-9, known: 60 }, 1e-5).p).toBe(1);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
  });
  it('open variance: a price move counts for the seconds after it, before the start only as far as the start average is fixed; no jumps', () => {
    expect(openVariance(300)).toBeCloseTo(100, 6);
    expect(openVariance(300.001)).toBeCloseTo(100, 1);
    expect(openVariance(600)).toBeCloseTo(200, 6);
    expect(openVariance(900)).toBeCloseTo(200, 6);
    expect(openVariance(0)).toBe(0);
    let last = Infinity;
    for (let t = 700; t >= 0; t -= 5) {
      const v = openVariance(t);
      expect(v).toBeLessThanOrEqual(last + 1e-9);
      last = v;
    }
  });
  it('matches simulated prices before and during the round: what is called 30% happens about 30% of the time', () => {
    const r = new Rng(7),
      n01 = () => Math.sqrt(-2 * Math.log(1 - r.next())) * Math.cos(2 * Math.PI * r.next()),
      sigma = 1e-5;
    const bins = Array.from({ length: 10 }, () => [0, 0, 0]);
    for (let k = 0; k < 4000; k++) {
      const x: number[] = [0];
      for (let i = 1; i <= 600; i++) x.push(x[i - 1]! + sigma * n01());
      const cum = [0];
      for (const v of x) cum.push(cum.at(-1)! + v);
      const avg = (a: number, b: number) => (cum[b]! - cum[a]!) / (b - a),
        win = avg(300, 600) > avg(0, 300) ? 1 : 0;
      for (const t of [120, 330, 420, 500]) {
        const now = x[t - 1]!,
          at = (e: number) =>
            t >= e
              ? avg(e - 300, e)
              : (Math.max(0, t - (e - 300)) * (t > e - 300 ? avg(e - 300, t) : 0) + now * Math.min(300, e - t)) / 300;
        const p = fairYes({ left: 600 - t, lead: at(600) - at(300), known: 0 }, sigma, { scale: 1, error: 0 }).p,
          b = bins[Math.min(9, Math.floor(p * 10))]!;
        b[0]!++;
        b[1]! += p;
        b[2]! += win;
      }
    }
    for (const [n, p, w] of bins) if (n! > 300) expect(Math.abs(p! / n! - w! / n!)).toBeLessThan(0.05);
  });
  it('volatility is learned from the movement and never zero', () => {
    const r = new Rng(3),
      v = new RelVol(300);
    let x = 0;
    for (let t = 0; t < 3000; t++) {
      x += (r.next() - 0.5) * 2e-5 * Math.sqrt(3);
      v.update(t, x);
    }
    expect(v.sigma).toBeGreaterThan(0.6e-5);
    expect(v.sigma).toBeLessThan(1.4e-5);
    // after a restart: learned from the stored closing prices, the same size as learned live
    const w = RelVol.from(
      (t) => (t % 7 === 0 ? undefined : 1 + 2e-5 * Math.sqrt(10) * (Math.floor(t / 10) % 2)),
      10_000,
    );
    expect(w.ready).toBe(true);
    expect(w.sigma).toBeGreaterThan(1e-5);
    expect(w.sigma).toBeLessThan(3e-5);
    expect(RelVol.from(() => undefined, 10_000).ready).toBe(false);
    const z = new RelVol();
    for (let t = 0; t < 100; t++) z.update(t, 0);
    expect(z.sigma).toBe(z.floor);
  });
});
describe('rounds of one hour and one day', () => {
  it('the five-minute formula is unchanged; a longer round only adds time in which every move counts fully; no jumps', () => {
    for (let t = 0; t <= 900; t += 7) expect(openVariance(t, 300)).toBe(openVariance(t));
    for (const L of [3600, 86_400]) {
      expect(openVariance(L, L)).toBeCloseTo(L - 200, 6);
      expect(openVariance(300.001, L)).toBeCloseTo(100, 1);
      expect(openVariance(L + 300, L)).toBeCloseTo(L - 100, 6);
      let last = Infinity;
      for (let t = L + 400; t >= 0; t -= L / 3600) {
        const v = openVariance(t, L);
        expect(v).toBeLessThanOrEqual(last + 1e-9);
        if (last !== Infinity) expect(last - v).toBeLessThan((L / 3600) * 1.01 + 1e-6);
        last = v;
      }
    }
  });
  it('one hour: what is called 30% happens about 30% of the time (made-up prices)', () => {
    const r = new Rng(21),
      g = () => Math.sqrt(-2 * Math.log(1 - r.next())) * Math.cos(2 * Math.PI * r.next()),
      sigma = 1e-5,
      bins = Array.from({ length: 10 }, () => [0, 0]);
    for (let k = 0; k < 3000; k++) {
      const cum = [0],
        x = [0];
      for (let i = 1; i <= 3900; i++) {
        x.push(x[i - 1]! + sigma * g());
        cum.push(cum[i - 1]! + x[i]!);
      }
      const avg = (a: number, b: number) => (cum[b]! - cum[a]!) / (b - a),
        start = avg(0, 300),
        win = avg(3600, 3900) > start ? 1 : 0;
      for (const t of [900, 2400, 3500, 3700]) {
        const left = 3900 - t,
          known = Math.max(0, 300 - left),
          est = left >= 300 ? x[t]! : (avg(3600, t) * known + x[t]! * left) / 300,
          p = fairYes({ left, lead: est - start, known, len: 3600 }, sigma, { scale: 1, error: 0 }).p,
          b = bins[Math.min(9, Math.floor(p * 10))]!;
        b[0]! += win;
        b[1]! += 1;
      }
    }
    for (const [i, b] of bins.entries())
      if (b[1]! > 300) expect(Math.abs(b[0]! / b[1]! - (i + 0.5) / 10)).toBeLessThan(0.07);
  });
  it('volatility from past prices: right size, the newest count most, unknown with too few', () => {
    const r = new Rng(5),
      g = () => Math.sqrt(-2 * Math.log(1 - r.next())) * Math.cos(2 * Math.PI * r.next());
    const walk = (n: number, s: number, x0 = 0) => {
      const o = [x0];
      for (let i = 1; i < n; i++) o.push(o[i - 1]! + s * Math.sqrt(300) * g());
      return o;
    };
    const a = walk(1000, 2e-5);
    expect(pastSigma(a.map(Math.exp), 300, 86_400)! / 2e-5).toBeGreaterThan(0.9);
    expect(pastSigma(a.map(Math.exp), 300, 86_400)! / 2e-5).toBeLessThan(1.1);
    const b = [...a, ...walk(200, 6e-5, a.at(-1))];
    expect(pastSigma(b.map(Math.exp), 300, 10_800)!).toBeGreaterThan(4.5e-5);
    expect(pastSigma([1, 2, 3], 300, 10_800)).toBeNull();
    expect(pastSigma(Array(100).fill(5), 300, 10_800)).toBe(6e-6);
  });
});
describe('quotes of the market maker', () => {
  const go = (p: number, pos = { yes: 0, no: 0, spent: 0 }, left = 200) =>
    quotes(p, 1e-4, 1e-5, { left, lead: 0, known: 0 }, pos, Q).quotes;
  it('buying both sides always costs less than the $1 they pay together', () => {
    for (const p of [0.05, 0.2, 0.5, 0.8, 0.95])
      for (const net of [-600, 0, 600]) {
        const q = go(p, { yes: Math.max(net, 0), no: Math.max(-net, 0), spent: 0 });
        const y = q.filter((x) => x.outcome === 0).map((x) => x.price),
          n = q.filter((x) => x.outcome === 1).map((x) => x.price);
        if (y.length && n.length) expect(Math.max(...y) + Math.max(...n)).toBeLessThan(0.99);
        for (const a of y) expect(a).toBeLessThan(p);
        for (const b of n) expect(b).toBeLessThan(1 - p);
      }
  });
  it('a one-sided position moves the prices so that the other side is cheaper to take', () => {
    const flat = go(0.5),
      long = go(0.5, { yes: 300, no: 0, spent: 150 });
    const best = (q: typeof flat, o: 0 | 1) => Math.max(...q.filter((x) => x.outcome === o).map((x) => x.price));
    expect(best(long, 0)).toBeLessThan(best(flat, 0));
    expect(best(long, 1)).toBeGreaterThanOrEqual(best(flat, 1));
  });
  it('whatever is filled, the loss of a round never exceeds the limit', () => {
    const r = new Rng(11);
    for (let k = 0; k < 400; k++) {
      let yes = 0,
        no = 0,
        spent = 0;
      for (let i = 0; i < 40; i++) {
        const q = go(0.05 + r.next() * 0.9, { yes, no, spent });
        const side = r.next() < 0.5 ? 0 : 1;
        for (const x of q)
          if (x.outcome === side || r.next() < 0.2) {
            if (x.outcome === 0) yes += x.shares;
            else no += x.shares;
            spent += x.price * x.shares;
          }
        expect(spent - Math.min(yes, no)).toBeLessThanOrEqual(Q.maxRoundLossUsd + 1e-6);
      }
    }
  });
  it('in a nearly decided round holders of both sides can still sell: at most 97 cents for the leader, and less than it is worth for the other', () => {
    for (const p of [0.02, 0.03, 0.05, 0.97, 0.98]) {
      const q = go(p),
        lead = p > 0.5 ? 0 : 1,
        price = (o: number) => Math.max(0, ...q.filter((x) => x.outcome === o).map((x) => x.price));
      expect(price(lead)).toBeGreaterThan(0.9);
      expect(price(lead)).toBeLessThanOrEqual(0.97);
      expect(price(1 - lead)).toBeGreaterThanOrEqual(0.005);
      expect(price(1 - lead)).toBeLessThan(Math.min(p, 1 - p));
    }
    const sure = go(0.999);
    expect(sure.length).toBe(3);
    expect(sure.every((x) => x.outcome === 0 && x.price <= 0.97)).toBe(true);
  });
  it('nothing is offered shortly before the end', () => expect(go(0.5, undefined, Q.stopS)).toEqual([]));
});
describe('live prices', () => {
  it('uses the last trade of each second and repeats it when nothing traded', () => {
    const two = ['BTC', 'SOL'] as const;
    const b = new SecondBook();
    const t0 = 1_800_000_000_000;
    b.trade('BTC', 10, t0 + 100, t0 + 150);
    b.trade('BTC', 11, t0 + 900, t0 + 950);
    b.trade('SOL', 5, t0 + 200, t0 + 250);
    b.roll(t0 + 1000);
    b.trade('BTC', 12, t0 + 3500, t0 + 3550);
    b.roll(t0 + 4000);
    const s = t0 / 1000;
    expect([0, 1, 2, 3].map((i) => b.close('BTC', s + i))).toEqual([11, 11, 11, 12]);
    expect(b.close('SOL', s + 3)).toBe(5);
    expect(b.ageMs(t0 + 4000, two)).toBe(3750);
    expect(b.usable(t0 + 4000, 3000, 20_000, two)).toBe(true);
    expect(b.usable(t0 + 7000)).toBe(false);
    b.trade('BTC', 12, t0 + 3500, t0 + 20_000);
    expect(b.usable(t0 + 21_000)).toBe(false);
    b.trade('BTC', 12, t0 + 3500, t0 + 3550);
    b.trade('BTC', NaN, t0 + 4100, t0 + 4100);
    expect(b.now('BTC')!.price).toBe(12);
  });
});
describe('login token', () => {
  const k = generateKeyPairSync('ec', { namedCurve: 'P-256' }),
    other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const e = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const tok = (b: object, key = k.privateKey, h: object = { alg: 'ES256', typ: 'JWT' }) => {
    const m = `${e(h)}.${e(b)}`;
    return `${m}.${sign('sha256', Buffer.from(m), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  const v = new TokenVerifier(
    [{ iss: 'privy.io', aud: 'app1', publicKey: k.publicKey.export({ type: 'spki', format: 'pem' }) as string }],
    undefined,
    () => 1000,
  );
  const ok = { iss: 'privy.io', aud: 'app1', sub: 'did:privy:x', iat: 900, exp: 2000 };
  it('a key that lost its line breaks still works; an unreadable key switches off only that login', () => {
    const pem = k.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    for (const p of [
      pem.replace(/\n/g, ''),
      pem.replace(/\n/g, ' '),
      pem.replace(/\n/g, '\\n'),
      `"${pem}"`,
      pem.replace(/\n/g, '\r\n'),
    ])
      expect(
        new TokenVerifier([{ iss: 'privy.io', aud: 'app1', publicKey: p }], undefined, () => 1000).userOf(tok(ok)),
      ).toBe('did:privy:x');
    const bad: string[] = [];
    const t = new TokenVerifier(
      [{ iss: 'privy.io', aud: 'app1', publicKey: 'junk' }],
      (i) => bad.push(i),
      () => 1000,
    );
    expect(bad).toEqual(['privy.io']);
    expect(t.userOf(tok(ok))).toBeNull();
  });
  it('accepts the published second key, and only for its own issuer and app', () => {
    const t = new TokenVerifier(
        [{ iss: 'privy.io', aud: 'app1', publicKey: k.publicKey.export({ type: 'spki', format: 'pem' }) as string }],
        undefined,
        () => 1000,
      ),
      x = tok(ok, other.privateKey);
    expect(t.userOf(x)).toBeNull();
    for (const bad of [null, {}, { keys: [] }, { keys: [{ kty: 'RSA' }, 5] }])
      expect(t.setPublished({ iss: 'privy.io', aud: 'app1' }, bad)).toBe(0);
    expect(
      t.setPublished({ iss: 'privy.io', aud: 'app1' }, { keys: [other.publicKey.export({ format: 'jwk' })] }),
    ).toBe(1);
    expect(t.userOf(x)).toBe('did:privy:x');
    expect(t.userOf(tok(ok))).toBe('did:privy:x');
    expect(t.userOf(tok({ ...ok, aud: 'app2' }, other.privateKey))).toBeNull();
    expect(t.userOf(tok({ ...ok, iss: 'evil' }, other.privateKey))).toBeNull();
  });
  it('accepts only a valid, unexpired token of our app', () => {
    expect(v.userOf(tok(ok))).toBe('did:privy:x');
    for (const b of [
      { ...ok, exp: 1000 },
      { ...ok, aud: 'app2' },
      { ...ok, iss: 'evil' },
      { ...ok, iat: 5000 },
      { ...ok, sub: '' },
      { ...ok, exp: undefined },
    ])
      expect(v.userOf(tok(b))).toBeNull();
    expect(v.userOf(tok(ok, other.privateKey))).toBeNull();
    expect(v.userOf(tok(ok, k.privateKey, { alg: 'none' }))).toBeNull();
    const [h, , s] = tok(ok).split('.');
    expect(v.userOf(`${h}.${e({ ...ok, sub: 'someone' })}.${s}`)).toBeNull();
    for (const x of ['', 'a.b', 'a.b.c', '....']) expect(v.userOf(x)).toBeNull();
  });
});
describe('wallet link and names', () => {
  it('test dollars: also for a wallet that already existed, but only once', () => {
    expect(giftDue(null, false)).toBe(true);
    expect(giftDue(0n, false)).toBe(true);
    expect(giftDue(0n, true)).toBe(false);
    expect(giftDue(5n, false)).toBe(false);
    expect(giftDue(5n, true)).toBe(false);
  });
  it('a wallet can only be linked with its own signature, for this login and this trading key', () => {
    const w = Keypair.random(),
      key = 'ab'.repeat(32);
    const sig = Buffer.from(w.sign(bindHash('testnet', 'u1', w.publicKey(), key))).toString('hex');
    expect(bindOk('testnet', 'u1', w.publicKey(), key, sig)).toBe(true);
    expect(bindOk('testnet', 'u2', w.publicKey(), key, sig)).toBe(false);
    expect(bindOk('testnet', 'u1', Keypair.random().publicKey(), key, sig)).toBe(false);
    expect(bindOk('testnet', 'u1', w.publicKey(), 'cd'.repeat(32), sig)).toBe(false);
    expect(bindOk('mainnet', 'u1', w.publicKey(), key, sig)).toBe(false);
    expect(bindOk('testnet', 'u1', 'nonsense', key, sig)).toBe(false);
  });
  it('usernames', () => {
    for (const n of ['eric', 'Sol_Fan_1', 'abc']) expect(usernameProblem(n)).toBeNull();
    for (const n of [
      'ab',
      'a b c',
      '<b>x</b>',
      'x'.repeat(21),
      'admin',
      'Nostrax',
      'nostrax_team',
      'Offi_cial',
      5,
      null,
    ])
      expect(usernameProblem(n)).not.toBeNull();
  });
});
describe('the number that decides a round', () => {
  const S = 1_800_000_000,
    mk = (t: number, p: number, q = 10, o: Record<string, [number, number]> = {}): Minute => ({
      t,
      ex: { BTC: { binance: [p * q, q], ...o }, SOL: { binance: [p * q, q], ...o } },
    });
  const set = (f: (t: number) => Minute, a = S - 900, b = S) => {
    const m = new Map<number, Minute>();
    for (let t = a; t < b; t += 60) m.set(t, f(t));
    return m;
  };
  it('all dollars divided by all coins of five minutes; busy exchanges and minutes weigh more', () => {
    const m = set((t) => (t === S - 60 ? mk(t, 200, 40, { kraken: [250 * 20, 20] }) : mk(t, 100, 10)));
    expect(exactPrice(m, 'BTC', S)).toBeCloseTo((4 * 1000 + 8000 + 5000) / (40 + 40 + 20), 9);
  });
  it('no price while one of the five minutes is missing; an exchange far off is left out', () => {
    const m = set((t) => mk(t, 100, 10, { okx: [1000, 10], bad: [1300, 10] }));
    expect(exactPrice(m, 'BTC', S)).toBeCloseTo(100, 9);
    m.delete(S - 120);
    expect(exactPrice(m, 'BTC', S)).toBeNull();
  });
  it('the estimate becomes the exact number when the last minute is known, and corrects for the other exchanges', () => {
    const m = set((t) => mk(t, 101)),
      close = () => 100;
    const b = basis(m, 'BTC', close, S)!;
    expect(b).toBeCloseTo(1.01, 9);
    expect(estimate(m, 'BTC', S, S, 100, close, b)).toBeCloseTo(exactPrice(m, 'BTC', S)!, 9);
    /* two minutes fixed at 101, the running one and the rest at the new price */
    const n = new Map([...m].filter(([t]) => t < S - 180));
    expect(estimate(n, 'BTC', S, S - 180, 110, close, b)).toBeCloseTo((2 * 101 + 3 * 110 * 1.01) / 5, 6);
  });
  it('a busy running minute weighs as much as it really trades', () => {
    const m = set((t) => mk(t, 100), S - 900, S - 60),
      close = () => 110,
      part = { atS: S - 10, minute: mk(S - 60, 110, 50) };
    const plain = estimate(m, 'BTC', S, S - 5, 110, close, 1),
      better = estimate(m, 'BTC', S, S - 5, 110, close, 1, part);
    expect(plain).toBeCloseTo(102, 6);
    const last = (10 * 10) / 60;
    expect(better).toBeCloseTo((40 * 100 + (50 + last) * 110) / (40 + 50 + last), 6);
    expect(estimate(m, 'BTC', S, S - 20, 110, close, 1, part)).toBeCloseTo(102, 6);
    /* a report from the future or of another minute is not used */
    expect(estimate(m, 'BTC', S, S - 5, 110, close, 1, { atS: S - 10, minute: mk(S - 120, 500, 50) })).toBeCloseTo(
      102,
      6,
    );
  });
  it('never uses a minute that has not ended', () => {
    const m = set((t) => mk(t, t >= S - 120 ? 999 : 100));
    expect(estimate(m, 'BTC', S, S - 120, 100, () => 100, 1)).toBeCloseTo(100, 9);
  });
  it('unknown without finished minutes or without live seconds', () => {
    expect(basis(new Map(), 'BTC', () => 100, S)).toBeNull();
    expect(
      basis(
        set((t) => mk(t, 1)),
        'BTC',
        () => undefined,
        S,
      ),
    ).toBeNull();
    expect(meanClose((s) => (s % 2 ? 1 : undefined), 0, 60)).toBe(1);
  });
  it('chart: starts at zero change, ends exactly at the oracle result, keeps odds and the points shown live, empty without exchange minutes', () => {
    const m = set((t) => mk(t, 100), S - 900, S + 300),
      c = { BTC: new Map<number, number>(), SOL: new Map<number, number>() };
    for (let t = S - 900; t < S + 300; t++) {
      c.BTC.set(t, 100);
      c.SOL.set(t, 100);
    }
    const pair = ['BTC', 'SOL'] as const,
      off = { start: [100, 100] as const, end: [101, 99] as const };
    const x = buildChart(
      pair,
      S,
      S + 300,
      c,
      m,
      off,
      [{ t: S + 100, YES: 0, NO: 0, chance: 0.7 }],
      [{ t: S + 200, price: 0.4 }],
    );
    expect(x).toHaveLength(151);
    expect(x[0]!.YES).toBeCloseTo(0, 9);
    expect(x.at(-1)).toMatchObject({ t: S + 300, chance: 0.4 });
    expect(x.at(-1)!.YES).toBeCloseTo(0.01, 9);
    expect(x.at(-1)!.NO).toBeCloseTo(-0.01, 9);
    expect(x[0]!.chance).toBeNull();
    expect(x[50]!.chance).toBe(0.7);
    expect(buildChart(pair, S, S + 300, c, new Map(), off)).toEqual([]);
    const up = buildChart(['BTC', 'USD'], S, S + 300, { BTC: c.BTC }, m, { start: [100, 1], end: [101, 1] });
    expect(up).toHaveLength(151);
    expect(up.every((p) => p.NO === 0)).toBe(true);
    expect(up.at(-1)!.YES).toBeCloseTo(0.01, 9);
  });
});
describe('record of an oracle round', () => {
  const inp = (be: string, se: string) => ({
    startS: 300,
    endS: 600,
    oracle: { network: 'testnet' as const, contract: 'C1' },
    prices: { BTC: { start: '10000000000000000000', end: be }, SOL: { start: '10000000000000000', end: se } },
  });
  it('higher return wins, exact tie, missing price', () => {
    expect(decideOracle(inp('10000000000000000001', '10000000000000000')).outcome).toBe('BTC');
    expect(decideOracle(inp('9000000000000000000', '9000000000000001')).outcome).toBe('SOL');
    expect(decideOracle(inp('9000000000000000000', '9000000000000000')).status).toBe('TIE');
    expect(decideOracle({ ...inp('1', '1'), prices: { BTC: null, SOL: null } })).toMatchObject({
      status: 'HOLD',
      reasons: ['REFLECTOR_MISSING'],
    });
  });
  it('changed, foreign or made-up records are refused', () => {
    const p = makeOracleProof(inp('10100000000000000000', '10000000000000000'));
    expect(checkOracleProof(p, 300, 600, 'C1')).toEqual([]);
    expect(oraclePayoutYes(p)).toBe(1_000_000);
    expect(checkOracleProof(p, 300, 900, 'C1')).toContain('PROOF_OF_ANOTHER_ROUND');
    expect(checkOracleProof(p, 300, 600, 'C2')).toContain('ANOTHER_ORACLE');
    expect(
      checkOracleProof({ ...p, verdict: { status: 'CONFIRMED', outcome: 'SOL', reasons: [] } }, 300, 600, 'C1'),
    ).toContain('NOT_FROM_THE_PRICES');
  });
  it("up or down: the coin against a constant dollar; another market's record is refused", () => {
    const ud = (end: string) =>
      makeOracleProof({
        startS: 300,
        endS: 600,
        oracle: { network: 'testnet', contract: 'W1' },
        pair: ['BTC', 'USD'],
        prices: { BTC: { start: '10000000000000000000', end }, USD: { start: ONE_USD, end: ONE_USD } },
      });
    const up = ud('10000000000000000001'),
      down = ud('9999999999999999999'),
      same = ud('10000000000000000000');
    expect([up, down, same].map(oraclePayoutYes)).toEqual([1_000_000, 0, 500_000]);
    expect(down.verdict.outcome).toBe('USD');
    expect(checkOracleProof(up, 300, 600, 'W1', ['BTC', 'USD'])).toEqual([]);
    expect(checkOracleProof(up, 300, 600, 'W1', ['ETH', 'USD'])).toContain('ANOTHER_MARKET');
    expect(checkOracleProof(up, 300, 600, 'W1')).toContain('ANOTHER_MARKET');
  });
});
describe('markets', () => {
  const def = (key: string, series: number, pair: Pair) =>
    market({ key, series, firstStartS: 300, pair, oracle: 'C1' });
  it('texts follow from the pair; a round belongs to the market whose number is in its id', () => {
    const a = def('btc-sol', 1, ['BTC', 'SOL']),
      b = def('btc', 2, ['BTC', 'USD']),
      ms = new Markets([a, b]);
    expect(a.title).toBe('BTC vs SOL');
    expect(b).toMatchObject({ title: 'BTC Up or Down', names: ['Up', 'Down'] });
    const id = (s: number) => roundId(s, 600, 30, { slots: 2, lengthS: 300 });
    expect(ms.of(id(1))).toBe(a);
    expect(ms.of(id(2))).toBe(b);
    expect(ms.of(id(3))).toBeUndefined();
    expect(ms.of('ab'.repeat(32))).toBeUndefined();
  });
  it('the length of the rounds decides texts and storage; unknown lengths and crooked starts are refused', () => {
    const g = (lengthS: number, firstStartS = 1_798_588_800) =>
      market({ key: 'btc-x', series: 9, firstStartS, lengthS, pair: ['BTC', 'USD'], oracle: 'C1' });
    expect(g(300)).toMatchObject({ slots: 2, keep: false, voidAfterS: 3600 });
    expect(g(300).rule).toMatch(/for one hour/);
    expect(g(86_400)).toMatchObject({ slots: 3, keep: true, voidAfterS: 43_200 });
    expect(g(86_400).rule).toMatch(/12 hours/);
    expect(() => g(7200)).toThrow();
    expect(() => g(86_400, 1_798_588_800 + 3600)).toThrow();
    expect(() => g(3600, 1_798_588_800 + 300)).toThrow();
  });
  it('unusable definitions are refused', () => {
    expect(() => def('x', 1, ['BTC', 'BTC'])).toThrow();
    expect(() => def('btc', 1, ['USD', 'BTC'])).toThrow();
    expect(() => def('btc', 1, ['DOGE' as never, 'USD'])).toThrow();
    expect(() => new Markets([def('aa', 1, ['BTC', 'SOL']), def('bb', 1, ['ETH', 'SOL'])])).toThrow();
    expect(() => new Markets([])).toThrow();
  });
  it('every market maker has its own trading key; the first keeps the old one', () => {
    const s = '77'.repeat(32),
      k = ['btc-sol', 'btc', 'eth'].map((x) => botSeed(s, x));
    expect(k[0]).toBe(s);
    expect(new Set(k).size).toBe(3);
    expect(k.every((x) => /^[0-9a-f]{64}$/.test(x))).toBe(true);
  });
});
describe('prices of several coins', () => {
  it('a quiet coin only stops its own markets; the dollar never gets old', () => {
    const b = new SecondBook(),
      t = 1_800_000_000_000;
    b.trade('BTC', 100, t, t);
    b.trade('SOL', 1, t, t);
    expect(b.usable(t + 100, 3000, 20_000, ['BTC', 'SOL'])).toBe(true);
    expect(b.usable(t + 100, 3000, 20_000, ['ETH', 'USD'])).toBe(false);
    expect(b.usable(t + 100, 3000, 20_000, ['BTC', 'USD'])).toBe(true);
    expect(b.now('USD')!.price).toBe(1);
    b.trade('SOL', 1, t + 30_000, t + 30_000);
    expect(b.usable(t + 30_100, 3000, 20_000, ['BTC', 'USD'])).toBe(false);
  });
});
describe('published oracle prices', () => {
  it('asked once at a time, kept once published, never half', async () => {
    const P = ['BTC', 'SOL'] as const;
    let ready = false,
      calls = 0;
    const m = new Marks(async (c) => {
      calls++;
      return ready || c === 'BTC' ? '100000000000000' : null;
    });
    expect(await Promise.all([m.get(P, 300), m.get(P, 300)])).toEqual([null, null]);
    expect(calls).toBe(2);
    expect(m.value(P, 300)).toBeNull();
    ready = true;
    await m.get(P, 300);
    await m.get(P, 300);
    expect(calls).toBe(3);
    expect(m.value(P, 300)).toEqual([1, 1]);
    expect(await m.get(['BTC', 'USD'], 300)).toEqual([ONE_USD, ONE_USD]);
    expect(calls).toBe(3);
  });
});
