// Live BTC, ETH and SOL prices from Binance (public market data, no key) and the running estimate of the current round. For display and the bot only: results come from the contract.
import { FEEDS, feedsOf, isFeed, type Coin, type Feed, type Pair } from '../oracle/coins.js';
import { basis, estimate, type Minutes } from '../oracle/window.js';
export const STREAM =
  'wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/ethusdt@aggTrade/solusdt@aggTrade';
export interface Tick {
  price: number;
  /** ms, our clock */
  at: number;
}
/** Per-second closing prices, the same quantity the result uses (last trade of each second; a second without a trade repeats the previous one). */
export class SecondBook {
  private last: Partial<Record<Feed, Tick>> = {};
  private closes: Record<Feed, Map<number, number>> = { BTC: new Map(), ETH: new Map(), SOL: new Map() };
  private upTo = 0;
  trade(c: Feed, price: number, tradeMs: number, nowMs: number): void {
    if (!(price > 0) || !Number.isFinite(price)) return;
    this.last[c] = { price, at: nowMs };
    this.closes[c].set(Math.floor(tradeMs / 1000), price);
  }
  /** carries the last price into seconds without a trade; keeps 15 minutes */
  roll(nowMs: number): void {
    const s = Math.floor(nowMs / 1000) - 1;
    if (this.upTo === 0 || s - this.upTo > 900) this.upTo = s - 1;
    for (let t = this.upTo + 1; t <= s; t++)
      for (const c of FEEDS)
        if (!this.closes[c].has(t)) {
          const p = this.closes[c].get(t - 1);
          if (p !== undefined) this.closes[c].set(t, p);
        }
    this.upTo = Math.max(this.upTo, s);
    for (const c of FEEDS)
      for (const t of this.closes[c].keys()) {
        if (t < s - 900) this.closes[c].delete(t);
        else break;
      }
  }
  /** past seconds loaded at the start of the program; live ones are never replaced */
  fill(c: Feed, past: Map<number, number>): void {
    const all = new Map([...past, ...this.closes[c]]);
    this.closes[c] = new Map([...all].sort((a, b) => a[0] - b[0]));
  }
  close(c: Coin, s: number): number | undefined {
    return c === 'USD' ? 1 : this.closes[c].get(s);
  }
  now(c: Coin): Tick | null {
    return c === 'USD' ? { price: 1, at: Infinity } : (this.last[c] ?? null);
  }
  ageMs(nowMs: number, coins: readonly Coin[] = FEEDS): number {
    return Math.max(
      ...feedsOf(coins).map((c) => {
        const l = this.last[c];
        return l ? nowMs - l.at : Infinity;
      }),
    );
  }
  /** All coins arrive on ONE connection: a trade of any of them proves that it works, and a coin without trades simply has not changed its price. Unusable when nothing arrives for `silentMs` or one of the asked coins is quiet for very long. */
  usable(nowMs: number, silentMs = 3000, quietMs = 20_000, coins: readonly Coin[] = FEEDS): boolean {
    return (
      Math.min(
        ...FEEDS.map((c) => {
          const l = this.last[c];
          return l ? nowMs - l.at : Infinity;
        }),
      ) <= silentMs && this.ageMs(nowMs, coins) <= quietMs
    );
  }
}
export class PriceFeed {
  readonly book = new SecondBook();
  private ws: WebSocket | null = null;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private listeners = new Set<() => void>();
  private openedAt = 0;
  reconnects = 0;
  constructor(
    private readonly url = STREAM,
    private readonly log: (s: string) => void = () => undefined,
  ) {}
  start(): void {
    this.connect();
    this.timer = setInterval(() => {
      const now = Date.now();
      this.book.roll(now);
      if (now - this.openedAt > 10_000 && !this.book.usable(now, 8_000, 30_000)) {
        this.log('price feed silent, reconnecting');
        this.connect();
      }
    }, 500);
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.ws?.close();
  }
  onTick(f: () => void): void {
    this.listeners.add(f);
  }
  private connect(): void {
    if (this.stopped) return;
    const old = this.ws;
    this.openedAt = Date.now();
    if (old) {
      this.reconnects++;
      try {
        old.close();
      } catch {
        /* already closed */
      }
    }
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      try {
        const d = (JSON.parse(String(e.data)) as { data?: { s?: string; p?: string; T?: number } }).data;
        const c = FEEDS.find((x) => d?.s === `${x}USDT`);
        if (!c || !d?.p || !d.T) return;
        this.book.trade(c, Number(d.p), d.T, Date.now());
        for (const f of this.listeners) f();
      } catch {
        /* one bad message is ignored */
      }
    };
    ws.onclose = () => {
      if (ws === this.ws && !this.stopped)
        setTimeout(() => {
          if (ws === this.ws) this.connect();
        }, 1000);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }
}
/** returns of both sides since the start, and the odds of the first one */
export interface ChartPoint {
  t: number;
  YES: number;
  NO: number;
  chance: number | null;
}
export interface OddsTrade {
  /** seconds */
  t: number;
  /** price of the first side, 0..1 */
  price: number;
}
/** Chart of a finished round. Points shown live are kept as they were; gaps are filled with the same estimate from past prices. The last point is the oracle's end price, so it IS the official result.
 *  Odds: the stored ones are kept; where none were stored, the price of the last real trade. Before the first trade there are none. Empty when the exchange minutes are missing. */
export function buildChart(
  pair: Pair,
  startS: number,
  endS: number,
  closes: Partial<Record<Feed, ReadonlyMap<number, number>>>,
  minutes: Minutes,
  official: { start: readonly [number, number]; end: readonly [number, number] },
  old: ChartPoint[] = [],
  trades: OddsTrade[] = [],
): ChartPoint[] {
  const closeOf =
    (c: Coin) =>
    (s: number): number | undefined =>
      isFeed(c) ? closes[c]?.get(s) : 1;
  const value = (i: 0 | 1, t: number): number | null => {
    if (t >= endS) return official.end[i];
    const c = pair[i],
      close = closeOf(c);
    const now = close(t - 1),
      b = basis(minutes, c, close, t);
    return now && b !== null ? estimate(minutes, c, endS, t, now, close, b) : null;
  };
  const out: ChartPoint[] = [];
  let k = 0,
    j = 0,
    traded: number | null = null;
  if (pair.some((c) => basis(minutes, c, closeOf(c), endS) === null)) return out;
  for (let t = startS; t <= endS; t += 2) {
    while (j < trades.length && trades[j]!.t <= t) traded = trades[j++]!.price;
    while (k + 1 < old.length && old[k + 1]!.t <= t) k++;
    const o = old[k],
      stored = o && Math.abs(o.t - t) <= 6 ? o.chance : null;
    if (stored !== null) traded = null;
    const chance = stored ?? traded;
    if (o && t < endS && Math.abs(o.t - t) <= 2) {
      out.push({ t, YES: o.YES, NO: o.NO, chance });
      continue;
    }
    const y = value(0, t),
      n = value(1, t);
    if (y && n) out.push({ t, YES: y / official.start[0] - 1, NO: n / official.start[1] - 1, chance });
  }
  return out;
}
