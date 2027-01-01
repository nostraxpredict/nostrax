// LONG LIVE RUN: automatic TEST users trade small random amounts in every round for HOURS; at the end each balance is compared with the blockchain. Survives restarts of the beta (requests are repeated). Test users never appear on the leaderboard.
//   BASE TEST_LOGIN_PRIVATE PM_RPC_URL USERS=6 HOURS=8 node --import tsx scripts/beta-soak.ts
import { sign, randomBytes } from 'node:crypto';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { Nostrax, quoteBuy, quoteSell, hex, unhex, type Wallet } from '../web/client/nostrax.js';
import { LedgerReader } from '../src/onchain/ledgerReader.js';
import { redact } from '../src/redact.js';
const BASE = process.env['BASE']!,
  PEM = process.env['TEST_LOGIN_PRIVATE']!.replace(/\\n/g, '\n'),
  N = Number(process.env['USERS'] ?? '6'),
  until = Date.now() + Number(process.env['HOURS'] ?? '8') * 3.6e6,
  run = randomBytes(3).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const e = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (sub: string) => {
  const n = Math.floor(Date.now() / 1000),
    m = `${e({ alg: 'ES256' })}.${e({ iss: 'nostrax-test', aud: 'nostrax-beta', sub, iat: n, exp: n + 3600 })}`;
  return `${m}.${sign('sha256', Buffer.from(m), { key: PEM, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
};
const c = { buys: 0, sells: 0, moved: 0, noOffer: 0, refused: {} as Record<string, number>, unreachable: 0 };
const err = (x: unknown) => {
  const k = (x as { code?: string }).code;
  if (k && k !== 'BAD_ANSWER' && k !== 'ERROR') c.refused[k] = (c.refused[k] ?? 0) + 1;
  else c.unreachable++;
};
const keep = async <T>(f: () => Promise<T>): Promise<T> => {
  for (let k = 0; ; k++)
    try {
      return await f();
    } catch (x) {
      if (k >= 60) throw x;
      await sleep(3000);
    }
};
const people = await Promise.all(
  Array.from({ length: N }, async (_, i) => {
    const kp = Keypair.random(),
      id = `soak-${run}-${i}`,
      api = new Nostrax(BASE, async () => token(id));
    await keep(() => api.init());
    const w: Wallet = { address: kp.publicKey(), signHash: async (h) => hex(kp.sign(Buffer.from(unhex(h)))) };
    await keep(() => api.post('/api/username', { username: `soak_${run}_${i}` }));
    await keep(() => api.onboard(w, `test:${id}`));
    return { api, w };
  }),
);
console.log(`SOAK started with ${N} test users`);
const pickMarket = (c: any): string => c.markets[Math.floor(Math.random() * c.markets.length)].key;
const report = setInterval(
  () => console.log(`SOAK ${new Date().toISOString().slice(11, 19)} ${JSON.stringify(c)}`),
  600_000,
);
await Promise.all(
  people.map(async (p) => {
    while (Date.now() < until) {
      await sleep(8_000 + Math.random() * 60_000);
      try {
        const m = await p.api.get(`/api/market?market=${pickMarket(p.api.config)}`),
          r = m.rounds[Math.random() < 0.85 ? 0 : 1],
          out = Math.random() < 0.5 ? ('YES' as const) : ('NO' as const);
        if (r.tradingClosesS - Date.now() / 1000 < 5) continue;
        const pos = (await p.api.get('/api/me')).me.positions.find((x: any) => x.roundId === r.id),
          have = Number(pos?.shares?.[out] ?? 0);
        if (have > 5 && Math.random() < 0.4) {
          const q = quoteSell(r.book, out, have);
          if (!q || q.best * have < 1.1) continue;
          const s = Math.floor(have * 100) / 100,
            x = await p.api.order({
              roundId: r.id,
              endS: r.endS,
              outcome: out,
              side: 'SELL',
              price: q.limit,
              shares: s,
            });
          x.status === 'FILLED' ? c.sells++ : c.moved++;
          continue;
        }
        const q = quoteBuy(r.book, out, 2 + Math.random() * 10);
        if (!q) {
          c.noOffer++;
          continue;
        }
        const x = await p.api.order({
          roundId: r.id,
          endS: r.endS,
          outcome: out,
          side: 'BUY',
          price: q.limit,
          shares: q.shares,
        });
        x.status === 'FILLED' ? c.buys++ : c.moved++;
      } catch (x) {
        err(x);
      }
    }
  }),
);
clearInterval(report);
for (let k = 0; k < 90; k++) {
  const ms = await keep(() => Promise.all(people.map((p) => p.api.get('/api/me'))));
  if (ms.every((x: any) => x.me.positions.length === 0)) break;
  await sleep(10_000);
}
const cfg = people[0]!.api.config,
  chain = new LedgerReader(new rpc.Server(process.env['PM_RPC_URL']!), cfg.contract);
let bad = 0;
for (const p of people) {
  const me = (await keep(() => p.api.get('/api/me'))).me,
    on = await chain.balance(p.w.address);
  if (BigInt(Math.round(Number(me.balance.confirmed) * 1e7)) !== on || me.positions.length) {
    bad++;
    console.log(redact(`DIFFERENT ${JSON.stringify(me)} chain ${on}`).slice(0, 300));
  }
}
const h = await people[0]!.api.get('/api/health');
console.log(
  `SOAK END ${bad ? 'NOT PASSED' : 'PASSED'}: ${N - bad}/${N} balances equal the blockchain ${JSON.stringify({ ...c, health: h, bot: (await people[0]!.api.get('/api/bot')).all })}`,
);
process.exit(bad ? 1 : 0);
