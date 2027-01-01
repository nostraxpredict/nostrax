// LATE TRADES, real Testnet: test users buy small amounts between 60 and 30 seconds before the end of a round (and try just after the stop). Only for a PRIVATE COPY with its own contract (scripts/local-start.ts), never the live service.
// Reports per trade when its ledger closed (from the chain) and how many seconds were left: the contract refuses a trade at or after the end. At the end every balance is compared with the chain.
//   BASE PM_RPC_URL USERS=8 ROUNDS=5 node --import tsx scripts/beta-late-check.ts
import { randomBytes } from 'node:crypto';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { Nostrax, quoteBuy, hex, unhex, type Wallet } from '../web/client/nostrax.js';
import { LedgerReader } from '../src/onchain/ledgerReader.js';
import { redact } from '../src/redact.js';
const BASE = process.env['BASE']!,
  N = Number(process.env['USERS'] ?? '8'),
  R = Number(process.env['ROUNDS'] ?? '5'),
  server = new rpc.Server(process.env['PM_RPC_URL'] || 'https://soroban-testnet.stellar.org'),
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  S = () => Date.now() / 1000;
const keep = async <T>(f: () => Promise<T>): Promise<T> => {
  for (let k = 0; ; k++)
    try {
      return await f();
    } catch (x) {
      if (k >= 40) throw x;
      await sleep(3000);
    }
};
const people = await Promise.all(
  Array.from({ length: N }, async () => {
    const secret = randomBytes(32).toString('hex'),
      login = async () => {
        const r = (await (
          await fetch(`${BASE}/api/local/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ secret }),
          })
        ).json()) as { ok: boolean; userId: string; token: string };
        if (!r.ok) throw new Error('this is not a private copy: no local login');
        return r;
      };
    let t = await keep(login),
      at = S();
    const api = new Nostrax(BASE, async () => {
      if (S() - at > 1800) {
        t = await login();
        at = S();
      }
      return t.token;
    });
    await keep(() => api.init());
    const kp = Keypair.random(),
      w: Wallet = { address: kp.publicKey(), signHash: async (h) => hex(kp.sign(Buffer.from(unhex(h)))) };
    await keep(() => api.post('/api/username', { username: `late_${randomBytes(4).toString('hex')}` }));
    await keep(() => api.onboard(w, t.userId));
    return { api, w };
  }),
);
const cfg = people[0]!.api.config as any,
  lead = cfg.closeLeadS as number,
  keys = (cfg.markets as any[])
    .filter((m) => m.kind !== 'event' && (m.lengthS ?? 300) === 300)
    .map((m) => m.key as string);
console.log(`LATE start: ${N} users, markets ${keys}, orders stop ${lead} s before the end`);
const sent: { left: number; ok: boolean; why: string; ms: number }[] = [];
let after = 0,
  afterTaken = 0;
for (let r = 0; r < R; r++) {
  let end = (Math.floor(S() / 300) + 1) * 300;
  if (end - S() < 65) end += 300;
  await sleep((end - 60 - S()) * 1000);
  await Promise.all(
    people.map(async (p, i) => {
      const buy = async (key: string, late: boolean) => {
        const m = await p.api.get(`/api/market?market=${key}`),
          x = m.rounds.find((q: any) => q.endS === end);
        if (!x) return;
        const out = Math.random() < 0.5 ? ('YES' as const) : ('NO' as const),
          q =
            quoteBuy(x.book, out, 2 + Math.random() * 8) ??
            (late ? { limit: 0.5, shares: 5 } : quoteBuy(x.book, out === 'YES' ? 'NO' : 'YES', 2 + Math.random() * 8)),
          side = quoteBuy(x.book, out, 2) || late ? out : out === 'YES' ? ('NO' as const) : ('YES' as const);
        const left = end - S();
        if (!q) {
          sent.push({ left, ok: false, why: 'NO_OFFER', ms: 0 });
          return;
        }
        const t0 = Date.now();
        let why = '',
          ok = false;
        try {
          const a = await p.api.order({
            roundId: x.id,
            endS: x.endS,
            outcome: side,
            side: 'BUY',
            price: q.limit,
            shares: q.shares,
          });
          ok = a.status === 'FILLED';
          why = String(a.status);
        } catch (e) {
          why = (e as { code?: string }).code ?? 'ERROR';
        }
        if (late) {
          after++;
          if (ok) afterTaken++;
        } else sent.push({ left, ok, why, ms: Date.now() - t0 });
      };
      await sleep(Math.random() * 2000);
      let k = i;
      while (end - S() > lead + 0.3) {
        await buy(keys[k++ % keys.length]!, false).catch(() => undefined);
        await sleep(Math.min(1500 + Math.random() * 3000, Math.max(0, (end - S() - lead - 1) * 1000)) + 50);
      }
      await sleep(Math.max(0, (end - lead + 1 - S()) * 1000));
      await buy(keys[i % keys.length]!, true).catch(() => undefined);
    }),
  );
  const h = await keep(() => people[0]!.api.get('/api/health'));
  console.log(
    `round ${r + 1} ends ${new Date(end * 1000).toISOString().slice(11, 19)}: filled so far ${sent.filter((x) => x.ok).length} of ${sent.length}, waiting for Stellar ${h.unsettled}`,
  );
}
await sleep(70_000);
for (let k = 0; k < 60; k++) {
  const ms = await keep(() => Promise.all(people.map((p) => p.api.get('/api/me'))));
  if (ms.every((x: any) => x.me.positions.length === 0)) break;
  await sleep(8000);
}
const trades = (
    await Promise.all(people.map(async (p) => (await keep(() => p.api.get('/api/me/trades?limit=200'))).rows as any[]))
  ).flat(),
  closed = new Map<string, number>();
for (const tx of new Set(trades.map((t) => t.tx).filter(Boolean) as string[])) {
  const g = await keep(() => server.getTransaction(tx));
  if (g.status === 'SUCCESS') closed.set(tx, Number(g.createdAt));
}
const rows = trades.map((t) => ({
    state: t.state as string,
    matchedLeft: t.startS + 300 - t.at / 1000,
    settleS: closed.has(t.tx) ? closed.get(t.tx)! - t.at / 1000 : null,
    left: closed.has(t.tx) ? t.startS + 300 - closed.get(t.tx)! : null,
  })),
  q = (v: number[], p: number) =>
    v.length ? +[...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))]!.toFixed(1) : null;
for (const [a, b] of [
  [60, 50],
  [50, 40],
  [40, 35],
  [35, 25],
] as const) {
  const x = rows.filter((t) => t.matchedLeft <= a && t.matchedLeft > b),
    s = x.flatMap((t) => t.settleS ?? []),
    l = x.flatMap((t) => t.left ?? []);
  console.log(
    `LATE matched ${a}-${b} s before the end: ${x.length} trades, settled ${x.filter((t) => t.state === 'SETTLED').length}, failed ${x.filter((t) => t.state === 'FAILED').length}, open ${x.filter((t) => t.state === 'PENDING').length}; seconds to Stellar median ${q(s, 0.5)} p95 ${q(s, 0.95)} longest ${q(s, 1)}; seconds left then: median ${q(l, 0.5)} least ${q(l, 0)}`,
  );
}
const why: Record<string, number> = {};
for (const x of sent) why[x.why] = (why[x.why] ?? 0) + 1;
console.log(
  'LATE answers',
  JSON.stringify(why),
  'orders after the stop',
  after,
  'accepted',
  afterTaken,
  'answer ms median',
  q(
    sent.filter((x) => x.ok).map((x) => x.ms),
    0.5,
  ),
);
const chain = new LedgerReader(server, cfg.contract);
let bad = 0;
for (const p of people) {
  const me = (await keep(() => p.api.get('/api/me'))).me,
    on = await chain.balance(p.w.address);
  if (BigInt(Math.round(Number(me.balance.confirmed) * 1e7)) !== on || me.positions.length) {
    bad++;
    console.log(redact(`DIFFERENT ${JSON.stringify(me)} chain ${on}`).slice(0, 300));
  }
}
const failed = rows.filter((t) => t.state !== 'SETTLED').length,
  h = await keep(() => people[0]!.api.get('/api/health'));
console.log(
  `LATE END ${bad || failed || afterTaken || !rows.length ? 'NOT PASSED' : 'PASSED'}: ${rows.length} trades, ${failed} not settled, ${N - bad}/${N} balances equal the chain, alarms ${h.alarms}`,
);
process.exit(0);
