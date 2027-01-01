// The whole beta program against a real database and a SIMULATED chain: sign-up over the web API, trading with the bot, selling, result, payout, leaderboard, restart in the middle of a round.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { RegistryStore } from '../../src/registry/store.js';
import { PgLockStore } from '../../src/orderentry/locks.js';
import { BetaDb } from '../../src/beta/db.js';
import { BetaApp, type Round } from '../../src/beta/app.js';
import { EventDesk, candidates, type Group } from '../../src/beta/events.js';
import { listable, toCategory, toGame, type PolyMarket } from '../../src/provider/polymarket.js';
import type { ListedRules } from '../../src/market/listed.js';
import { ProviderCategory } from '../../src/provider/schemas.js';
import { Bot } from '../../src/beta/bot.js';
import { check } from '../../src/check/check.js';
import { receiptOk, receiptSeed, receiptSigner } from '../../src/check/receipt.js';
import { pack } from '../../src/beta/archive.js';
import { BetaHttp } from '../../src/beta/http.js';
import { TokenVerifier } from '../../src/beta/auth.js';
import { bindHash } from '../../src/beta/onboard.js';
import { SecondBook } from '../../src/beta/prices.js';
import { FakeChain } from '../orderentry/helpers.js';
import { DOMAIN } from '../clob/helpers.js';
import { keyFromSeed, signOrder, signCancel, type Order, type KeyPair } from '../../src/clob/message.js';
import { encodeOrder } from '../../src/orderentry/http.js';
import { maxPossibleFee } from '../../src/clob/fees.js';
import { ContractError } from '../../src/onchain/pm.js';
import type { Fill } from '../../src/clob/engine.js';
import type { RoundView } from '../../src/rounds/runner.js';
import { Marks } from '../../src/oracle/feeds.js';
import type { Minute } from '../../src/oracle/window.js';
import type { Feed } from '../../src/oracle/coins.js';
import { market, type Market } from '../../src/beta/markets.js';
import { roundId, slotOf } from '../../src/oracle/series.js';
type Prices = Record<Feed, number>;
const BS = market({ key: 'btc-sol', series: 1, firstStartS: 1_798_300_800, pair: ['BTC', 'SOL'], oracle: 'CORACLE' }),
  UP = market({ key: 'btc', series: 2, firstStartS: 1_798_300_800, pair: ['BTC', 'USD'], oracle: 'CUPDOWN' });
const url = process.env['TEST_DATABASE_URL']!,
  U = 10_000_000n;
