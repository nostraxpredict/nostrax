import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1 } from './helpers.js';

/** F-68 reproduction: STANDARD mode (no provisional ledger), many CONCURRENT resale flows on one account, settlement completing at random times, a STRICT chain check before every fill
 *  is applied (the contract refuses a fill whose seller lacks the shares or whose buyer lacks the cash). Any refused fill = the service accepted an order the chain cannot honour. */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function run(seed: number, flowsN: number, steps: number) {
  const x = mkService({ markets: [{ id: M1 }] });
  const R = rng(seed);
  x.addUser('alice', 1000n);
  x.addUser('bob', 1000n);
  x.addUser('mm1', 0n);
  x.chain.giveShares(M1, 'mm1', 0, 100_000n * U);
  const k = x.apiKeys as Record<string, string>;
  let n = 0;
  const sub = (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC') =>
    x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
  let refused = 0,
    applied = 0,
    stop = false;
  const reasons: string[] = [];
  // the chain: settle the oldest queued fill after a random delay, refusing (as the contract would) a fill the maker cannot cover
  const settler = (async () => {
    while (!stop || x.settle.queue.length) {
      const h = x.settle.queue[0];
      if (!h) {
        await sleep(1);
        continue;
      }
      await sleep(Math.floor(R() * 12));
      const q = x.settle.queue.shift();
      if (!q) continue;
      const f = q.f;
      x.svc.onSubmitted([f.fillId]);
      const sellerSh = x.chain.sh.get(`${f.a.order.marketId}|${f.b.order.maker}|${f.a.order.outcome}`) ?? 0n;
      const cost = (f.qty * f.price + 999_999n) / 1_000_000n;
      const buyerCash = x.chain.bal.get(f.a.order.maker) ?? 0n;
      if (f.kind === 'TRADE' && (sellerSh < f.qty || buyerCash < cost)) {
        refused++;
        reasons.push(sellerSh < f.qty ? `seller ${f.b.order.maker} has ${sellerSh / U} < ${f.qty / U}` : `buyer cash`);
        x.svc.onFailed(f, 'InsufficientShares');
      } else {
        x.chain.apply(f);
        applied++;
        x.svc.onSettled(f, 'tx');
      }
    }
  })();
  // concurrent flows: alice buys small lots from mm1, then tries to RESELL (confirmed + lot) to bob, polling like the live harness
  const flow = async () => {
    for (let i = 0; i < steps; i++) {
      await sub('mm1', order('mm1', M1, 0, 1, 500_000n, 1n), 'GTC');
      await sub('alice', order('alice', M1, 0, 0, 500_000n, 1n), 'IOC');
      const pos = x.svc.positions(k['alice']!);
      const confirmed = pos.ok ? BigInt(pos.positions.find((p) => p.marketId === M1)?.confirmedYes ?? '0') / U : 0n;
      const rq = confirmed + 1n;
      let ok = false;
      for (let t = 0; t < 40 && !ok; t++) {
        const r = await sub('alice', order('alice', M1, 0, 1, 520_000n, rq), 'GTC');
        if (r.ok) {
          ok = true;
          await sub('bob', order('bob', M1, 0, 0, 520_000n, rq), 'IOC');
        } else await sleep(1 + Math.floor(R() * 3));
      }
    }
  };
  await Promise.all(Array.from({ length: flowsN }, () => flow()));
  stop = true;
  await settler;
  const inv = x.svc.checkInvariants();
  const alice = x.chain.sh.get(`${M1}|alice|0`) ?? 0n;
  return { refused, applied, reasons: reasons.slice(0, 3), inv, aliceShares: alice / U };
}

describe('F-68 standard-mode concurrent resale flows never let the service accept shares the chain cannot cover', () => {
  for (const seed of [1, 2, 3, 4])
    it(`seed ${seed}: 6 concurrent flows x 25 steps`, async () => {
      const r = await run(seed, 6, 25);
      console.log(
        `seed ${seed}`,
        JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
      );
      expect(r.refused).toBe(0);
      expect(r.inv).toEqual([]);
      expect(r.aliceShares >= 0n).toBe(true);
    }, 120_000);
});
