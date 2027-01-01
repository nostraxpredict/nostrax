// Public web API of the beta. Everything money-related goes through the order service with the user's own signature; this layer only checks the login, limits request rates and formats answers. docs/BETA_API.md
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { decodeSubmit } from '../orderentry/http.js';
import { redact } from '../redact.js';
import { BetaApp, SIDES, TAKER_BPS, type Round } from './app.js';
import type { GameScore } from './events.js';
import { isEvent, type AnyMarket, type EventMarket, type Market } from './markets.js';
import { usernameProblem, type BetaDb, type BetaUser, type Period } from './db.js';
import type { TokenVerifier } from './auth.js';
import { bindOk, type Onboarder } from './onboard.js';
import { MOVES, Refused, type Funds, type Move } from './funds.js';
import type { LocalLogin } from './localLogin.js';
import type { Bot } from './bot.js';
import { createGzip } from 'node:zlib';
import type { receiptSigner } from '../check/receipt.js';
import type { RecordInfo } from '../check/check.js';
export interface HttpCfg {
  app: BetaApp;
  /** last known score of a game */
  score?: (e: EventMarket) => GameScore | null;
  db: BetaDb;
  auth: TokenVerifier;
  onboard: Onboarder;
  /** moves dollars between wallet and trading balance */
  funds?: Funds;
  /** only in a private copy on one's own computer */
  local?: LocalLogin;
  /** signs the receipts of orders */
  receipts?: ReturnType<typeof receiptSigner>;
  /** the market makers, one per market */
  bots: { market: string; address: string; bot?: Bot }[];
  port: number;
  host?: string;
  /** other web addresses that may use the API */
  origins: string[];
  webDir?: string;
  config: Record<string, unknown>;
  /** behind the hosting provider's proxy: trust its client address header */
  proxied?: boolean;
  maxNewPerDay: number;
  maxNewPerIpDay: number;
}
const U = 10_000_000n;
/** base units -> dollars or shares as a decimal string */
export const dec = (v: bigint | string): string => {
  let b = BigInt(v);
  const n = b < 0n;
  if (n) b = -b;
  const f = (b % U).toString().padStart(7, '0').replace(/0+$/, '');
  return `${n ? '-' : ''}${b / U}${f ? '.' + f : ''}`;
};
/** "25.5" -> base units; null = not an amount */
export const units = (v: unknown): bigint | null => {
  const x = typeof v === 'string' ? /^(\d{1,10})(?:\.(\d{1,7}))?$/.exec(v) : null;
  return x ? BigInt(x[1]!) * U + BigInt((x[2] ?? '').padEnd(7, '0')) : null;
};
/** one request */
interface Call {
  q: IncomingMessage;
  s: ServerResponse;
  url: URL;
  /** path */
  p: string;
  /** address of the visitor, for the request limits */
  ip: string;
}
/** `limit` of a list: a whole number from 1 to `max` */
const limitOf = (url: URL, usual: number, max: number) =>
  Math.min(max, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? usual)) || usual));