const domain = { ...DOMAIN, tag: 'PMORDER3' as const };
const wait = async (f: () => boolean | Promise<boolean>, what: string, ms = 8000) => {
  const t = Date.now();
  while (!(await f())) {
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const lengthOf = (id: string) => (({ 4: 3600, 6: 86_400 }) as Record<number, number>)[slotOf(id)?.series ?? 0] ?? 300;
/** chain model: balances, shares, rounds; refuses overdrafts and trades after the end like the contract */
class World extends FakeChain {
  off = 0;
  rounds = new Map<
    string,
    { st: 'ACTIVE' | 'RESOLVED' | 'VOID'; yes: number; endS: number; locked: bigint; paid: bigint }
  >();
  used = new Set<string>();
  hold = false;
  prices: Prices = { BTC: 100_000, ETH: 4_000, SOL: 100 };
  startP: Prices = { BTC: 100_000, ETH: 4_000, SOL: 100 };
  book = new SecondBook();
  minutes = new Map<number, Minute>();
  /** published oracle prices per mark */
  markP = new Map<number, Partial<Prices>>();
  silent = false;
  lie = false;
  payCalls = 0;
  name = 'sim';
  override takerBps = 200;
  now = () => Date.now() + this.off;
  s = () => Math.floor(this.now() / 1000);
  async settleBatch(_s: string, fills: Fill[]) {
    while (this.hold) await new Promise((r) => setTimeout(r, 10));
    const b = new Map(this.bal),
      h = new Map(this.sh);
    for (const f of fills) {
      if (this.used.has(f.fillId)) throw new ContractError(1, 'AlreadySettled', 'x');
      const id = f.a.order.marketId,
        end = this.listed.get(id)?.cutoff ?? Number(BigInt('0x' + id.slice(48))) + lengthOf(id);
      if (this.s() >= end) throw new ContractError(2, 'TradingClosed', 'x');
      const r = this.rounds.get(id) ?? { st: 'ACTIVE' as const, yes: 0, endS: end, locked: 0n, paid: 0n };
      this.rounds.set(id, r);
      this.apply(f);
      if (f.kind === 'MINT') r.locked += f.qty;
      else if (f.kind === 'MERGE') r.locked -= f.qty;
      if ([...this.bal.values(), ...this.sh.values()].some((v) => v < 0n)) {
        this.bal = b;
        this.sh = h;
        throw new ContractError(3, 'InsufficientBalance', 'x');
      }
    }
    for (const f of fills) this.used.add(f.fillId);
    return { txHash: 'ab'.repeat(32), result: null } as never;
  }
  /** sports and politics: rules sent with the first trade; the result comes with the result key, never before the allowed time */
  listed = new Map<string, ListedRules>();
  results: number[] = [];
  registerListed(id: string, x: ListedRules) {
    this.listed.set(id, x);
  }
  async resolve(v: { id: string; payoutYes: number }[]) {
    for (const x of v) {
      const q = this.rounds.get(x.id)!;
      expect(this.listed.has(x.id)).toBe(true);
      expect(this.s()).toBeGreaterThanOrEqual(this.listed.get(x.id)!.resolveNotBefore);
      if (q.st === 'ACTIVE') {
        q.st = 'RESOLVED';
        q.yes = x.payoutYes;
        this.results.push(x.payoutYes);
      }
    }
  }
  async fillUsed(i: string) {
    return this.used.has(i);
  }
  async readRounds(ids: string[]) {
    return new Map<string, RoundView>(
      ids
        .filter((i) => this.rounds.has(i))
        .map((i) => {
          const r = this.rounds.get(i)!;
          return [
            i,
            { status: r.st, locked: r.locked, paid: r.paid, ...(r.st === 'ACTIVE' ? {} : { payoutYes: r.yes }) },
          ];
        }),
    );
  }
  /** decides like contract v7.0: from the published prices, never before the end */
  async finalize(id: string) {
    const r = this.rounds.get(id)!;
    expect(r.st).toBe('ACTIVE');
    expect(this.s()).toBeGreaterThanOrEqual(r.endS);
    const a = this.priceAt(r.endS - lengthOf(id)),
      b = this.priceAt(r.endS);
    if (!a || !b) throw new ContractError(39, 'NoPrice', 'x');
    const pair = slotOf(id)!.series === 1 ? BS.pair : UP.pair,
      v = (p: Prices, i: 0 | 1) => (pair[i] === 'USD' ? 1 : p[pair[i] as Feed]);
    const x = v(b, 0) * v(a, 1),
      y = v(b, 1) * v(a, 0);
    r.st = 'RESOLVED';
    r.yes = x > y ? 1_000_000 : x < y ? 0 : 500_000;
    return { payoutYes: this.lie ? 1_000_000 - r.yes : r.yes, tx: 'cd'.repeat(32) };
  }
  async expire(id: string) {
    const r = this.rounds.get(id)!;
    expect(this.s()).toBeGreaterThanOrEqual(r.endS + 3600);
    r.st = 'VOID';
    r.yes = 500_000;
  }
  /** Reflector forgets after a day; the notebook keeps what was copied in time */
  forgetful = false;
  copies = new Set<string>();
  keepCalls = 0;
  async kept(_c: string, coin: Feed, t: number) {
    return this.copies.has(`${coin}${t}`);
  }
  async keep(_c: string, coin: Feed, t: number) {
    this.keepCalls++;
    if (!this.priceAt(t)) throw new ContractError(1, 'NoPrice', 'x');
    this.copies.add(`${coin}${t}`);
  }
  priceAt(at: number): Prices | null {
    return this.silent ||
      at + 30 > this.s() ||
      (this.forgetful && this.s() - at > 79_000 && !this.copies.has(`BTC${at}`))
      ? null
      : { ...this.startP, ...this.markP.get(at) };
  }
  marks = new Marks(async (c, at) => {
    const p = this.priceAt(at);
    return p ? String(BigInt(Math.round(p[c] * 1e6)) * 100_000_000n) : null;
  });
  async fetch(from: number, n: number) {
    return Array.from({ length: n }, (_, i) => this.minute(from + i * 60, this.prices));
  }
  private minute(t: number, p: Prices): Minute {
    return {
      t,
      ex: {
        BTC: { binance: [p.BTC * 10, 10] },
        ETH: { binance: [p.ETH * 100, 100] },
        SOL: { binance: [p.SOL * 1000, 1000] },
      },
    };
  }
  async payOut(id: string, us: string[]) {
    this.payCalls++;
    const r = this.rounds.get(id)!;
    for (const u of us) {
      const y = this.sh.get(`${id}|${u}|0`) ?? 0n,
        n = this.sh.get(`${id}|${u}|1`) ?? 0n;
      const a = (y * BigInt(r.yes) + n * BigInt(1_000_000 - r.yes)) / 1_000_000n;
      this.sh.delete(`${id}|${u}|0`);
      this.sh.delete(`${id}|${u}|1`);
      this.bal.set(u, (this.bal.get(u) ?? 0n) + a);
      r.paid += a;
    }
  }
  tick() {
    const n = this.now();
    this.book.trade('BTC', this.prices.BTC, n, n);
    this.book.trade('SOL', this.prices.SOL, n, n);
    this.book.trade('ETH', this.prices.ETH, n, n);
    this.book.roll(n);
    const m = Math.floor(n / 60_000) * 60;
    for (let t = m - 900; t < m; t += 60) if (!this.minutes.has(t)) this.minutes.set(t, this.minute(t, this.prices));
    for (const c of ['BTC', 'ETH', 'SOL'] as const)
      if (this.book.close(c, m - 1) === undefined || this.book.close(c, m - 300) === undefined)
        this.book.fill(c, new Map(Array.from({ length: 900 }, (_, i) => [m - 900 + i, this.prices[c]])));
  }
}
const jwtKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const e = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (sub: string) => {
  const m = `${e({ alg: 'ES256' })}.${e({ iss: 'privy.io', aud: 'app', sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${m}.${sign('sha256', Buffer.from(m), { key: jwtKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
};
const botKey = keyFromSeed('77'.repeat(32)),
  BOT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
let store: RegistryStore, db: BetaDb;
const open: (() => Promise<void>)[] = [];
async function boot(
  w: World,
  dir: string,
  markets: Market[] = [BS],
  mm: Market | (() => { round: Round; p: number } | null) = BS,
  prep?: (app: BetaApp) => Promise<void>,
) {
  const app = new BetaApp({
    pool: store.pool,
    db,
    domain,
    markets,
    submitters: ['s1', 's2'],
    transport: w as never,
    chain: w,
    journalDir: dir,
    locks: new PgLockStore(store.pool),
    prices: w.book,
    rounds: w,
    notebook: w,
    marks: w.marks,
    minutes: w,
    now: w.now,
    sleep: (ms) => onHold(ms),
  });
  for (let i = 0; i < 40; i++) {
    w.off -= 0;
    w.tick();
  }
  await prep?.(app);
  await app.start([{ id: 'market-maker', address: BOT, tradingKey: botKey.publicKey }], false);
  const bot = new Bot({
    app,
    market: mm,
    domain,
    accountId: 'market-maker',
    address: BOT,
    key: botKey,
    maxDayLossUsd: 1e9,
  });
  const http = new BetaHttp({
    app,
    db,
    score: (e) => scoreOf(e),
    auth: new TokenVerifier([
      { iss: 'privy.io', aud: 'app', publicKey: jwtKey.publicKey.export({ type: 'spki', format: 'pem' }) as string },
    ]),
    onboard: {
      next: async (a: { userId: number; address: string }) => {
        w.fund(a.address, 1000n * U);
        await db.setReady(a.userId);
        return { done: true };
      },
      sign: async () => ({ done: true }),
    } as never,
    receipts: RK,
    bots: [{ market: typeof mm === 'function' ? 'event' : mm.key, address: BOT, bot }],
    port: 0,
    host: '127.0.0.1',
    origins: ['https://ok.example'],
    config: { leaderboardMinRounds: 1 },
    maxNewPerDay: 100,
    maxNewPerIpDay: 5,
  });
  const port = await http.listen();
  const api = async (p: string, tok?: string, body?: unknown): Promise<any> => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, ...((await r.json()) as object) };
  };
  const stop = async () => {
    await http.close();
    w.hold = false;
    await app.stop();
  };
  open.push(stop);
  const warm = async () => {
    for (let i = 0; i < 4; i++) {
      bot.vol.update(w.s() - 40 + i * 10, Math.log(100_000 * (1 + i * 1e-5)) - (mm === BS ? Math.log(100) : 0));
    }
    w.tick();
    await bot.step();
    if (!bot.status.quoting)
      throw new Error(
        `bot does not quote: ${JSON.stringify({ ...bot.status, ...bot.stats, r: app.svc.stats.rejected, st: app.state(app.current()), m: [...app.rounds.keys()].length })}`,
      );
  };
  return {
    app,
    bot,
    http,
    api,
    stop: async () => {
      open.splice(open.indexOf(stop), 1);
      await stop();
    },
    warm,
  };
}
/** jumps to `at` seconds after the start of the round that is running now + k rounds */
const jump = (w: World, k: number, at: number) => {
  const cur = Math.floor(w.s() / 300) * 300;
  w.off += (cur + k * 300 + at) * 1000 - w.now();
  w.tick();
};
const RK = receiptSigner(receiptSeed('test'));
interface Person {
  tok: string;
  w: Keypair;
  k: KeyPair;
  n: bigint;
}
const person = (i: number): Person => ({
  tok: token(`did:privy:${i}`),
  w: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 100 + i)),
  k: keyFromSeed(Buffer.alloc(32, 150 + i).toString('hex')),
  n: 1n,
});
const join = async (api: any, p: Person, name: string, i: number) => {
  expect((await api('/api/username', p.tok, { username: name })).ok).toBe(true);
  const a = p.w.publicKey();
  const r = await api('/api/onboard/start', p.tok, {
    address: a,
    tradingKey: p.k.publicKey,
    proof: Buffer.from(p.w.sign(bindHash('testnet', `did:privy:${i}`, a, p.k.publicKey))).toString('hex'),
  });
  expect(r).toMatchObject({ ok: true, done: true });
};
const order = (p: Person, id: string, outcome: 0 | 1, side: 0 | 1, price: number, shares: number) => {
  const q = BigInt(shares) * U;
  const o: Order = {
    marketId: id,
    maker: p.w.publicKey(),
    outcome,
    side,
    price: BigInt(Math.round(price * 1e6)),
    qty: q,
    expiry: BigInt('0x' + id.slice(48)) + 300n,
    nonce: p.n++,
    maxFee: maxPossibleFee(200, q),
  };
  const s = signOrder(domain, p.k, o);
  return { order: encodeOrder(o), sig: s.sig, tif: 'IOC' };
};
let scoreOf: (e: any) => any = () => null;
/** what happens while an order is held during a game */
let onHold: (ms: number) => Promise<void> = async () => undefined;
let inGame: { max: number } | undefined;
describe('beta, whole program', () => {
  beforeAll(async () => {
    store = RegistryStore.connect(url);
    await store.migrate();
    db = new BetaDb(store.pool);
    await db.migrate();
  });
  const clean = async () => {
    await store.pool.query(
      'TRUNCATE beta_events, beta_results, beta_fills, beta_rounds, beta_accounts, beta_users, clob_fills CASCADE',
    );
    return fs.mkdtempSync(path.join(os.tmpdir(), 'beta-'));
  };
  afterEach(async () => {
    for (const s of open.splice(0)) await s();
  });
  it('sign up, buy both sides, sell, get paid, leaderboard; every cent is accounted for', async () => {
    const dir = await clean(),
      w = new World();
    jump(w, 1, 40);
    w.fund(BOT, 100_000n * U);
    const x = await boot(w, dir);
    const ann = person(1),
      bob = person(2);
    expect((await x.api('/api/me')).status).toBe(401);
    expect((await x.api('/api/me', 'junk')).status).toBe(401);
    expect((await x.api('/api/onboard/start', ann.tok, {})).code).toBe('NO_USERNAME');
    await join(x.api, ann, 'Ann', 1);
    await join(x.api, bob, 'Bob', 2);
    {
      const ids = (await db.readyWithoutTrades()).map((a) => a.userId);
      expect(ids).toHaveLength(2);
      await db.reopen(ids[0]!);
      expect(await db.account(ids[0]!)).toMatchObject({ ready: false, funded: false });
      await db.setFunded(ids[0]!);
      await db.clearFunded(ids[0]!);
      expect((await db.account(ids[0]!))!.funded).toBe(false);
      await db.setReady(ids[0]!);
      await db.clearFunded(ids[0]!);
      expect(await db.account(ids[0]!)).toMatchObject({ ready: true, funded: true });
    }
    expect((await x.api('/api/username', token('did:privy:9'), { username: 'aNN' })).code).toBe('NAME_TAKEN');
    {
      const ren = (t: string, username: string, change?: boolean) =>
        x.api('/api/username', t, { username, ...(change ? { change } : {}) });
      const zed = token('did:privy:77');
      expect((await ren(zed, 'Zed')).ok).toBe(true);
      expect((await ren(zed, 'Zed2')).code).toBe('HAS_USERNAME');
      expect((await ren(zed, 'ANN', true)).code).toBe('NAME_TAKEN');
      expect((await ren(zed, 'admin', true)).code).toBe('BAD_USERNAME');
      expect(await ren(zed, 'Zed_New', true)).toMatchObject({ ok: true, username: 'Zed_New' });
      expect((await x.api('/api/me', zed)).me.username).toBe('Zed_New');
      expect((await ren(zed, 'Zed_3', true)).code).toBe('RENAMED_TODAY');
      await store.pool.query("DELETE FROM beta_users WHERE auth_id='did:privy:77'");
    }
    const thief = token('did:privy:8');
    await x.api('/api/username', thief, { username: 'Thief' });
    expect(
      (
        await x.api('/api/onboard/start', thief, {
          address: ann.w.publicKey(),
          tradingKey: 'cd'.repeat(32),
          proof: '00'.repeat(64),
        })
      ).code,
    ).toBe('BAD_SIGNATURE');
    await x.warm();
    const m = await x.api('/api/market');
    const r = m.rounds[0];
    expect(r.status).toBe('LIVE');
    expect(r.book.bids.length).toBeGreaterThan(0);
    expect(r.book.asks.length).toBeGreaterThan(0);
    expect(m.rounds[1].book.bids.length).toBeGreaterThan(0);
    const ask = r.book.asks[0].price,
      bid = r.book.bids[0].price;
    expect(ask).toBeGreaterThan(bid);
    const b1 = await x.api('/api/orders', ann.tok, order(ann, r.id, 0, 0, ask, 50));
    expect(b1).toMatchObject({ ok: true, status: 'FILLED' });
    const b2 = await x.api('/api/orders', bob.tok, order(bob, r.id, 1, 0, 1 - bid, 40));
    expect(b2).toMatchObject({ ok: true, status: 'FILLED' });
    for (const [b, p] of [
      [b1, 0],
      [b2, 1],
    ] as const) {
      expect(b.receipt).toMatchObject({ roundId: r.id, orderHash: b.hash, fills: b.fills });
      expect(b.fills.length).toBeGreaterThan(0);
      expect(receiptOk(RK.publicKey, b.receipt)).toBe(true);
      expect(b.at).toBeUndefined();
      void p;
    }
    expect((await x.api(`/api/rounds/${r.id}/record`)).code).toBe('NOT_FINISHED');
    expect((await x.api(`/api/rounds/${r.id}/record.jsonl`)).code).toBe('NOT_FINISHED');
    expect((await x.api(`/api/rounds/${'ab'.repeat(32)}/record`)).status).toBe(404);
    const forged = order(ann, r.id, 0, 0, ask, 5);
    expect((await x.api('/api/orders', bob.tok, forged)).ok).toBe(false);
    expect((await x.api('/api/orders', ann.tok, { ...forged, order: { ...forged.order, qty: '990000000' } })).ok).toBe(
      false,
    );
    await x.bot.step();
    const now = (await x.api('/api/market')).rounds[0].book;
    const sold = await x.api('/api/orders', ann.tok, order(ann, r.id, 0, 1, now.bids[0].price, 20));
    expect(sold).toMatchObject({ ok: true, status: 'FILLED' });
    await wait(() => x.app.disp.totalBacklog() === 0, 'settled');
    await x.app.flush();
    const me = (await x.api('/api/me', ann.tok)).me;
    expect(me.positions).toEqual([
      expect.objectContaining({ roundId: r.id, market: 'btc-sol', shares: { YES: '30', NO: '0' } }),
    ]);
    expect(me.positions[0].avg.YES).toBeCloseTo(ask, 3);
    expect(me.positions[0].avg.NO).toBeNull();
    const tr = (await x.api('/api/me/trades', ann.tok)).rows;
    expect(tr.map((t: any) => t.side).sort()).toEqual(['BUY', 'SELL']);
    expect(tr.every((t: any) => t.state === 'SETTLED' && t.tx)).toBe(true);
    w.prices = { BTC: 100_300, ETH: 4_000, SOL: 100.1 };
    w.markP.set(r.endS, { ...w.prices });
    jump(w, 0, 285);
    x.app.stepRounds();
    await x.bot.step();
    expect((await x.api('/api/orders', ann.tok, order(ann, r.id, 0, 0, 0.9, 5))).code).toBe('SOFT_CLOSE');
    jump(w, 1, 10);
    x.app.stepRounds();
    await x.app.runner.tick();
    expect(w.rounds.get(r.id)!.st).toBe('ACTIVE');
    /* the oracle has not published yet */
    jump(w, 0, 35);
    x.app.stepRounds();
    await x.app.runner.tick();
    await x.app.runner.tick();
    await x.app.finish();
    await wait(async () => {
      await x.app.finish();
      return !x.app.rounds.has(r.id);
    }, 'round closed');
    {
      const pr = await x.api('/api/me/profile?period=day', ann.tok),
        rs = (await x.api('/api/me/results', ann.tok)).rows,
        tt = (await x.api('/api/me/trades', ann.tok)).rows;
      expect(pr).toMatchObject({ ok: true, rounds: 1, pnl: rs[0].pnl, biggestWin: rs[0].pnl });
      expect(Number(pr.traded)).toBeCloseTo(
        tt.reduce((z: number, t: any) => z + Math.abs(Number(t.cash)), 0),
        6,
      );
      expect(pr.joinedAt).toBeGreaterThan(1.7e12);
      expect(pr.line).toEqual([{ t: r.endS, pnl: rs[0].pnl }]);
      expect(rs[0].bought.YES.shares).toBe('50');
      expect(rs[0].bought.YES.avg).toBeCloseTo(ask, 3);
      expect(rs[0].bought.NO).toEqual({ shares: '0', avg: null });
      expect(rs[0].winner).toBe('YES');
      expect((await x.api('/api/me/profile?period=year', ann.tok)).status).toBe(400);
      expect((await x.api('/api/me/profile')).status).toBe(401);
      const line = await db.profitLine(ann.w.publicKey(), 0, 1);
      expect(line).toHaveLength(1);
      expect(
        (
          await db.totals(
            0 + (await store.pool.query("SELECT id FROM beta_users WHERE username='Bob'")).rows[0].id,
            bob.w.publicKey(),
          )
        ).best,
      ).toMatch(/^-/);
    }
    const st = await x.api('/api/leaderboard?period=all');
    expect(st.rows.map((q: any) => q.username)).toEqual(['Ann', 'Bob']);
    expect(Number(st.rows[0].pnl)).toBeGreaterThan(0);
    expect(Number(st.rows[1].pnl)).toBeLessThan(0); // the bot is not listed
    for (const p of [ann, bob]) {
      const a = p.w.publicKey(),
        m2 = (await x.api('/api/me', p.tok)).me,
        pnl = BigInt((await store.pool.query('SELECT pnl FROM beta_results WHERE address=$1', [a])).rows[0].pnl);
      expect(w.bal.get(a)! - 1000n * U).toBe(pnl);
      expect(m2.balance.available).toBe(m2.balance.confirmed);
      expect(BigInt(Math.round(Number(m2.balance.confirmed) * 1e7))).toBe(w.bal.get(a));
      expect(m2.positions).toEqual([]);
    }
    const total = [...w.bal.values()].reduce((a, b) => a + b, 0n),
      fees = BigInt((await store.pool.query('SELECT sum(fee) f FROM beta_results')).rows[0].f);
    expect(fees).toBeGreaterThan(0n);
    expect(total + fees).toBe(102_000n * U);
    expect((await store.pool.query('SELECT sum(pnl)+sum(fee) z FROM beta_results')).rows[0].z).toBe('0');
    /* anybody can now read the record and run the matching again; also after the journal was compressed */
    {
      const port = (x.http.server.address() as { port: number }).port,
        text = async () => (await fetch(`http://127.0.0.1:${port}/api/rounds/${r.id}/record.jsonl`)).text(),
        info = (await x.api(`/api/rounds/${r.id}/record`)).record;
      const record = await text(),
        go = (o = {}) =>
          check({
            info,
            record,
            receipts: [b1.receipt, b2.receipt, sold.receipt],
            tx: async () => ({ ok: true, body: record }),
            ...o,
          });
      const rep = await go();
      expect(rep.steps.filter((q) => !q.ok)).toEqual([]);
      expect(rep).toMatchObject({ ok: true, trades: info.fills.length, settled: info.fills.length, voided: 0 });
      expect(rep.trades).toBeGreaterThanOrEqual(3);
      expect(rep.steps).toHaveLength(5);
      expect((await go({ receipts: [{ ...b1.receipt, entry: b1.receipt.entry + 1 }] })).ok).toBe(false);
      expect((await go({ tx: async () => null })).ok).toBe(false);
      expect(await pack(path.join(dir, `${r.id}.jsonl`))).toBe(true);
      expect(await text()).toBe(record);
      expect(JSON.stringify(info)).not.toMatch(/Ann|Bob|did:privy/);
      expect(record).not.toMatch(/Ann|Bob|did:privy/);
    }
    const h = await x.api('/api/rounds');
    expect(h.rounds[0]).toMatchObject({ id: r.id, winner: 'YES', status: 'PAID', recorded: true });
    expect(h.rounds[0].resultTx).toBe('cd'.repeat(32));
    {
      const pf = (await x.api(`/api/rounds/${r.id}/proof`)).proof;
      expect(pf.hash).toBe(h.rounds[0].proofHash);
      expect(pf.input).toMatchObject({
        oracle: { contract: 'CORACLE' },
        prices: { BTC: { start: '10000000000000000000', end: '10030000000000000000' } },
      });
    }
    expect((await x.api('/api/bot')).all.rounds).toBe(1);
    expect(x.app.svc.checkInvariants()).toEqual([]);
    expect(x.app.svc.memoryTables()['fills']).toBe(0);
    expect(x.app.alarms).toEqual([]);
  });
  it('a crash in the middle of a round: positions, unsettled trades and the payout survive', async () => {
    const dir = await clean(),
      w = new World();
    jump(w, 1, 40);
    w.fund(BOT, 100_000n * U);
    let x = await boot(w, dir);
    const ann = person(3);
    await join(x.api, ann, 'Carl', 3);
    await x.warm();
    const r = (await x.api('/api/market')).rounds[0];
    expect((await x.api('/api/orders', ann.tok, order(ann, r.id, 1, 0, 1 - r.book.bids[0].price, 60))).status).toBe(
      'FILLED',
    );
    await wait(() => x.app.disp.totalBacklog() === 0, 'first settled');
    await x.stop();
    // a second trade is matched and written down, then the program dies before the network confirms it
    x = await boot(w, dir);
    await x.warm();
    expect((await x.api('/api/me', ann.tok)).me.positions[0].shares.NO).toBe('60');
    const b = (await x.api('/api/market')).rounds[0].book;
    w.hold = true;
    expect((await x.api('/api/orders', ann.tok, order(ann, r.id, 1, 0, 1 - b.bids[0].price, 10))).status).toBe(
      'FILLED',
    );
    await x.app.flush();
    await store.pool.query(`UPDATE clob_fills SET state='MATCHED' WHERE state<>'SETTLED'`);
    const dead = w.settleBatch;
    w.settleBatch = async () => new Promise(() => undefined);
    await x.http.close();
    (x.app.disp as any).stop();
    w.settleBatch = dead;
    open.length = 0;
    const w2 = Object.assign(new World(), {
      off: w.off,
      bal: new Map(w.bal),
      sh: new Map(w.sh),
      rounds: new Map([...w.rounds].map(([k, v]) => [k, { ...v }])),
      used: new Set(w.used),
      book: w.book,
      minutes: w.minutes,
    });
    x = await boot(w2, dir);
    await wait(() => x.app.disp.totalBacklog() === 0, 'recovered trade settled');
    await x.app.flush();
    await wait(async () => (await x.api('/api/me', ann.tok)).me.positions[0]?.shares.NO === '70', 'position');
    w2.prices = { BTC: 99_000, ETH: 4_000, SOL: 99.9 };
    w2.markP.set(r.endS, { ...w2.prices });
    jump(w2, 1, 40);
    x.app.stepRounds();
    await x.stop();
    // the round ended while the program was down
    x = await boot(w2, dir);
    await x.app.runner.tick();
    await x.app.runner.tick();
    await wait(async () => {
      await x.app.finish();
      return !x.app.rounds.has(r.id);
    }, 'closed after restart');
    const res = (await x.api('/api/me/results', ann.tok)).rows;
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ winner: 'NO', payout: '70' });
    expect(BigInt(Math.round(Number((await x.api('/api/me', ann.tok)).me.balance.confirmed) * 1e7))).toBe(
      w2.bal.get(ann.w.publicKey()),
    );
    expect(x.app.svc.checkInvariants()).toEqual([]);
  });
  it('oracle rounds: finished by a stranger, silent oracle for an hour, and a result that does not match', async () => {
    const dir = await clean(),
      w = new World();
    jump(w, 1, 40);
    w.fund(BOT, 100_000n * U);
    const x = await boot(w, dir),
      ann = person(6);
    await join(x.api, ann, 'Fay', 6);
    await x.warm();
    const buy = async () => {
      const r = (await x.api('/api/market')).rounds[0];
      expect((await x.api('/api/orders', ann.tok, order(ann, r.id, 0, 0, r.book.asks[0].price, 20))).status).toBe(
        'FILLED',
      );
      await wait(() => x.app.disp.totalBacklog() === 0, 'settled');
      await x.app.flush();
      return r;
    };
    const close = async (id: string) => {
      await x.app.runner.tick();
      await x.app.runner.tick();
      await x.app.finish();
      return !x.app.rounds.has(id);
    };
    const chainEqual = async () =>
      expect(BigInt(Math.round(Number((await x.api('/api/me', ann.tok)).me.balance.confirmed) * 1e7))).toBe(
        w.bal.get(ann.w.publicKey()),
      );
    const a = await buy();
    w.markP.set(a.endS, { BTC: 100_100, SOL: 100 });
    jump(w, 1, 40);
    x.app.stepRounds();
    await w.finalize(a.id);
    await wait(() => close(a.id), 'round finished by a stranger');
    expect((await x.api('/api/me/results', ann.tok)).rows[0]).toMatchObject({ winner: 'YES', payout: '20' });
    await chainEqual();
    await x.warm();
    const b = await buy();
    w.silent = true;
    jump(w, 1, 40);
    x.app.stepRounds();
    expect(await close(b.id)).toBe(false);
    expect(w.rounds.get(b.id)!.st).toBe('ACTIVE');
    jump(w, 11, 100);
    x.app.stepRounds();
    expect(w.rounds.get(b.id)!.st).toBe('ACTIVE');
    jump(w, 1, 40);
    x.app.stepRounds();
    await wait(() => close(b.id), 'closed 50/50 after an hour');
    expect(w.rounds.get(b.id)!.st).toBe('VOID');
    expect((await x.api('/api/me/results', ann.tok)).rows[0]).toMatchObject({ payout: '10' });
    await chainEqual();
    w.silent = false;
    w.minutes.clear();
    w.tick();
    await x.warm();
    const c = await buy();
    w.markP.set(c.endS, { BTC: 100_100, SOL: 100 });
    w.lie = true;
    jump(w, 1, 40);
    x.app.stepRounds();
    const n = x.app.alarms.length;
    await x.app.runner.tick();
    expect(x.app.alarms.slice(n).some((q) => /our calculation/.test(q.text))).toBe(true);
  });
  it('shares from another copy of the program: paid and closed by itself, also when somebody paid them before; balances equal the chain', async () => {
    for (const before of [false, true]) {
      const dir = await clean(),
        w = new World();
      jump(w, 1, 40);
      w.fund(BOT, 100_000n * U);
      const start = Math.floor(w.s() / 300) * 300,
        id = roundId(BS.series, start, 30, { slots: BS.slots, lengthS: BS.lengthS }),
        other = person(9).w.publicKey();
      w.giveShares(id, BOT, 0, 11n * U);
      w.giveShares(id, BOT, 1, 30n * U);
      w.giveShares(id, other, 0, 19n * U);
      w.rounds.set(id, { st: 'ACTIVE', yes: 0, endS: start + 300, locked: 30n * U, paid: 0n });
      const x = await boot(w, dir);
      expect(x.app.svc.holding(id)).toHaveLength(1);
      w.markP.set(start + 300, { BTC: 100_100, SOL: 100 });
      jump(w, 1, 35);
      x.app.stepRounds();
      await w.finalize(id);
      await x.app.finish();
      expect(w.payCalls).toBe(0);
      /* not in the first minute: the normal way comes first */
      jump(w, 0, 100);
      if (before) await w.payOut(id, [BOT, other]);
      const n = w.payCalls,
        had = w.bal.get(BOT)!;
      await wait(async () => {
        await x.app.finish();
        return !x.app.rounds.has(id);
      }, 'round closed');
      expect(w.payCalls - n).toBe(before ? 0 : 1);
      expect(w.bal.get(BOT)! - had).toBe(before ? 0n : 11n * U);
      expect(w.sh.get(`${id}|${BOT}|1`) ?? 0n).toBe(0n);
      if (!before) expect(w.sh.get(`${id}|${other}|0`)).toBe(19n * U);
      /* a stranger is not ours to find */
      expect(x.app.alarms.filter((q) => /cannot be closed/.test(q.text))).toHaveLength(0);
      const b = x.app.svc.balances(x.app.apiKey('market-maker')!);
      expect(b.ok && b.confirmedCash).toBe(String(w.bal.get(BOT)));
      await open.pop()!();
    }
  });
  it('two markets at the same time: up/down follows only its own coin, results, positions and history stay apart', async () => {
    const dir = await clean(),
      w = new World();
    jump(w, 1, 40);
    w.fund(BOT, 100_000n * U);
    const x = await boot(w, dir, [BS, UP], UP),
      ann = person(8);
    await join(x.api, ann, 'Hana', 8);
    await x.warm();
    expect((await x.api('/api/market?market=doge')).status).toBe(404);
    const m = await x.api('/api/market?market=btc'),
      r = m.rounds[0];
    expect(m.market).toBe('btc');
    expect(m.price.returns.NO).toBe(0);
    expect(m.price.prices).toEqual({ YES: 100_000, NO: 1 });
    expect(r.id).not.toBe((await x.api('/api/market')).rounds[0].id);
    expect(x.app.markets.of(r.id)).toBe(UP);
    const buy = async (o: 0 | 1, q: number) => {
      await x.bot.step();
      const b = (await x.api('/api/market?market=btc')).rounds[0].book;
      expect(
        (await x.api('/api/orders', ann.tok, order(ann, r.id, o, 0, o ? 1 - b.bids[0].price : b.asks[0].price, q)))
          .status,
      ).toBe('FILLED');
    };
    await buy(0, 30);
    await buy(1, 10);
    await wait(() => x.app.disp.totalBacklog() === 0, 'settled');
    await x.app.flush();
    expect((await x.api('/api/me', ann.tok)).me.positions).toEqual([
      expect.objectContaining({ roundId: r.id, market: 'btc', shares: { YES: '30', NO: '10' } }),
    ]);
    // SOL rises far more than BTC: "BTC vs SOL" goes to SOL, but "BTC up or down" is still up
    w.prices = { BTC: 100_050, ETH: 4_000, SOL: 110 };
    w.markP.set(r.endS, { ...w.prices });
    jump(w, 1, 40);
    x.app.stepRounds();
    await x.app.runner.tick();
    await x.app.runner.tick();
    await wait(async () => {
      await x.app.finish();
      return !x.app.rounds.has(r.id);
    }, 'up/down round closed');
    expect(w.rounds.get(r.id)!.yes).toBe(1_000_000);
    expect((await x.api('/api/me/results', ann.tok)).rows[0]).toMatchObject({
      market: 'btc',
      winner: 'YES',
      payout: '30',
    });
    expect((await x.api('/api/me/trades', ann.tok)).rows.every((t: any) => t.market === 'btc')).toBe(true);
    await (x.app as any).history();
    const up = (await x.api('/api/rounds?market=btc')).rounds,
      bs = (await x.api('/api/rounds')).rounds;
    expect(up.find((q: any) => q.id === r.id)).toMatchObject({ winner: 'YES', returns: { YES: 0.0005, NO: 0 } });
    expect(bs.find((q: any) => q.startS === r.startS)).toMatchObject({ winner: 'NO' });
    expect(bs.some((q: any) => q.id === r.id)).toBe(false);
    expect((await x.api(`/api/rounds/${r.id}/proof`)).proof.input).toMatchObject({
      oracle: { contract: 'CUPDOWN' },
      pair: ['BTC', 'USD'],
    });
    expect(BigInt(Math.round(Number((await x.api('/api/me', ann.tok)).me.balance.confirmed) * 1e7))).toBe(
      w.bal.get(ann.w.publicKey()),
    );
    expect(x.app.svc.checkInvariants()).toEqual([]);
    expect(x.app.alarms).toEqual([]);
  });
  it('rounds of one hour and one day: own texts and ends; the start price of the day is copied in time, the result follows from it, everything is paid', async () => {
    const dir = await clean(),
      w = new World();
    w.forgetful = true;
    const H = market({
        key: 'btc-1h',
        series: 4,
        firstStartS: 1_795_996_800,
        lengthS: 3600,
        pair: ['BTC', 'USD'],
        oracle: 'CUPDOWN',
      }),
      Dy = market({
        key: 'btc-1d',
        series: 6,
        firstStartS: 1_795_996_800,
        lengthS: 86_400,
        pair: ['BTC', 'USD'],
        oracle: 'CNOTE',
      });
    const to = (s: number) => {
      w.off += s * 1000 - w.now();
      w.tick();
    };
    const d0 = (Math.floor(w.s() / 86_400) + 1) * 86_400;
    to(d0 + 30 * 60);
    w.fund(BOT, 100_000n * U);
    const x = await boot(w, dir, [BS, H, Dy], Dy),
      ann = person(12);
    await join(x.api, ann, 'Longa', 12);
    const cfg = (await x.api('/api/config')).markets;
    expect(cfg.map((m: any) => m.lengthS)).toEqual([300, 3600, 86_400]);
    expect(cfg[2].rule).toMatch(/midnight to midnight UTC/);
    expect(cfg[0].rule).not.toMatch(/midnight/);
    const h = (await x.api('/api/market?market=btc-1h')).rounds,
      d = (await x.api('/api/market?market=btc-1d')).rounds;
    expect(h.map((r: any) => [r.startS, r.endS])).toEqual([
      [d0, d0 + 3600],
      [d0 + 3600, d0 + 7200],
    ]);
    expect(d.map((r: any) => [r.startS, r.endS])).toEqual([
      [d0, d0 + 86_400],
      [d0 + 86_400, d0 + 172_800],
    ]);
    await x.app.keepStarts();
    expect(w.copies.has(`BTC${d0}`)).toBe(true);
    expect(w.keepCalls).toBe(1);
    /* only the day needs it, and only once */
    await x.app.keepStarts();
    expect(w.keepCalls).toBe(1);
    const id = d[0].id,
      bet1 = (o: 0 | 1, p: number, q: number, y: string) => {
        const n: Order = {
          marketId: y,
          maker: ann.w.publicKey(),
          outcome: o,
          side: 0,
          price: BigInt(Math.round(p * 1e6)),
          qty: BigInt(q) * U,
          expiry: BigInt(w.s() + 600),
          nonce: ann.n++,
          maxFee: maxPossibleFee(200, BigInt(q) * U),
        };
        return x.api('/api/orders', ann.tok, {
          order: encodeOrder(n),
          sig: signOrder(domain, ann.k, n).sig,
          tif: 'IOC',
        });
      };
    for (let i = 0; i < 4; i++) x.bot.vol.update(w.s() - 40 + i * 10, Math.log(100_000 * (1 + i * 1e-5)));
    await x.bot.step();
    const b = (await x.api('/api/market?market=btc-1d')).rounds[0].book;
    expect(b.asks[0].price).toBeGreaterThan(b.bids[0].price);
    expect((await bet1(0, b.asks[0].price, 40, id)).status).toBe('FILLED');
    await wait(() => x.app.disp.totalBacklog() === 0, 'settled');
    await x.app.flush();
    // the server is restarted in the evening, when the oracle has already forgotten the start; the copy decides
    await x.stop();
    w.prices = { ...w.prices, BTC: 101_000 };
    to(d0 + 84_000);
    expect(w.priceAt(d0 - 86_400)).toBeNull();
    const y = await boot(w, dir, [BS, H, Dy], Dy);
    await (y.app as any).starting();
    expect((await y.api('/api/me', ann.tok)).me.positions).toEqual([
      expect.objectContaining({ roundId: id, market: 'btc-1d', endS: d0 + 86_400 }),
    ]);
    expect((await y.api('/api/market?market=btc-1d')).rounds[0].startPrices.YES).toBe(100_000);
    w.markP.set(d0 + 86_400, { ...w.prices });
    to(d0 + 86_400 + 40);
    y.app.stepRounds();
    await y.app.runner.tick();
    await y.app.runner.tick();
    await wait(async () => {
      await y.app.finish();
      return !y.app.rounds.has(id);
    }, 'day closed');
    expect(w.rounds.get(id)).toMatchObject({ st: 'RESOLVED', yes: 1_000_000 });
    expect((await y.api('/api/me/results', ann.tok)).rows[0]).toMatchObject({
      market: 'btc-1d',
      winner: 'YES',
      payout: '40',
    });
    const ch = (await y.api(`/api/rounds/${id}/chart`)).chart;
    expect(ch.at(-1)).toMatchObject({ t: d0 + 86_400 });
    expect(ch.at(-1).YES).toBeCloseTo(0.01, 9);
    expect(BigInt(Math.round(Number((await y.api('/api/me', ann.tok)).me.balance.confirmed) * 1e7))).toBe(
      w.bal.get(ann.w.publicKey()),
    );
    expect(y.app.svc.checkInvariants()).toEqual([]);
    expect(y.app.alarms).toEqual([]);
  });
  it('a start price that cannot be copied: tried again, then the alarm goes off', async () => {
    const dir = await clean(),
      w = new World(),
      Dy = market({
        key: 'btc-1d',
        series: 6,
        firstStartS: 1_795_996_800,
        lengthS: 86_400,
        pair: ['BTC', 'USD'],
        oracle: 'CNOTE',
      });
    const d0 = (Math.floor(w.s() / 86_400) + 1) * 86_400,
      to = (s: number) => {
        w.off += s * 1000 - w.now();
        w.tick();
      };
    to(d0 + 600);
    const x = await boot(w, dir, [BS, Dy], BS);
    w.silent = true;
    await x.app.keepStarts();
    expect(x.app.alarms).toEqual([]);
    to(d0 + 2000);
    await x.app.keepStarts();
    await x.app.keepStarts();
    expect(x.app.alarms).toHaveLength(1);
    w.silent = false;
    await x.app.keepStarts();
    expect(w.copies.has(`BTC${d0}`)).toBe(true);
    expect(w.keepCalls).toBe(4);
  });
  it('average price: sold shares leave at their average, buying again after selling everything starts fresh', async () => {
    const id = 'd'.repeat(64);
    await db.openRound(id, 300, 600);
    const f = (n: string, q: bigint, cash: bigint, fee: bigint) =>
      db.addFills([
        {
          fillId: `avg${n}`,
          address: 'GAVG',
          roundId: id,
          taker: true,
          kind: 'TRADE',
          qty: q < 0n ? -q : q,
          price: 1,
          cash,
          sh0: 0n,
          sh1: q,
          fee,
        },
      ]);
    const g = async () => (await db.bought('GAVG', [id])).get(id)![1];
    await f('1', 100n, -41n, 1n);
    await f('2', 100n, -61n, 1n);
    expect(await g()).toEqual({ shares: 200n, avg: 0.5, held: 0.5 });
    await f('3', -100n, 70n, 1n);
    expect((await g()).held).toBeCloseTo(0.5, 9);
    await f('4', -100n, 30n, 1n);
    expect((await g()).held).toBeNull();
    await f('5', 100n, -81n, 1n);
    expect((await g()).held).toBeCloseTo(0.8, 9);
    expect((await g()).avg).toBeCloseTo(0.6, 9);
    expect((await db.bought('GAVG', [id])).get(id)![0]).toEqual({ shares: 0n, avg: null, held: null });
    await store.pool.query('DELETE FROM beta_fills WHERE round_id=$1', [id]);
    await store.pool.query('DELETE FROM beta_rounds WHERE round_id=$1', [id]);
  });
  it('many old charts at once: a few are rebuilt, the others show the recorded points at once instead of waiting', async () => {
    const dir = await clean(),
      w = new World();
    jump(w, 1, 40);
    const x = await boot(w, dir),
      start = Math.floor(w.s() / 300) * 300,
      recorded = [{ t: 1, YES: 0.001, NO: 0, chance: null }];
    const ids = [2, 3, 4, 5, 6, 7].map((k) =>
      roundId(BS.series, start - k * 300, 30, { slots: BS.slots, lengthS: BS.lengthS }),
    );
    for (const [i, id] of ids.entries()) {
      await db.openRound(id, start - (i + 2) * 300, start - (i + 1) * 300);
      await db.saveChart(id, recorded);
    }
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (x.app.c as { closes?: unknown }).closes = async () => {
      await gate;
      return new Map();
    };
    const building = (x.app as unknown as { building: Map<string, unknown> }).building,
      slow = ids.slice(0, 4).map((id) => x.app.chartOf(id));
    await wait(() => building.size === 4, 'four rebuilds running');
    expect(await x.app.chartOf(ids[4]!)).toEqual(recorded);
    expect(building.size).toBe(4);
    const own = x.app.chartOf(ids[5]!, true); // the server's own rebuild right after a round is never refused
    await wait(() => building.size === 5, 'own rebuild running');
    release();
    await Promise.all([...slow, own]);
    expect(building.size).toBe(0);
  });
  it('chart of a round: stored once and read back; unknown rounds give an empty chart', async () => {
    const id = 'c'.repeat(64),
      pts = [
        { t: 1, YES: 0.001, NO: -0.002, chance: null },
        { t: 3, YES: 0.002, NO: 0, chance: 0.61 },
      ];
    const old = 'b'.repeat(64);
    await db.openRound(old, 300, 600);
    await db.saveChart(old, [{ t: 1, BTC: 0.5, SOL: 0.1, chance: null }]);
    expect(await db.chart(old)).toEqual([{ t: 1, YES: 0.5, NO: 0.1, chance: null }]);
    await store.pool.query('DELETE FROM beta_rounds WHERE round_id=$1', [old]);
    expect(await db.chart(id)).toEqual([]);
    await db.openRound(id, 300, 600);
    expect(await db.chart(id)).toEqual([]);
    await db.saveChart(id, pts);
    expect(await db.chart(id)).toEqual(pts);
    expect(await db.chartFinal(id)).toBe(false);
    await db.saveChart(id, pts.slice(1), true);
    expect(await db.chartFinal(id)).toBe(true);
    await db.saveChart(id, pts);
    expect(await db.chart(id)).toEqual(pts.slice(1));
    const f = (fillId: string, kind: string, price: number, sh0: bigint, sh1: bigint) => ({
      fillId,
      address: 'GX',
      roundId: id,
      taker: true,
      kind,
      qty: 10n,
      price,
      cash: -5n,
      sh0,
      sh1,
      fee: 0n,
    });
    await db.addFills([f('odds1', 'MINT', 400000, 0n, 10n)]);
    await db.addFills([f('odds2', 'TRADE', 300000, 0n, -10n)]);
    await db.addFills([f('odds3', 'TRADE', 650000, 10n, 0n)]);
    expect((await db.oddsTrades(id)).map((x) => x.price)).toEqual([0.4, 0.7, 0.65]);
    await store.pool.query('DELETE FROM beta_fills WHERE round_id=$1', [id]);
    await store.pool.query('DELETE FROM beta_rounds WHERE round_id=$1', [id]);
  });
  it('stale prices: the bot takes its offers away; resting orders of users can be cancelled only by their owner; other websites get no access', async () => {
    const dir = await clean(),
      w = new World();
    jump(w, 1, 60);
    w.fund(BOT, 100_000n * U);
    const x = await boot(w, dir);
    const ann = person(4),
      bob = person(5);
    await join(x.api, ann, 'Dana', 4);
    await join(x.api, bob, 'Evan', 5);
    await x.warm();
    expect(x.bot.status.quoting).toBe(true);
    const r = x.app.current();
    const lim = { ...order(ann, r.id, 0, 0, 0.2, 10), tif: 'GTC' };
    const o = await x.api('/api/orders', ann.tok, lim);
    expect(o).toMatchObject({ ok: true, status: 'RESTING' });
    const c = { roundId: r.id, hash: o.hash };
    expect((await x.api('/api/orders/cancel', bob.tok, { ...c, sig: signCancel(bob.k, o.hash) })).ok).toBe(false);
    expect((await x.api('/api/orders/cancel', ann.tok, { ...c, sig: signCancel(bob.k, o.hash) })).ok).toBe(false);
    expect((await x.api('/api/me', ann.tok)).me.orders).toHaveLength(1);
    expect((await x.api('/api/orders/cancel', ann.tok, { ...c, sig: signCancel(ann.k, o.hash) })).ok).toBe(true);
    w.minutes.clear();
    await x.bot.step();
    expect(x.bot.status).toMatchObject({ quoting: false, reason: 'no fresh prices' });
    w.tick();
    await x.bot.step();
    expect(x.bot.status.quoting).toBe(true);
    w.off += 5000;
    await x.bot.step();
    expect(x.bot.status).toMatchObject({ quoting: false, reason: 'no fresh prices' });
    const bk = (await x.api('/api/market')).rounds[0].book;
    expect([bk.bids.length, bk.asks.length]).toEqual([0, 0]);
    w.tick();
    await x.bot.step();
    expect(x.bot.status.quoting).toBe(true);
    x.bot.dayLoss(2e9);
    await x.bot.step();
    expect(x.bot.status).toMatchObject({ quoting: false, reason: 'daily loss limit reached' });
    const port = (x.http.server.address() as { port: number }).port;
    const f = async (origin: string) =>
      (await fetch(`http://127.0.0.1:${port}/api/config`, { headers: { origin } })).headers.get(
        'access-control-allow-origin',
      );
    expect(await f('https://ok.example')).toBe('https://ok.example');
    expect(await f('https://evil.example')).toBeNull();
    for (const p of ['/api/rounds/xyz/proof', '/api/nothing', '/../package.json'])
      expect((await x.api(p)).status).toBe(404);
  });
});
