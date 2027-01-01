// The number that decides a round: the volume-weighted average price of five minutes over ten exchanges, exactly as Reflector calculates it (dollars of all exchanges divided by their coins), and the estimate of it while the five minutes are still running. Pure.
import type { Coin, Feed } from './coins.js';
export const WINDOW_S = 300;
const MIN = 60;
/** trades of one finished minute: exchange -> [dollars, coins] */
export interface Minute {
  t: number;
  ex: Partial<Record<Feed, Record<string, [number, number]>>>;
}
/** the running minute as far as the exchanges have reported it: everything up to second `atS` */ export interface Part {
  atS: number;
  minute: Minute;
}
export type Minutes = ReadonlyMap<number, Minute>;
/** last price of one second on Binance */
export type Closes = (s: number) => number | undefined;
const total = (m: Minute, c: Feed): [number, number] => {
  let u = 0,
    q = 0;
  for (const [a, b] of Object.values(m.ex[c] ?? {})) {
    u += a;
    q += b;
  }
  return [u, q];
};
/** The price at a mark, or null while one of its five minutes is missing. An exchange more than 15% away from the middle is left out, as Reflector does. */
export function exactPrice(ms: Minutes, c: Coin, mark: number): number | null {
  if (c === 'USD') return 1;
  const by: Record<string, [number, number]> = {};
  for (let t = mark - WINDOW_S; t < mark; t += MIN) {
    const x = ms.get(t)?.ex[c];
    if (!x || !Object.keys(x).length) return null;
    for (const [e, [u, q]] of Object.entries(x)) {
      const o = (by[e] ??= [0, 0]);
      o[0] += u;
      o[1] += q;
    }
  }
  const own = Object.values(by).filter(([u, q]) => u > 0 && q > 0);
  if (!own.length) return null;
  const p = own.map(([u, q]) => u / q).sort((a, b) => a - b);
  const mid = p.length % 2 ? p[p.length >> 1]! : (p[p.length / 2 - 1]! + p[p.length / 2]!) / 2;
  const keep = own.filter(([u, q]) => Math.abs(u / q / mid - 1) <= 0.15);
  const use = keep.length ? keep : own;
  let u = 0,
    q = 0;
  for (const [a, b] of use) {
    u += a;
    q += b;
  }
  return u / q;
}
/** How much the ten exchanges lie above Binance (its dollars are USDT): from the newest finished minutes for which both are known. null = unknown. */
export function basis(ms: Minutes, c: Coin, closes: Closes, until: number, n = 5): number | null {
  if (c === 'USD') return 1;
  let u = 0,
    x = 0,
    k = 0;
  for (let t = Math.floor(until / MIN) * MIN - MIN; t >= until - 15 * MIN && k < n; t -= MIN) {
    const m = ms.get(t);
    if (!m) continue;
    const a = meanClose(closes, t, t + MIN);
    if (a === null) continue;
    const [d, q] = total(m, c);
    if (!(q > 0)) continue;
    u += d;
    x += q * a;
    k++;
  }
  return k ? u / x : null;
}
/** mean of the known one-second closes in [a, b); null = less than half of them known */
export function meanClose(closes: Closes, a: number, b: number): number | null {
  let s = 0,
    n = 0;
  for (let t = a; t < b; t++) {
    const v = closes(t);
    if (v !== undefined) {
      s += v;
      n++;
    }
  }
  return n * 2 >= b - a ? s / n : null;
}
/** Expected price at `mark`, seen at second `t` (fraction allowed): finished minutes as they were; the running minute as far as the exchanges reported it (`part`), then Binance's seconds; the rest at the price of the moment with the usual number of coins. Never uses anything after `t`. */
export function estimate(
  ms: Minutes,
  c: Coin,
  mark: number,
  t: number,
  now: number,
  closes: Closes,
  b: number,
  part?: Part | null,
): number {
  if (c === 'USD') return 1;
  let u = 0,
    q = 0,
    v = 0,
    k = 0;
  for (let m = Math.floor(t / MIN) * MIN - MIN; m >= t - 8 * MIN && k < 5; m -= MIN) {
    const x = ms.get(m);
    if (x) {
      v += total(x, c)[1];
      k++;
    }
  }
  const usual = k && v > 0 ? v / k : 1; // coins of a typical minute
  for (let m = mark - WINDOW_S; m < mark; m += MIN) {
    const x = m + MIN <= t ? ms.get(m) : undefined;
    if (x) {
      const [d, w] = total(x, c);
      if (w > 0) {
        u += d;
        q += w;
        continue;
      }
    }
    let s = 0,
      from = m;
    const T = Math.floor(t);
    if (part && part.minute.t === m && part.atS > m && part.atS <= t) {
      const [d, w] = total(part.minute, c);
      if (w > 0) {
        u += d;
        q += w;
        from = Math.min(m + MIN, Math.floor(part.atS));
      }
    }
    for (let i = from; i < m + MIN; i++) s += (i < T ? closes(i) : undefined) ?? now;
    const w = usual / MIN;
    u += s * b * w;
    q += (m + MIN - from) * w;
  }
  return u / q;
}
