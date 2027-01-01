// How good is the running estimate of a round? Real minutes of the ten exchanges (Reflector's collector) and real Binance seconds; the truth is the exact five-minute price, compared with what Reflector published. Read-only, no keys.
//   HOURS=11 node --import tsx scripts/estimate-calibration.ts
import { rpc } from '@stellar/stellar-sdk';
import { binanceCloses } from '../src/oracle/sources.js';
import { MinuteFeed, readMark } from '../src/oracle/feeds.js';
import { basis, estimate, exactPrice, type Minute } from '../src/oracle/window.js';
import { fairYes, openVariance, RelVol } from '../src/beta/fair.js';
import type { Coin } from '../src/oracle/battle.js';
const H = Number(process.env['HOURS'] ?? '11'),
  end = Math.floor(Date.now() / 300_000) * 300 - 300,
  from = end - H * 3600,
  C: Coin[] = ['BTC', 'SOL'];
const f = new MinuteFeed(console.log);
const ms = new Map<number, Minute>();
const cl: Record<Coin, Map<number, number>> = { BTC: new Map(), SOL: new Map() };
await Promise.all([
  (async () => {
    for (let t = from - 1200; t < end; t += 3600)
      for (const m of await f.fetch(t, Math.min(60, (end - t) / 60))) ms.set(m.t, m);
  })(),
  ...C.map(async (c) => {
    for (let t = from - 1200; t < end; t += 1000)
      for (const [k, v] of await binanceCloses(c, t, Math.min(t + 1000, end))) cl[c].set(k, v);
    let p: number | undefined;
    for (let t = from - 1200; t < end; t++) {
      const v = cl[c].get(t);
      if (v) p = v;
      else if (p) cl[c].set(t, p);
    }
  }),
]);
const marks: number[] = [];
for (let t = from; t <= end; t += 300) marks.push(t);
const ex = (c: Coin, t: number) => exactPrice(ms, c, t);
const s = new rpc.Server('https://soroban-testnet.stellar.org');
let same = 0,
  seen = 0;
for (const t of marks.slice(-24))
  for (const c of C) {
    const p = await readMark(s, 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63', c, t);
    if (!p) continue;
    seen++;
    if (Math.abs(Number(p) / 1e14 / ex(c, t)! - 1) < 1e-7) same++;
  }
console.log(`RESULT exact price equals Reflector's published price: ${same}/${seen}`);
const sig = new Map<number, number>();
{
  const v = new RelVol();
  for (let t = from - 1200; t < end; t++) {
    v.update(t, Math.log(cl.BTC.get(t) ?? 1) - Math.log(cl.SOL.get(t) ?? 1));
    sig.set(t, v.sigma);
  }
}
interface Case {
  o: number;
  lead: number;
  win: number;
  sg: number;
  err: number;
  left: number;
}
const cases: Case[] = [];
const offs = [-240, -120, -30, 5, 30, 62, 90, 123, 150, 183, 210, 235, 243];
for (let i = 0; i + 1 < marks.length; i++) {
  const S = marks[i]!,
    E = marks[i + 1]!;
  const truth = Math.log(ex('BTC', E)! / ex('BTC', S)!) - Math.log(ex('SOL', E)! / ex('SOL', S)!);
  for (const o of offs) {
    const t = S + o;
    const vis = new Map([...ms].filter(([k]) => k + 60 + 3 <= t && k > t - 1200));
    /* a minute is known 3 s after it ends */ const est = (c: Coin, mark: number) => {
      const close = (x: number) => (x < t ? cl[c].get(x) : undefined);
      const now = cl[c].get(t - 1)!;
      const b = basis(vis, c, close, t)!;
      return mark <= t - 3
        ? (exactPrice(vis, c, mark) ?? estimate(vis, c, mark, t, now, close, b))
        : estimate(vis, c, mark, t, now, close, b);
    };
    const lead = Math.log(est('BTC', E) / est('BTC', S)) - Math.log(est('SOL', E) / est('SOL', S));
    cases.push({ o, lead, win: truth > 0 ? 1 : 0, sg: sig.get(t - 1)!, err: truth - lead, left: E - t });
  }
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor(a.length * p)]!;
for (const o of offs) {
  const g = cases.filter((c) => c.o === o);
  console.log(
    `RESULT second ${o}: leader right ${g.filter((c) => (c.lead > 0 ? 1 : 0) === c.win).length}/${g.length} | miss median ${(
      q(
        g.map((c) => Math.abs(c.err)),
        0.5,
      ) * 100
    ).toFixed(4)}% p95 ${(
      q(
        g.map((c) => Math.abs(c.err)),
        0.95,
      ) * 100
    ).toFixed(4)}% | expected spread ${(
      q(
        g.map((c) => c.sg * Math.sqrt(openVariance(c.left))),
        0.5,
      ) * 100
    ).toFixed(4)}% | real spread ${(Math.sqrt(g.reduce((a, c) => a + c.err ** 2, 0) / g.length) * 100).toFixed(4)}%`,
  );
}
const loss = (e: { scale: number; error: number }, x = cases) =>
  x.reduce((a, c) => {
    const p = Math.min(0.9995, Math.max(0.0005, fairYes({ left: c.left, lead: c.lead, known: 0 }, c.sg, e).p));
    return a - (c.win ? Math.log(p) : Math.log(1 - p));
  }, 0) / x.length;
const grid: { scale: number; error: number; loss: number }[] = [];
for (const scale of [0.8, 1, 1.15, 1.3, 1.5, 1.8])
  for (const error of [0, 0.00001, 0.00002, 0.00004, 0.00006, 0.0001, 0.00015])
    grid.push({ scale, error, loss: +loss({ scale, error }).toFixed(4) });
grid.sort((a, b) => a.loss - b.loss);
console.log('RESULT best settings', JSON.stringify(grid.slice(0, 5)), 'plain', loss({ scale: 1, error: 0 }).toFixed(4));
const e = grid[0]!,
  bins = Array.from({ length: 10 }, () => [0, 0, 0]);
for (const c of cases) {
  const p = fairYes({ left: c.left, lead: c.lead, known: 0 }, c.sg, e).p,
    b = bins[Math.min(9, Math.floor(p * 10))]!;
  b[0]!++;
  b[1]! += p;
  b[2]! += c.win;
}
console.log(
  'RESULT calibration said/happened',
  bins.map((b) => `${b[0]}: ${((100 * b[1]!) / b[0]!).toFixed(0)}/${((100 * b[2]!) / b[0]!).toFixed(0)}`).join(' | '),
);
console.log('CALIBRATION END');
process.exit(0);
