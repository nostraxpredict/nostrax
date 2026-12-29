// Live BTC and SOL prices from Binance (public market data, no key) and the running estimate of the current round. For display and the bot only: results come from src/oracle/battle.ts.
import { PAIR, type Coin } from '../oracle/battle.js'; import { WINDOW } from '../oracle/proof.js';
export const STREAM = 'wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/solusdt@aggTrade';
export interface Tick { price: number; /** ms, our clock */ at: number }
/** Per-second closing prices, the same quantity the result uses (last trade of each second; a second without a trade repeats the previous one). */
export class SecondBook {
  private last: Partial<Record<Coin, Tick>> = {}; private closes: Record<Coin, Map<number, number>> = { BTC: new Map(), SOL: new Map() }; private upTo = 0;
  trade(c: Coin, price: number, tradeMs: number, nowMs: number): void { if (!(price > 0) || !Number.isFinite(price)) return; this.last[c] = { price, at: nowMs }; this.closes[c].set(Math.floor(tradeMs / 1000), price); }
  /** carries the last price into seconds without a trade; keeps 15 minutes */
  roll(nowMs: number): void { const s = Math.floor(nowMs / 1000) - 1; if (this.upTo === 0 || s - this.upTo > 900) this.upTo = s - 1; for (let t = this.upTo + 1; t <= s; t++) for (const c of PAIR) if (!this.closes[c].has(t)) { const p = this.closes[c].get(t - 1); if (p !== undefined) this.closes[c].set(t, p); } this.upTo = Math.max(this.upTo, s); for (const c of PAIR) for (const t of this.closes[c].keys()) { if (t < s - 900) this.closes[c].delete(t); else break; } }
  close(c: Coin, s: number): number | undefined { return this.closes[c].get(s); }
  now(c: Coin): Tick | null { return this.last[c] ?? null; }
  ageMs(nowMs: number): number { return Math.max(...PAIR.map((c) => { const l = this.last[c]; return l ? nowMs - l.at : Infinity; })); }
  /** Both coins arrive on ONE connection: a trade of either proves that it works, and a coin without trades simply has not changed its price. Unusable when nothing arrives for `silentMs` or one coin is quiet for very long. */
  usable(nowMs: number, silentMs = 3000, quietMs = 20_000): boolean { return Math.min(...PAIR.map((c) => { const l = this.last[c]; return l ? nowMs - l.at : Infinity; })) <= silentMs && this.ageMs(nowMs) <= quietMs; }
  /** mean of the closes in [atS-60, min(atS, now)) and how many of the 60 seconds are known */
  average(c: Coin, atS: number): { mean: number; n: number } | null { let sum = 0, n = 0; for (let t = atS - WINDOW; t < atS; t++) { const v = this.closes[c].get(t); if (v !== undefined) { sum += v; n++; } } return n ? { mean: sum / n, n } : null; }
}
export class PriceFeed {
  readonly book = new SecondBook(); private ws: WebSocket | null = null; private stopped = false; private timer: NodeJS.Timeout | null = null; private listeners = new Set<() => void>(); private openedAt = 0; reconnects = 0;
  constructor(private readonly url = STREAM, private readonly log: (s: string) => void = () => undefined) {}
  start(): void { this.connect(); this.timer = setInterval(() => { const now = Date.now(); this.book.roll(now); if (now - this.openedAt > 10_000 && !this.book.usable(now, 8_000, 30_000)) { this.log('price feed silent, reconnecting'); this.connect(); } }, 500); }
  stop(): void { this.stopped = true; if (this.timer) clearInterval(this.timer); this.ws?.close(); }
  onTick(f: () => void): void { this.listeners.add(f); }
  private connect(): void {
    if (this.stopped) return; const old = this.ws; this.openedAt = Date.now(); if (old) { this.reconnects++; try { old.close(); } catch { /* already closed */ } } const ws = new WebSocket(this.url); this.ws = ws;
    ws.onmessage = (e) => { if (ws !== this.ws) return; try { const d = (JSON.parse(String(e.data)) as { data?: { s?: string; p?: string; T?: number } }).data; const c = d?.s === 'BTCUSDT' ? 'BTC' : d?.s === 'SOLUSDT' ? 'SOL' : null; if (!c || !d?.p || !d.T) return; this.book.trade(c, Number(d.p), d.T, Date.now()); for (const f of this.listeners) f(); } catch { /* one bad message is ignored */ } };
    ws.onclose = () => { if (ws === this.ws && !this.stopped) setTimeout(() => { if (ws === this.ws) this.connect(); }, 1000); }; ws.onerror = () => { /* onclose follows */ };
  }
}
export interface ChartPoint { t: number; BTC: number; SOL: number; chance: number | null }
export interface OddsTrade { /** seconds */ t: number; /** price of "BTC wins", 0..1 */ price: number }
/** Chart of a finished round from one-second closes: returns against the 60-second average before the start. In the final minute the line is the final average as known so far (seconds passed count as they were, the rest at the price of the moment), the same number the page shows live, so the last point IS the official result.
 *  Odds: the stored ones are kept; where none were stored, the price of the last real trade. Before the first trade there are none. Empty when the start average is not complete. */
export function buildChart(startS: number, endS: number, btc: Map<number, number>, sol: Map<number, number>, old: ChartPoint[] = [], trades: OddsTrade[] = []): ChartPoint[] {
  const avg = (m: Map<number, number>): number | null => { let x = 0; for (let t = startS - WINDOW; t < startS; t++) { const v = m.get(t); if (!v) return null; x += v; } return x / WINDOW; }; const b0 = avg(btc), s0 = avg(sol); if (!b0 || !s0) return [];
  const from = endS - WINDOW; const value = (m: Map<number, number>, t: number): number | null => { const p = m.get(t - 1); if (!p) return null; if (t <= from) return p; let x = 0; for (let k = from; k < t; k++) { const v = m.get(k); if (!v) return null; x += v; } return (x + p * (endS - t)) / WINDOW; };
  const out: ChartPoint[] = []; let k = 0, j = 0, traded: number | null = null;
  for (let t = startS; t <= endS; t += 2) {
    while (j < trades.length && trades[j]!.t <= t) traded = trades[j++]!.price; while (k + 1 < old.length && old[k + 1]!.t <= t) k++; const o = old[k], stored = o && Math.abs(o.t - t) <= 6 ? o.chance : null; if (stored !== null) traded = null;
    const b = value(btc, t), s = value(sol, t); if (b && s) out.push({ t, BTC: b / b0 - 1, SOL: s / s0 - 1, chance: stored ?? traded });
  } return out;
}