const sides = <T>(v: readonly [T, T] | null) => (v ? { YES: v[0], NO: v[1] } : null);
const big = (v: unknown) => BigInt(String(v).split('.')[0]!);
class Bad extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    m: string,
  ) {
    super(m);
  }
}
const HTTP: Record<string, number> = {
  UNAUTHENTICATED: 401,
  RATE_LIMITED: 429,
  BAD_REQUEST: 400,
  UNKNOWN_MARKET: 404,
  CONGESTED: 503,
  QUEUE_LIMIT: 503,
  HALTED: 503,
  SETTLEMENT_UNAVAILABLE: 503,
};
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
  '.map': 'application/json',
};
export class BetaHttp {
  readonly server: Server;
  private buckets = new Map<string, { t: number; ts: number }>();
  private fresh = new Map<string, number[]>();
  private streams = new Set<{ res: ServerResponse; user: string | null }>();
  private timers: NodeJS.Timeout[] = [];
  private bookDirty = new Set<string>();
  private cache = new Map<string, { at: number; v: unknown }>();
  constructor(private readonly c: HttpCfg) {
    this.server = createServer((q, s) => {
      this.handle(q, s).catch((e) => {
        if (e instanceof Bad) return this.json(s, e.status, { ok: false, code: e.code, message: e.message });
        console.error(redact(`http: ${String((e as Error).message ?? e)}`));
        if (!s.headersSent)
          this.json(s, 500, { ok: false, code: 'INTERNAL', message: 'something went wrong, please try again' });
        else s.end();
      });
    });
    this.server.requestTimeout = 30_000;
    c.app.svc.subscribe((e) => {
      if (e.type === 'book') this.bookDirty.add(e.marketId);
      else if (e.type === 'order')
        this.push(
          'order',
          {
            hash: e.hash,
            roundId: e.marketId,
            status: e.status,
            remaining: dec(e.rem),
            ...(e.reason ? { reason: e.reason } : {}),
          },
          e.accountId,
        );
      else if (e.type === 'fill')
        for (const a of new Set(e.accountIds))
          this.push(
            'fill',
            {
              fillId: e.fillId,
              roundId: e.marketId,
              state: e.state,
              shares: dec(e.qty),
              ...(e.reason ? { reason: e.reason } : {}),
            },
            a,
          );
    });
    c.app.on((e) =>
      this.push(
        e.type,
        e.type === 'round'
          ? { ...this.roundView(e.round), market: e.round.market.key }
          : e.type === 'trade'
            ? { ...e, qty: dec(e.qty) }
            : e,
      ),
    );
  }
  listen(): Promise<number> {
    this.timers.push(
      setInterval(() => {
        if (this.streams.size) this.push('price', this.prices());
      }, 500),
      setInterval(() => {
        for (const id of this.bookDirty) if (this.c.app.rounds.has(id)) this.push('book', this.book(id));
        this.bookDirty.clear();
      }, 200),
      setInterval(() => {
        for (const s of this.streams) s.res.write(': keep\n\n');
      }, 15_000),
    );
    return new Promise((ok) =>
      this.server.listen(this.c.port, this.c.host ?? '0.0.0.0', () =>
        ok((this.server.address() as { port: number }).port),
      ),
    );
  }
  close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    for (const s of this.streams) s.res.end();
    return new Promise((ok) => {
      this.server.closeAllConnections?.();
      this.server.close(() => ok());
    });
  }
  /** user = null: everybody; otherwise only that account's open pages */
  private push(event: string, data: unknown, user: string | null = null): void {
    const m = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const s of this.streams)
      if (user === null || s.user === user) {
        if (s.res.writableLength > 1_000_000) {
          s.res.destroy();
          continue;
        }
        s.res.write(m);
      }
  }
  private json(s: ServerResponse, st: number, b: unknown): void {
    const t = JSON.stringify(b, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    s.writeHead(st, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(t),
    });
    s.end(t);
  }
  private ip(q: IncomingMessage): string {
    const h = this.c.proxied ? q.headers['x-real-ip'] : undefined;
    return typeof h === 'string' && h ? h : (q.socket.remoteAddress ?? '?');
  }
  private take(k: string, rate: number, burst: number): void {
    const n = Date.now(),
      b = this.buckets.get(k) ?? { t: burst, ts: n };
    b.t = Math.min(burst, b.t + ((n - b.ts) / 1000) * rate);
    b.ts = n;
    if (this.buckets.size > 20_000) for (const [x, v] of this.buckets) if (n - v.ts > 60_000) this.buckets.delete(x);
    this.buckets.set(k, b);
    if (b.t < 1) throw new Bad(429, 'RATE_LIMITED', 'too many requests, please slow down');
    b.t -= 1;
  }
  private body(q: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((ok, no) => {
      let n = 0;
      const p: Buffer[] = [];
      q.on('data', (d: Buffer) => {
        n += d.length;
        if (n > 32_768) {
          no(new Bad(413, 'BAD_REQUEST', 'request too large'));
          q.destroy();
        } else p.push(d);
      });
      q.on('error', no);
      q.on('end', () => {
        try {
          const v = JSON.parse(Buffer.concat(p).toString('utf8') || '{}');
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0;
          ok(v);
        } catch {
          no(new Bad(400, 'BAD_REQUEST', 'the request is not valid JSON'));
        }
      });
    });
  }
  private token(q: IncomingMessage): string | null {
    const h = q.headers.authorization;
    return h?.startsWith('Bearer ') ? this.c.auth.userOf(h.slice(7).trim()) : null;
  }
  private login(q: IncomingMessage): string {
    const id = this.token(q);
    if (!id) throw new Bad(401, 'UNAUTHENTICATED', 'please log in again');
    return id;
  }
  private async user(q: IncomingMessage): Promise<BetaUser> {
    const u = await this.c.db.user(this.login(q));
    if (!u) throw new Bad(409, 'NO_USERNAME', 'choose a username first');
    return u;
  }
  private async cached<T>(k: string, ms: number, f: () => Promise<T>): Promise<T> {
    const h = this.cache.get(k);
    if (h && Date.now() - h.at < ms) return h.v as T;
    const v = await f();
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(k, { at: Date.now(), v });
    return v;
  }
  // ---- views
  private roundView(r: Round) {
    const a = this.c.app,
      t = a.now() / 1000;
    return {
      id: r.id,
      startS: r.startS,
      endS: r.endS,
      tradingClosesS: r.endS - a.closeLeadS,
      status: t < r.startS ? 'UPCOMING' : t < r.endS - a.closeLeadS ? 'LIVE' : t < r.endS ? 'CLOSING' : 'ENDED',
      startPrices: t >= r.startS && !isEvent(r.market) ? sides(a.startOf(r.market, r.startS)) : null,
    };
  }
  private book(id: string) {
    const b = this.c.app.svc.book(id, 10);
    if (!b.ok) return null;
    const f = (x: { price: string; qty: string }) => ({ price: Number(x.price) / 1e6, shares: dec(x.qty) });
    const bids = b.bids.map(f),
      asks = b.asks.map(f);
    const mid = bids[0] && asks[0] ? (bids[0].price + asks[0].price) / 2 : null;
    return {
      roundId: id,
      seq: b.seq,
      /** prices of the first side; the other side is 1 - price */
      bids,
      asks,
      chance: mid === null ? null : { YES: Math.round(mid * 1000) / 1000, NO: Math.round((1 - mid) * 1000) / 1000 },
    };
  }
  private price(m: Market) {
    const a = this.c.app,
      r = a.current(m),
      p = a.c.prices;
    return {
      roundId: r.id,
      prices: { YES: p.now(m.pair[0])?.price ?? null, NO: p.now(m.pair[1])?.price ?? null },
      live: p.usable(a.now(), 5000, 20_000, m.pair) && a.minuteAge(m) < 150,
      /** estimate until the oracle has published the end price */
      returns: sides(a.state(r)?.returns ?? null),
    };
  }
  private prices() {
    return {
      at: this.c.app.now(),
      markets: Object.fromEntries(this.c.app.c.markets.map((m) => [m.key, this.price(m)])),
    };
  }
  /** the list for the page: rounds first, then the sports and politics markets; `open` = new trades are possible */
  /** A game between tip-off and its result stays on the page: `playing` = started and not paid out yet, `recent` = started within the last day. */
  private stage(e: EventMarket): { playing: boolean; recent: boolean } {
    const { app } = this.c;
    const age = app.now() / 1000 - (e.gameStartS ?? e.cutoffS);
    if (e.group !== 'sports' || (e.inGame ? age < 0 : app.eventOpen(e))) return { playing: false, recent: false };
    const g = this.c.score?.(e) ?? null,
      over =
        !app.eventOpen(e) &&
        (!app.rounds.has(e.id) || !app.traded(e.id)) &&
        (!!g?.finished || age > (g ? 6 : 3) * 3600);
    return { playing: age < 86_400 && !over, recent: age < 86_400 };
  }
  private shown() {
    const a = this.c.app;
    const base = (m: AnyMarket) => ({ key: m.key, title: m.title, question: m.question, names: m.names, rule: m.rule });
    return [
      ...a.c.markets.map((m) => ({
        ...base(m),
        kind: 'rounds' as const,
        pair: m.pair,
        lengthS: m.lengthS,
        series: m.series,
        oracle: m.oracle,
        open: true,
      })),
      ...[...a.events.values()].map((e) => ({
        ...base(e),
        kind: 'event' as const,
        group: e.group,
        ...(e.league ? { league: e.league } : {}),
        id: e.id,
        open: a.eventOpen(e),
        ...this.stage(e),
        listed: a.rounds.has(e.id),
        ...(e.hot !== undefined ? { hot: e.hot } : {}),
        set: e.set,
        ...(e.line !== undefined ? { line: e.line } : {}),
        endS: e.cutoffS,
        ...(e.gameStartS ? { startsS: e.gameStartS } : {}),
      })),
    ];
  }
  private async event(e: EventMarket, info?: Awaited<ReturnType<BetaDb['eventInfo']>>) {
    const { app, db } = this.c,
      r = app.rounds.get(e.id),
      [all, chart] = await Promise.all([info ?? db.eventInfo([e.id]), app.eventChart(e.id)]),
      x = all.get(e.id),
      done = x?.status === 'PAID' || (!r && !!x?.payoutYes),
      open = app.eventOpen(e);
    const y = x?.payoutYes;
    return {
      ok: true,
      now: app.now(),
      market: e.key,
      event: {
        open,
        winner: y == null || !done ? null : y === 500_000 ? 'TIE' : y === 0 ? 'NO' : 'YES',
        ...(e.group === 'sports'
          ? {
              startsS: e.gameStartS,
              inGame: !!e.inGame,
              holdMs: app.svc.c.takerHoldMs?.(e.id) ?? 0,
              game: this.stage(e).recent ? (this.c.score?.(e) ?? null) : null,
              payoutFromS: e.rules.resolveNotBefore,
            }
          : {}),
      },
      price: { roundId: e.id, prices: { YES: null, NO: null }, live: true, returns: null },
      rounds: [
        {
          id: e.id,
          startS: e.listedS,
          endS: e.cutoffS,
          tradingClosesS: e.cutoffS - app.closeLeadS,
          status: open ? 'LIVE' : done ? 'ENDED' : 'CLOSING',
          startPrices: null,
          book: r ? this.book(e.id) : null,
        },
      ],
      chart,
      volume: dec(big(x?.volume ?? '0')),
      trades: app.lastTrades
        .filter((t) => t.market === e.key)
        .slice(-50)
        .reverse()
        .map((t) => ({ ...t, qty: dec(t.qty) })),
    };
  }
  /** everything the page shows of one market */
  private async one(key: string | null, info?: Awaited<ReturnType<BetaDb['eventInfo']>>): Promise<object> {
    const ev = [...this.c.app.events.values()].find((e) => e.key === key);
    if (ev) return this.event(ev, info);
    const { app, db } = this.c,
      mk = this.marketBy(key),
      cur = app.current(mk);
    return {
      ok: true,
      now: app.now(),
      market: mk.key,
      price: this.price(mk),
      rounds: Array.from({ length: 1 + BetaApp.ahead(mk) }, (_x, i) =>
        app.roundOf(mk, cur.startS + i * mk.lengthS),
      ).map((r) => ({ ...this.roundView(r), book: this.book(r.id) })),
      chart: app.charts.get(cur.id) ?? [],
      volume: dec(big(await this.cached(`v${cur.id}`, 2000, () => db.volume(cur.id)))),
      trades: app.lastTrades
        .filter((t) => t.market === mk.key)
        .slice(-50)
        .reverse()
        .map((t) => ({ ...t, qty: dec(t.qty) })),
    };
  }
  private marketOf(url: URL): Market {
    return this.marketBy(url.searchParams.get('market'));
  }
  private marketBy(k: string | null): Market {
    const m = k === null ? this.c.app.c.markets[0] : this.c.app.markets.get(k);
    if (!m) throw new Bad(404, 'NOT_FOUND', 'unknown market');
    return m;
  }
  /** the answer to an accepted order, with a signed receipt that says where it stands in the market's record */
  private answer(
    r: { hash: string; rem: string; fills: string[]; at?: { entry: number; entryHash: string } },
    roundId: string,
  ): object {
    const { at, ...x } = r,
      k = this.c.receipts,
      d = this.c.app.svc.c.domain;
    return {
      ...x,
      remaining: dec(r.rem),
      ...(at && k
        ? {
            receipt: k.sign({
              network: d.networkId,
              contract: d.contractId,
              roundId,
              orderHash: r.hash,
              ...at,
              fills: r.fills,
              at: this.c.app.now(),
            }),
          }
        : {}),
    };
  }
  private async record(id: string): Promise<RecordInfo> {
    const { app, db } = this.c,
      r = await db.recordOf(id);
    if (!r) throw new Bad(404, 'NOT_FOUND', 'unknown round');
    if (app.rounds.has(id))
      throw new Bad(409, 'NOT_FINISHED', 'The record is published when the market is finished and paid.');
    const d = app.svc.c.domain;
    return {
      roundId: id,
      title: app.marketOf(id)?.title ?? 'Market',
      startS: r.startS,
      endS: r.endS,
      softCloseS: Math.ceil(app.closeLeadS),
      takerFeeBps: TAKER_BPS,
      makerFeeBps: 0,
      networkId: d.networkId,
      contract: d.contractId,
      receiptKey: this.c.receipts?.publicKey ?? '',
      fills: r.fills,
    };
  }
  private recordFile(id: string): string | null {
    const f = path.join(this.c.app.c.journalDir, `${id}.jsonl`);
    return fs.existsSync(`${f}.gz`) ? `${f}.gz` : fs.existsSync(f) ? f : null;
  }
  private sendRecord(id: string, s: ServerResponse): void {
    const f = this.recordFile(id),
      gz = !!f?.endsWith('.gz');
    if (!f) throw new Bad(404, 'NOT_FOUND', 'The record of this market is no longer kept.');
    s.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-encoding': 'gzip',
      'cache-control': 'no-store',
    });
    const from = fs.createReadStream(f);
    from.on('error', () => s.destroy());
    if (gz) from.pipe(s);
    else from.pipe(createGzip()).pipe(s);
  }
  private keyOf(round: string): string {
    return this.c.app.marketOf(round)?.key ?? '';
  }
  private async me(u: BetaUser) {
    const { app, db } = this.c,
      a = await db.account(u.id),
      key = app.apiKey(`u${u.id}`);
    const base = { username: u.username, address: a?.address ?? null, ready: !!a?.ready && !!key };
    if (!a || !key) return base;
    const b = app.svc.balances(key),
      oo = app.svc.openOrders(key);
    if (!b.ok || !oo.ok) return base;
    const positions = [...app.rounds.values()]
      .map((r) => ({ r, p: app.position(r.id, a.address) }))
      .filter((x) => x.p.yes > 0n || x.p.no > 0n)
      .map(({ r, p }) => ({
        roundId: r.id,
        market: r.market.key,
        startS: r.startS,
        endS: r.endS,
        shares: { YES: dec(p.yes), NO: dec(p.no) },
        netPaid: dec(p.paid),
      }));
    const got = await db.bought(
      a.address,
      positions.map((x) => x.roundId),
    );
    return {
      ...base,
      balance: {
        available: dec(b.availableCash),
        confirmed: dec(b.confirmedCash),
        settling: dec(b.pendingCashDelta),
        inOrders: dec(b.reservedCash),
      },
      positions: positions.map((x) => ({
        ...x,
        avg: { YES: got.get(x.roundId)?.[0].held ?? null, NO: got.get(x.roundId)?.[1].held ?? null },
      })),
      orders: oo.orders.map((o) => ({
        hash: o.hash,
        roundId: o.marketId,
        market: this.keyOf(o.marketId),
        startS: app.rounds.get(o.marketId)?.startS ?? 0,
        outcome: SIDES[o.order.outcome],
        side: o.order.side === 0 ? 'BUY' : 'SELL',
        price: Number(o.order.price) / 1e6,
        shares: dec(o.order.qty),
        remaining: dec(o.rem),
      })),
    };
  }
  private async funds<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof Refused) throw new Bad(e.code === 'TOO_MANY' ? 429 : 409, e.code, e.message);
      console.error(redact(`funds: ${String((e as Error).message)}`).slice(0, 200));
      throw new Bad(
        503,
        'TRY_AGAIN',
        'the network has not answered; look at your balance in two minutes before you try again',
      );
    }
  }
  // ---- requests
  private async handle(q: IncomingMessage, s: ServerResponse): Promise<void> {
    const o = q.headers.origin;
    if (o && this.c.origins.includes(o)) {
      s.setHeader('access-control-allow-origin', o);
      s.setHeader('vary', 'origin');
      s.setHeader('access-control-allow-headers', 'authorization, content-type');
      s.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      s.setHeader('access-control-max-age', '600');
    }
    s.setHeader('x-content-type-options', 'nosniff');
    s.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    s.setHeader('x-frame-options', 'DENY');
    if (q.method === 'OPTIONS') {
      s.writeHead(204);
      s.end();
      return;
    }
    const url = new URL(q.url ?? '/', 'http://x'),
      p = url.pathname,
      method = q.method ?? 'GET',
      ip = this.ip(q);
    if (!p.startsWith('/api/')) return this.file(method, p, s);
    this.take(`ip:${ip}`, 30, 120);
    const call: Call = { q, s, url, p, ip };
    if (method === 'GET') return /^\/api\/(me|funds)(\/|$)/.test(p) ? this.getPrivate(call) : this.getPublic(call);
    if (method !== 'POST') throw new Bad(405, 'BAD_REQUEST', 'method not allowed');
    return this.post(call);
  }
  /** everything that can be read without a login */
  private async getPublic(call: Call): Promise<void> {
    const { q, s, url, p, ip } = call;
    const { app, db } = this.c;
    if (p === '/api/health')
      return this.json(s, app.svc.haltReason ? 503 : 200, {
        ok: !app.svc.haltReason,
        now: app.now(),
        pricesAgeMs: Math.min(1e9, app.c.prices.ageMs(app.now())),
        exchangeMinutesAgeS: Math.min(1e6, Math.round(app.minuteAge())),
        unsettled: app.disp.totalBacklog(),
        alarms: app.alarms.filter((x) => app.now() - x.at < 900_000).length,
        paused: app.svc.haltReason,
      });
    if (p === '/api/config')
      return this.json(s, 200, { ok: true, now: app.now(), ...this.c.config, markets: this.shown() });
    /* the cards of many markets with one question; thinner charts, no list of trades. A market that cannot be read is left out. */
    if (p === '/api/cards') {
      const keys = [...new Set((url.searchParams.get('markets') ?? '').split(','))]
        .filter((k) => /^[a-z0-9-]{2,40}$/.test(k))
        .slice(0, 60);
      const byKey = new Map([...app.events.values()].map((e) => [e.key, e])),
        ids = keys.flatMap((k) => byKey.get(k)?.id ?? []),
        info = ids.length ? await this.cached(`i${ids.join()}`, 1000, () => this.c.db.eventInfo(ids)) : undefined,
        got = await Promise.allSettled(keys.map((k) => this.one(k, info)));
      return this.json(s, 200, {
        ok: true,
        now: app.now(),
        cards: got.flatMap((r) => {
          if (r.status === 'rejected') return [];
          const { trades: _t, chart: all, ...x } = r.value as { trades: unknown; chart: unknown[]; market: string };
          /* the large cards show the first market of a question or game only */
          const e0 = byKey.get(x.market),
            chart = e0 && (e0.hot ?? 0) % 1 > 0.001 ? [] : all;
          const step = Math.ceil(chart.length / 150);
          return [
            {
              ...x,
              rounds: (x as unknown as { rounds: unknown[] }).rounds.slice(0, 1),
              chart: step > 1 ? chart.filter((_c, i) => i % step === 0 || i === chart.length - 1) : chart,
            },
          ];
        }),
      });
    }
    if (p === '/api/market') return this.json(s, 200, await this.one(url.searchParams.get('market')));
    if (p === '/api/rounds') {
      const l = limitOf(url, 24, 100),
        mk = this.marketOf(url),
        [y, no] = mk.pair;
      return this.json(s, 200, {
        ok: true,
        market: mk.key,
        rounds: await this.cached(`r${mk.key}${l}`, 2000, async () =>
          (await db.rounds(mk.series, l)).map((r) => ({
            id: r.round_id,
            startS: Number(r.start_s),
            endS: Number(r.end_s),
            status: r.status,
            winner:
              r.verdict.status === 'HOLD'
                ? null
                : r.verdict.status === 'TIE'
                  ? 'TIE'
                  : r.verdict.outcome === y
                    ? 'YES'
                    : 'NO',
            returns: { YES: r.returns[y] / 1e6, NO: r.returns[no] / 1e6 },
            volume: dec(big(r.volume)),
            proofHash: r.proof_hash,
            resultTx: r.result_tx,
            /** its record can be read and checked */
            recorded: !app.rounds.has(r.round_id) && this.recordFile(r.round_id) !== null,
          })),
        ),
      });
    }
    const pr = /^\/api\/rounds\/([0-9a-f]{64})\/proof$/.exec(p);
    if (pr) {
      const x = await db.loadProof(pr[1]!);
      if (!x) throw new Bad(404, 'NOT_FOUND', 'no result yet');
      const e = x as unknown as { kind?: string; payoutYes?: number };
      /* the owner does not name the data source of sports and politics; the full evidence stays in the database */
      return this.json(s, 200, {
        ok: true,
        proof: e.kind === 'EVENT' ? { kind: 'EVENT', decidedBy: 'operator', payoutYes: e.payoutYes } : x,
      });
    }
    /* the whole record of a finished market, for anybody who wants to check it (src/check/) */
    const rc = /^\/api\/rounds\/([0-9a-f]{64})\/record(\.jsonl)?$/.exec(p);
    if (rc) {
      this.take(`rec:${ip}`, 0.5, 20);
      const id = rc[1]!,
        info = await this.record(id);
      if (!rc[2]) return this.json(s, 200, { ok: true, record: info });
      return this.sendRecord(id, s);
    }
    const ch = /^\/api\/rounds\/([0-9a-f]{64})\/chart$/.exec(p);
    if (ch)
      return this.json(s, 200, {
        ok: true,
        chart: app.charts.get(ch[1]!) ?? (await this.cached(`c${ch[1]}`, 3000, () => app.chartOf(ch[1]!))),
      });
    if (p === '/api/leaderboard') {
      const per = (url.searchParams.get('period') ?? 'day') as Period;
      if (!['day', 'week', 'all'].includes(per)) throw new Bad(400, 'BAD_REQUEST', 'period must be day, week or all');
      const min = Number(this.c.config['leaderboardMinRounds'] ?? 10);
      return this.json(s, 200, {
        ok: true,
        period: per,
        minRounds: min,
        rows: await this.cached(`l${per}`, 5000, async () =>
          (await db.leaderboard(per, app.now() / 1000, min)).map((r) => ({
            ...r,
            pnl: dec(big(r.pnl)),
            traded: dec(big(r.traded)),
          })),
        ),
      });
    }
    if (p === '/api/bot')
      return this.json(s, 200, {
        ok: true,
        ...(await this.cached('bot', 5000, async () => {
          const f = async (since: number) => {
            const x = await db.scorecard(
              this.c.bots.map((b) => b.address),
              since,
            );
            return {
              rounds: x.rounds,
              pnl: dec(big(x.pnl)),
              traded: dec(big(x.traded)),
              bestRound: dec(big(x.bestRound)),
              worstRound: dec(big(x.worstRound)),
              platformFees: dec(big(x.platformFees)),
            };
          };
          return {
            accounts: this.c.bots.map((b) => ({
              market: b.market,
              address: b.address,
              status: b.bot?.status ?? null,
            })),
            today: await f(Math.floor(app.now() / 86_400_000) * 86_400),
            all: await f(0),
          };
        })),
      });
    if (p === '/api/stream') {
      if (this.streams.size >= 2000) throw new Bad(503, 'BUSY', 'too many viewers');
      let user: string | null = null;
      if (q.headers.authorization) {
        const u = await db.user(this.login(q));
        user = u ? `u${u.id}` : null;
      }
      const x = { res: s, user };
      s.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      s.write(`event: price\ndata: ${JSON.stringify(this.prices())}\n\n`);
      this.streams.add(x);
      s.on('close', () => this.streams.delete(x));
      return;
    }
    if (p === '/api/username') {
      const name = url.searchParams.get('name'),
        why = usernameProblem(name);
      return this.json(s, 200, {
        ok: true,
        free: !why && (await db.nameFree(name!)),
        ...(why ? { problem: why } : {}),
      });
    }
    throw new Bad(404, 'NOT_FOUND', 'unknown address');
  }
  /** what only the user may read: account, trades, results, money */
  private async getPrivate(call: Call): Promise<void> {
    const { q, s, url, p } = call;
    const { app, db } = this.c;
    if (p === '/api/me') {
      const id = this.login(q),
        u = await db.user(id);
      return this.json(s, 200, {
        ok: true,
        me: u ? await this.me(u) : { username: null, address: null, ready: false },
      });
    }
    if (p === '/api/funds') {
      const u = await this.user(q);
      this.take(`fr:${u.id}`, 0.5, 15);
      const a = await db.account(u.id);
      if (!a?.ready || !this.c.funds) throw new Bad(409, 'NOT_READY', 'finish the account setup first');
      const f = await this.funds(() => this.c.funds!.state(a));
      return this.json(s, 200, {
        ok: true,
        now: app.now(),
        wallet: dec(f.wallet),
        withdrawable: dec(f.free),
        request: f.request ? { amount: dec(f.request.amount), readyS: f.request.readyS } : null,
      });
    }
    if (p === '/api/me/profile') {
      const u = await this.user(q),
        a = await db.account(u.id),
        per = url.searchParams.get('period') ?? 'day',
        days = ({ day: 1, week: 7, month: 30, all: 0 } as Record<string, number>)[per];
      if (days === undefined) throw new Bad(400, 'BAD_REQUEST', 'period must be day, week, month or all');
      if (!a) throw new Bad(409, 'NOT_READY', 'the account is not ready yet');
      const now = app.now() / 1000,
        from = days ? now - days * 86_400 : 0,
        [t, line] = await Promise.all([db.totals(u.id, a.address), db.profitLine(a.address, from)]);
      return this.json(s, 200, {
        ok: true,
        joinedAt: t.joinedAt,
        pnl: dec(big(t.pnl)),
        biggestWin: dec(big(t.best)),
        rounds: t.rounds,
        traded: dec(big(t.traded)),
        period: per,
        fromS: Math.floor(from),
        line: line.map((x) => ({ t: x.t, pnl: dec(big(x.pnl)) })),
      });
    }
    if (p === '/api/me/trades' || p === '/api/me/results') {
      const u = await this.user(q),
        a = await db.account(u.id),
        l = limitOf(url, 50, 200);
      if (!a) return this.json(s, 200, { ok: true, rows: [] });
      if (p.endsWith('results')) {
        const rows = await db.results(a.address, l),
          got = await db.bought(
            a.address,
            rows.map((r) => r.round_id),
          );
        return this.json(s, 200, {
          ok: true,
          rows: rows.map((r) => ({
            bought: ((g) => ({
              YES: { shares: dec(g?.[0].shares ?? 0n), avg: g?.[0].avg ?? null },
              NO: { shares: dec(g?.[1].shares ?? 0n), avg: g?.[1].avg ?? null },
            }))(got.get(r.round_id)),
            roundId: r.round_id,
            market: this.keyOf(r.round_id),
            startS: Number(r.start_s),
            winner: r.payout_yes === 500000 ? 'TIE' : r.payout_yes === 0 ? 'NO' : 'YES',
            traded: dec(big(r.traded)),
            payout: dec(big(r.payout)),
            fee: dec(big(r.fee)),
            pnl: dec(big(r.pnl)),
          })),
        });
      }
      return this.json(s, 200, {
        ok: true,
        rows: (await db.trades(a.address, l)).map((r) => {
          const y = big(r.sh0),
            no = big(r.sh1),
            second = no !== 0n;
          const buy = second ? no > 0n : y > 0n;
          return {
            fillId: r.fill_id,
            roundId: r.round_id,
            market: this.keyOf(r.round_id),
            startS: Number(r.start_s),
            at: new Date(r.matched_at).getTime(),
            side: buy ? 'BUY' : 'SELL',
            outcome: second ? 'NO' : 'YES',
            shares: dec(second ? (no < 0n ? -no : no) : y < 0n ? -y : y),
            cash: dec(big(r.cash)),
            fee: dec(big(r.fee)),
            state: r.state,
            tx: r.tx,
            roundStatus: r.round_status,
          };
        }),
      });
    }
    throw new Bad(404, 'NOT_FOUND', 'unknown address');
  }
  /** everything that changes something; each part checks the login itself */
  private async post(call: Call): Promise<void> {
    const { q, s, p } = call;
    if (p === '/api/local/login' && this.c.local) {
      const t = this.c.local.token((await this.body(q))['secret']);
      if (!t) throw new Bad(400, 'BAD_REQUEST', 'secret must be 64 hex characters');
      return this.json(s, 200, { ok: true, ...t });
    }
    if (p === '/api/username') return this.chooseName(call);
    if (p === '/api/onboard/start' || p === '/api/onboard/sign') return this.setUpAccount(call);
    if (p === '/api/funds/start' || p === '/api/funds/sign') return this.moveMoney(call);
    if (p === '/api/orders' || p === '/api/orders/cancel') return this.order(call);
    throw new Bad(404, 'NOT_FOUND', 'unknown address');
  }
  /** sign-up with a username, or a new name for an existing user (once a day) */
  private async chooseName(call: Call): Promise<void> {
    const { q, s, ip } = call;
    const { db } = this.c;
    const id = this.login(q);
    this.take(`name:${id}`, 0.2, 10);
    const { username, change } = await this.body(q),
      why = usernameProblem(username);
    if (why) throw new Bad(400, 'BAD_USERNAME', why);
    const had = await db.user(id);
    if (had) {
      if (had.username === username) return this.json(s, 200, { ok: true, username: had.username });
      if (change !== true) throw new Bad(409, 'HAS_USERNAME', `your username is ${had.username}`);
      const done = await db.renameUser(id, username as string);
      if (done === 'TAKEN') throw new Bad(409, 'NAME_TAKEN', 'this username is taken');
      if (done === 'WAIT')
        throw new Bad(409, 'RENAMED_TODAY', 'You can change your username once a day. Please try again tomorrow.');
      return this.json(s, 200, { ok: true, username });
    }
    const day = Date.now() - 86_400_000,
      l = (this.fresh.get(ip) ?? []).filter((t) => t > day);
    if (l.length >= this.c.maxNewPerIpDay)
      throw new Bad(429, 'SIGNUP_LIMIT', 'too many new accounts from this connection today');
    const u = await db.createUser(id, username as string);
    if (!u) throw new Bad(409, 'NAME_TAKEN', 'this username is taken');
    l.push(Date.now());
    if (this.fresh.size > 50_000) this.fresh.clear();
    this.fresh.set(ip, l);
    return this.json(s, 200, { ok: true, username: u.username });
  }
  /** links the wallet and the trading key to the login, then creates and funds the Stellar account step by step */
  private async setUpAccount(call: Call): Promise<void> {
    const { q, s, p } = call;
    const { app, db } = this.c;
    const u = await this.user(q);
    this.take(`on:${u.id}`, 0.5, 12);
    const b = await this.body(q);
    let a = await db.account(u.id);
    if (p.endsWith('start')) {
      const { address, tradingKey, proof } = b;
      if (typeof address !== 'string' || typeof tradingKey !== 'string' || typeof proof !== 'string')
        throw new Bad(400, 'BAD_REQUEST', 'address, tradingKey and proof are required');
      if (a?.ready) {
        if (a.address !== address || a.tradingKey !== tradingKey)
          throw new Bad(409, 'OTHER_WALLET', 'this account already has another wallet or trading key');
        this.c.app.addUser(a);
        return this.json(s, 200, { ok: true, done: true });
      }
      if (!bindOk(db.network, this.login(q), address, tradingKey, proof))
        throw new Bad(400, 'BAD_SIGNATURE', 'the wallet signature is not valid');
      if (!a?.funded && (await db.fundedSince(24)) >= this.c.maxNewPerDay)
        throw new Bad(503, 'SIGNUP_LIMIT', 'the beta is full for today, please come back tomorrow');
      a = await db.bindAccount(u.id, address, tradingKey);
      if (!a) throw new Bad(409, 'WALLET_TAKEN', 'this wallet or trading key cannot be used for this account');
    }
    if (!a) throw new Bad(409, 'NO_WALLET', 'start with the wallet first');
    let st;
    try {
      const g = (b['signatures'] ?? {}) as Record<string, string>;
      st = p.endsWith('start') ? await this.c.onboard.next(a) : await this.c.onboard.sign(a, g);
    } catch (e) {
      console.error(redact(`onboard: ${String((e as Error).message)}`).slice(0, 200));
      throw new Bad(503, 'TRY_AGAIN', 'the account setup was interrupted, please try again');
    }
    if (st.done) {
      app.addUser((await db.account(u.id))!);
      await app.svc.syncAccount(`u${u.id}`);
    }
    return this.json(s, 200, { ok: true, ...st });
  }
  /** deposit and withdraw: the server prepares the transaction, the wallet of the user signs it */
  private async moveMoney(call: Call): Promise<void> {
    const { q, s, p } = call;
    const { app, db } = this.c;
    const u = await this.user(q);
    this.take(`fw:${u.id}`, 0.2, 10);
    const b = await this.body(q),
      a = await db.account(u.id);
    if (!a?.ready || !this.c.funds) throw new Bad(409, 'NOT_READY', 'finish the account setup first');
    if (p.endsWith('start')) {
      const move = b['move'] as Move;
      if (!MOVES.includes(move)) throw new Bad(400, 'BAD_REQUEST', 'move must be DEPOSIT, WITHDRAW, FINISH or CANCEL');
      const needs = move === 'DEPOSIT' || move === 'WITHDRAW',
        amount = needs ? units(b['amount']) : 0n;
      if (amount === null) throw new Bad(400, 'BAD_AMOUNT', 'enter an amount like 25 or 25.50');
      const r = await this.funds(() => this.c.funds!.start(a, move, amount));
      return this.json(s, 200, { ok: true, id: r.id, hash: r.hash, amount: dec(r.amount) });
    }
    if (typeof b['id'] !== 'string' || typeof b['signature'] !== 'string')
      throw new Bad(400, 'BAD_REQUEST', 'id and signature are required');
    const r = await this.funds(() => this.c.funds!.sign(a, b['id'] as string, b['signature'] as string));
    return this.json(s, 200, {
      ok: true,
      now: app.now(),
      move: r.move,
      amount: dec(r.amount),
      request: r.request ? { amount: dec(r.request.amount), readyS: r.request.readyS } : null,
    });
  }
  /** a signed order or a signed cancellation */
  private async order(call: Call): Promise<void> {
    const { q, s, p } = call;
    const { app } = this.c;
    const u = await this.user(q),
      key = app.apiKey(`u${u.id}`);
    if (!key) throw new Bad(409, 'NOT_READY', 'finish the account setup first');
    const b = await this.body(q);
    let r;
    if (p.endsWith('cancel')) {
      if (typeof b['roundId'] !== 'string' || typeof b['hash'] !== 'string' || typeof b['sig'] !== 'string')
        throw new Bad(400, 'BAD_REQUEST', 'roundId, hash and sig are required');
      r = await app.svc.cancel(key, { marketId: b['roundId'], hash: b['hash'], sig: b['sig'] });
    } else {
      let d;
      try {
        d = decodeSubmit({ clientOrderId: randomUUID(), ...b });
      } catch (e) {
        throw new Bad(400, 'BAD_REQUEST', (e as Error).message);
      }
      r = await app.svc.submit(key, d);
    }
    return this.json(
      s,
      r.ok ? 200 : (HTTP[r.code] ?? 422),
      r.ok && 'rem' in r ? this.answer(r as never, String((b['order'] as { marketId?: unknown }).marketId)) : r,
    );
  }
  /** the web page (single-page app: unknown paths get index.html) */
  private file(m: string, p: string, s: ServerResponse): void {
    const root = this.c.webDir && fs.existsSync(this.c.webDir) ? path.resolve(this.c.webDir) : null;
    if (!root || (m !== 'GET' && m !== 'HEAD')) throw new Bad(404, 'NOT_FOUND', 'not found');
    let f: string;
    try {
      f = path.resolve(root, '.' + decodeURIComponent(p));
    } catch {
      throw new Bad(400, 'BAD_REQUEST', 'bad address');
    }
    if (f !== root && !f.startsWith(root + path.sep)) throw new Bad(404, 'NOT_FOUND', 'not found');
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      if (path.extname(f)) throw new Bad(404, 'NOT_FOUND', 'not found');
      f = path.join(root, 'index.html');
      if (!fs.existsSync(f)) throw new Bad(404, 'NOT_FOUND', 'not found');
    }
    s.writeHead(200, {
      'content-type': TYPES[path.extname(f)] ?? 'application/octet-stream',
      'cache-control': /[.-][A-Za-z0-9_-]{8,}\.(js|css|woff2|png|svg|webp)$/.test(f)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    });
    if (m === 'HEAD') {
      s.end();
      return;
    }
    fs.createReadStream(f).pipe(s);
  }
}
