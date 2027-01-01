// REPLAY of past Binance prices through the bot's own pricing code (src/beta/fair.ts). Prices are real, the TRADERS ARE SIMULATED: no statement about profit with real users. Read-only, no keys.
//   HOURS=48 npx tsx scripts/beta-replay.ts
// Reports: (1) is the bot's percentage right (calibration)? (2) result per round against ordinary traders and against fast traders who see prices LAG seconds earlier.
import { fairYes, quotes, RelVol, DEFAULT_QUOTES, W, type QuoteCfg } from '../src/beta/fair.js';
import { Rng } from '../src/sim/prng.js';
import fs from 'node:fs';
const H = Number(process.env['HOURS'] ?? '48'),
  end = Math.floor(Date.now() / 300_000) * 300 - 600,
  from = end - H * 3600 - 1200;
async function load(sym: string): Promise<Float64Array> {
  const n = end - from,
    out = new Float64Array(n);
  const starts = Array.from({ length: Math.ceil(n / 1000) }, (_, i) => from + i * 1000);
  let k = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (k < starts.length) {
        const s = starts[k++]!;
        for (let a = 0; ; a++) {
          try {
            const r = await fetch(
              `https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1s&limit=1000&startTime=${s * 1000}`,
            );
            if (!r.ok) throw new Error(String(r.status));
            for (const x of (await r.json()) as [number, string, string, string, string][]) {
              const i = x[0] / 1000 - from;
              if (i >= 0 && i < n) out[i] = Number(x[4]);
            }
            break;
          } catch (e) {
            if (a > 6) throw e;
            await new Promise((z) => setTimeout(z, 800 * (a + 1)));
          }
        }
      }
    }),
  );
  for (let i = 1; i < n; i++) if (!out[i]) out[i] = out[i - 1]!;
  return out;
}
/* PAIR=BTCSOL (default), BTC or ETH (against the dollar) */
const PAIR = process.env['PAIR'] ?? 'BTCSOL',
  [B, S] = await Promise.all([
    load(PAIR === 'ETH' ? 'ETHUSDT' : 'BTCUSDT'),
    PAIR === 'BTCSOL' ? load('SOLUSDT') : new Float64Array(end - from).fill(1),
  ]);
const n = B.length;
const x = Float64Array.from({ length: n }, (_, i) => Math.log(B[i]!) - Math.log(S[i]!));
const cum = new Float64Array(n + 1);
for (let i = 0; i < n; i++) cum[i + 1] = cum[i]! + x[i]!;
const avg = (a: number, b: number) => (cum[b]! - cum[a]!) / (b - a);
const sig = new Float64Array(n);
{
  const v = new RelVol();
  for (let i = 0; i < n; i++) {
    v.update(i, x[i]!);
    sig[i] = v.sigma;
  }
}
const rounds: number[] = [];
for (let s = 1200; s + 300 <= n; s += 300) rounds.push(s);
/* ERR: our live estimate is not exact (0.00008 measured against Reflector); one random error per round, known to nobody */
const off = new Map<number, number>();
{
  const z = new Rng(77),
    E = Number(process.env['ERR'] ?? '0');
  for (const s of rounds) off.set(s, E * Math.sqrt(-2 * Math.log(1 - z.next())) * Math.cos(2 * Math.PI * z.next()));
}
const state = (s: number, t: number /* price index known */, clock: number) => {
  const e = s + 300,
    st = avg(s - W, s),
    known = Math.max(0, Math.min(W, clock - (e - W)));
  const cur = x[t]!;
  const fin = known > 0 ? (avg(e - W, e - W + known) * known + cur * (W - known)) / W : cur;
  return { left: e - clock, lead: fin - st + (off.get(s) ?? 0), known };
};
const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, w: 0 }));
let brier = 0,
  bn = 0;
