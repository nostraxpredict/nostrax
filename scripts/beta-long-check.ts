// How honest are the market maker's chances for 1-hour and 1-day rounds? Replays the real Binance minutes of the last weeks with the formulas of the bot (read-only, no orders). usage: npx tsx scripts/beta-long-check.ts
import { fairYes, pastSigma } from '../src/beta/fair.js';
const day = 86_400_000,
  now = Math.floor(Date.now() / day) * day;
const get = async (s: string, i: string, from: number, to: number) => {
  const step = i === '1m' ? 60_000 : 300_000,
    jobs: Promise<number[][]>[] = [];
  const out: number[][] = [];
  const pages: number[] = [];
  for (let t = from; t < to; t += step * 1000) pages.push(t);
  for (let k = 0; k < pages.length; k += 5) {
    jobs.length = 0;
    for (const t of pages.slice(k, k + 5))
      jobs.push(
        fetch(
          `https://data-api.binance.vision/api/v3/klines?symbol=${s}&interval=${i}&startTime=${t}&endTime=${Math.min(to, t + step * 1000) - 1}&limit=1000`,
          { signal: AbortSignal.timeout(15_000) },
        ).then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return ((await r.json()) as unknown[][]).map((x) => x.map(Number));
        }),
      );
    for (const p of await Promise.all(jobs)) out.push(...p);
  }
  return out;
};
for (const [name, len, days, half, ats] of [
  ['1 hour', 3600, 60, 10_800, [300, 1200, 2400, 3300]],
  ['1 day', 86_400, 150, 86_400, [3600, 21_600, 43_200, 64_800, 82_800]],
] as const) {
  const iv = 300,
    all = await Promise.all(['BTCUSDT', 'ETHUSDT'].map((s) => get(s, '5m', now - (days + 5) * day, now)));
  /* the factor is chosen on the older half and must also hold on the newer half */ const mid =
    now / 1000 - (days / 2) * 86_400;
  for (const half2 of ['older half', 'newer half'])
    for (const scale of [1, 0.9, 0.8, 0.7]) {
      const bins = Array.from({ length: 10 }, () => [0, 0, 0]);
      let brier = 0,
        logl = 0,
        n = 0;
      for (const k of all) {
        const by = new Map(k.map((x) => [x[0]! / 1000, x])),
          avg = (e: number) => {
            const x = by.get(e - iv);
            return x && x[5]! > 0 ? x[7]! / x[5]! : null;
          }; /* volume-weighted average of the five minutes before a mark */
        const cl = k.map((x) => x[4]!),
          t0 = k[0]![0]! / 1000;
        for (let s = Math.ceil((now / 1000 - days * 86_400) / len) * len; s + len <= now / 1000; s += len) {
          if (s < mid !== (half2 === 'older half')) continue;
          const a = avg(s),
            b = avg(s + len);
          if (!a || !b) continue;
          for (const at of ats) {
            const i = (s + at - t0) / iv,
              seen = cl.slice(Math.max(0, i - 1000), i),
              sg = pastSigma(seen, iv, half);
            if (!sg || seen.length < 900) continue;
            const p = fairYes({ left: len - at, lead: Math.log(seen.at(-1)! / a), known: 0, len }, sg, {
                scale,
                error: 0.00008,
              }).p,
              w = b > a ? 1 : 0,
              q = bins[Math.min(9, Math.floor(p * 10))]!;
            q[0]! += w;
            q[1]! += p;
            q[2]!++;
            brier += (p - w) ** 2;
            logl -= Math.log(Math.min(0.999, Math.max(0.001, w ? p : 1 - p)));
            n++;
          }
        }
      }
      let off = 0;
      for (const [w, p, c] of bins) off += Math.abs(w! - p!);
      console.log(
        `${name}, ${half2}, factor ${scale}: ${n} checks, squared error ${(brier / n).toFixed(4)} (always 50% = 0.2500), log error ${(logl / n).toFixed(4)}, said and happened differ by ${((100 * off) / n).toFixed(1)} points | ${bins.map(([w, p, c]) => (c ? `${((100 * p!) / c).toFixed(0)}>${((100 * w!) / c).toFixed(0)}` : '-')).join(' ')}`,
      );
    }
}