for (const s of rounds) {
  const win = avg(s, s + 300) > avg(s - W, s) ? 1 : 0;
  for (const o of [30, 90, 150, 200, 235]) {
    const p = fairYes(state(s, s + o - 1, s + o), sig[s + o - 1]!).p;
    const b = bins[Math.min(9, Math.floor(p * 10))]!;
    b.n++;
    b.p += p;
    b.w += win;
    brier += (p - win) ** 2;
    bn++;
  }
}
const calib = bins.map((b, i) => ({
  said: `${i * 10}-${i * 10 + 10}%`,
  cases: b.n,
  predicted: b.n ? +((100 * b.p) / b.n).toFixed(1) : null,
  happened: b.n ? +((100 * b.w) / b.n).toFixed(1) : null,
}));
/** traders per round; `fast` = share of traders who already know the price `lag` s ahead of the bot and only trade when it pays */
function play(
  cfg: QuoteCfg,
  fast: number,
  lag: number,
  seed: number,
  usd = 25,
  from1 = 5,
  to1 = 239 /* trades happen from1 to to1 seconds after the start */,
) {
  const r = new Rng(seed);
  let tot = 0,
    vol = 0,
    worst = 0,
    sum2 = 0,
    fees = 0;
  const res: number[] = [];
  for (const s of rounds) {
    let yes = 0,
      no = 0,
      spent = 0;
    const k = 12;
    const times = Array.from({ length: k }, () => from1 + Math.floor(r.next() * (to1 - from1))).sort((a, b) => a - b);
    for (const o of times) {
      const i = s + o - 1,
        st = state(s, i, s + o),
        f = fairYes(st, sig[i]!),
        q = quotes(f.p, f.sd, sig[i]!, st, { yes, no, spent }, cfg).quotes;
      const best = (c: 0 | 1) => q.filter((z) => z.outcome === c).sort((a, b) => b.price - a.price)[0];
      const isFast = fast >= 0 && r.next() < fast;
      let side: 0 | 1; // side = what the BOT buys; the trader takes the other side at 1 - price
      if (isFast) {
        const st2 = state(s, Math.min(i + lag, s + 299), s + o + lag),
          p2 = fairYes(st2, sig[i]!).p;
        const e0 = best(0) ? best(0)!.price - p2 : -1,
          e1 = best(1) ? best(1)!.price - (1 - p2) : -1;
        const fee = (z: number) => 0.02 * Math.min(z, 1 - z);
        const g0 = best(0) ? e0 - fee(best(0)!.price) : -1,
          g1 = best(1) ? e1 - fee(best(1)!.price) : -1;
        if (Math.max(g0, g1) <= 0) continue;
        side = g0 > g1 ? 0 : 1;
      } else if (fast < 0) {
        /* always buys the side that is ahead, while our offer says 55 to 95 % */
        if (Math.max(f.p, 1 - f.p) < 0.55 || Math.max(f.p, 1 - f.p) > 0.95) continue;
        side = f.p > 0.5 ? 1 : 0;
      } else side = r.next() < 0.5 ? 0 : 1;
      const b = best(side);
      if (!b) continue;
      const sh = Math.min(b.shares, Math.floor(usd / (1 - b.price)));
      if (sh < 1) continue;
      if (side === 0) yes += sh;
      else no += sh;
      spent += sh * b.price;
      vol += sh * (1 - b.price);
      fees += sh * 0.02 * Math.min(b.price, 1 - b.price);
    }
    const w = avg(s, s + 300) > avg(s - W, s);
    const pnl = (w ? yes : no) - spent;
    tot += pnl;
    sum2 += pnl * pnl;
    worst = Math.min(worst, pnl);
    res.push(pnl);
  }
  const m = tot / rounds.length;
  return {
    perRound: +m.toFixed(2),
    error: +(2 * Math.sqrt(sum2 / rounds.length / rounds.length)).toFixed(2),
    centsPerDollar: +((100 * tot) / Math.max(1, vol)).toFixed(2),
    worst: +worst.toFixed(0),
    feesPerRound: +(fees / rounds.length).toFixed(2),
  };
}
if (process.env['LATE'] === '1') {
  /* what would orders until 30 seconds before the end cost the market maker? */
  const t: unknown[] = [];
  for (const [what, a, b, more] of [
    ['today: 120 to 60 s before the end', 180, 239, 0],
    ['new: 60 to 30 s before the end', 240, 269, 0],
    ['new, 1 cent wider', 240, 269, 0.01],
    ['new, 2 cents wider', 240, 269, 0.02],
  ] as const)
    for (const [fast, lag] of [
      [-1, 0],
      [0, 0],
      [0.3, 1],
      [1, 1],
      [1, 2],
    ] as const)
      t.push({
        what,
        fastTraders: fast < 0 ? 'all buy the leader' : `${fast * 100}% / ${lag}s`,
        ...play(
          {
            ...DEFAULT_QUOTES,
            stopS: 30,
            halfSpread: DEFAULT_QUOTES.halfSpread + more,
            sizeUsd: 250,
            maxRoundLossUsd: 2500,
          },
          fast,
          lag,
          5,
          25,
          a,
          b,
        ),
      });
  const cal = [0, 1, 2, 3, 4].map((i) => ({ said: `${i * 20}-${i * 20 + 20}%`, cases: 0, predicted: 0, happened: 0 }));
  for (const s of rounds) {
    const win = avg(s + 300 - W, s + 300) > avg(s - W, s) ? 1 : 0;
    for (const o of [240, 250, 260, 268]) {
      const p = fairYes(state(s, s + o - 1, s + o), sig[s + o - 1]!).p,
        c = cal[Math.min(4, Math.floor(p * 5))]!;
      c.cases++;
      c.predicted += p;
      c.happened += win;
    }
  }
  for (const c of cal) {
    c.predicted = +((100 * c.predicted) / Math.max(1, c.cases)).toFixed(1);
    c.happened = +((100 * c.happened) / Math.max(1, c.cases)).toFixed(1);
  }
  console.log(
    `LATE REPLAY ${PAIR}, ${H} hours, ${rounds.length} rounds, error of our estimate ${process.env['ERR'] ?? 0}: real past prices, SIMULATED traders (12 per round, $25 each)`,
  );
  for (const x of cal) console.log('CAL', JSON.stringify(x));
  for (const x of t) console.log('ROW', JSON.stringify(x));
  console.log('LATE REPLAY END');
  process.exit(0);
}
const out: Record<string, unknown> = {
  label: 'REPLAY: real past prices, SIMULATED traders',
  from: new Date(from * 1000).toISOString(),
  to: new Date(end * 1000).toISOString(),
  rounds: rounds.length,
  brier: +(brier / bn).toFixed(4),
  calibration: calib,
  medianSigma: [...sig].sort((a, b) => a - b)[n >> 1],
};
const table: unknown[] = [];
for (const maxPick of [1, 0.03, 0.02, 0.015, 0.01])
  for (const [fast, lag] of [
    [0, 0],
    [0.3, 1],
    [1, 1],
    [1, 2],
  ] as const)
    table.push({
      maxPick,
      fastTraders: `${fast * 100}% / ${lag}s`,
      ...play({ ...DEFAULT_QUOTES, maxPick, sizeUsd: 250, maxRoundLossUsd: 2500 }, fast, lag, 5),
    });
{
  let w = 0,
    n = 0;
  for (const s of rounds)
    for (const o of [30, 90, 150, 200]) {
      const st = state(s, s + o - 1, s + o),
        f = fairYes(st, sig[s + o - 1]!);
      w +=
        quotes(f.p, f.sd, sig[s + o - 1]!, st, { yes: 0, no: 0, spent: 0 }, { ...DEFAULT_QUOTES, maxPick: 1 }).half * 2;
      n++;
    }
  console.log('average spread without the limit', ((100 * w) / n).toFixed(1), 'cents');
}
out['results'] = table;
console.log(`REPLAY_JSON ${JSON.stringify(out)}`);
if (process.env['OUT']) fs.writeFileSync(process.env['OUT'], JSON.stringify(out, null, 1));
console.table(calib);
console.table(table);
