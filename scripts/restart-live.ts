// REAL restart test on Stellar Testnet with a complete private copy (scripts/local-start.ts, its own contract and accounts): people keep limit orders open, trade with each other and with the market
// makers, and the trading server is stopped or killed in the middle of it, again and again. People use the page server (src/front), as on the public site.
// Checked after every restart: every confirmed waiting order is there with the same rest, cancelled ones stay gone, nothing else appeared. At the end: every balance and share equals the blockchain.
//   RESTARTS=8 USERS=4 node --import tsx scripts/restart-live.ts        (inside the container of the private copy; prints RL lines)
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { Front } from '../src/front/server.js';
import { Nostrax, hex, quoteBuy, unhex, type Wallet } from '../web/client/nostrax.js';
import { LedgerReader } from '../src/onchain/ledgerReader.js';
import { redact } from '../src/redact.js';

const RESTARTS = Number(process.env['RESTARTS'] ?? '8'),
  USERS = Number(process.env['USERS'] ?? '4'),
  PORT = 8081,
  RPC = process.env['PM_RPC_URL'] || 'https://soroban-testnet.stellar.org';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  say = (s: string) => console.log(`RL ${redact(s).slice(0, 380)}`);
let pass = 0,
  fail = 0;
const check = (name: string, ok: boolean, seen: unknown = '') => {
  ok ? pass++ : fail++;
  say(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(seen)}`);
};

// ---- the trading server as a program of its own
let server!: ChildProcess,
  lines: string[] = [];
function startServer() {
  /* as in the image: translated in advance (scripts/server-build.mjs) */
  server = spawn(process.execPath, ['build/local-start.js'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const read = (d: Buffer) => {
    for (const l of String(d).split('\n')) {
      if (!l.trim()) continue;
      lines.push(l);
      if (/start took|recover|keptOrders|\[nostrax\]|ALARM|alarm/.test(l)) say(`server: ${l.trim().slice(0, 340)}`);
    }
    if (lines.length > 500) lines = lines.slice(-300);
  };
  server.stdout!.on('data', read);
  server.stderr!.on('data', read);
}
const gone = (p: ChildProcess) =>
  new Promise<void>((ok) => (p.exitCode !== null || p.signalCode !== null ? ok() : p.once('exit', () => ok())));
const up = async (ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100))
    if (
      await fetch(`http://127.0.0.1:${PORT}/api/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return true;
  return false;
};
startServer();
if (!(await up(900_000))) {
  say(`END the private copy did not start: ${lines.slice(-5).join(' / ')}`);
  process.exit(1);
}
const front = new Front({
  port: 0,
  host: '127.0.0.1',
  webDir: 'web/dist',
  upstream: `http://127.0.0.1:${PORT}`,
  proxied: false,
});
const BASE = `http://127.0.0.1:${await front.listen()}`;

// ---- people
interface Kept {
  hash: string;
  round: string;
  rest: number;
}
const people = await Promise.all(
  Array.from({ length: USERS }, async (_, i) => {
    const kp = Keypair.random(),
      secret = randomBytes(32).toString('hex');
    let t: { token: string; userId: string; at: number } | null = null;
    const login = async () => {
      if (!t || Date.now() - t.at > 1_800_000) {
        const r = await fetch(`${BASE}/api/local/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ secret }),
        });
        const j = (await r.json()) as { ok: boolean; token: string; userId: string };
        if (!j.ok) throw new Error('login');
        t = { ...j, at: Date.now() };
      }
      return t;
    };
    const api = new Nostrax(BASE, async () => (await login()).token),
      w: Wallet = { address: kp.publicKey(), signHash: async (h) => '0x' + hex(kp.sign(Buffer.from(unhex(h)))) };
    // everybody here shares one address, so the limit per address is met now and then: wait, as a person would
    for (const k of ['get', 'post'] as const) {
      const f = api[k].bind(api) as (p: string, b?: unknown) => Promise<any>;
      (api as any)[k] = async (p: string, b?: unknown) => {
        for (let n = 0; ; n++)
          try {
            return await f(p, b);
          } catch (e) {
            if ((e as { code?: string }).code !== 'RATE_LIMITED' || n > 20) throw e;
            await sleep(500 + 200 * n);
          }
      };
    }
    await api.init();
    const id = (await login()).userId;
    await api.post('/api/username', { username: `rl_${randomBytes(4).toString('hex')}` });
    // Testnet sometimes interrupts the setup; the page lets people try again, too
    for (let k = 0; ; k++)
      try {
        await api.onboard(w, id);
        break;
      } catch (e) {
        if (k >= 5) throw e;
        say(`account setup again: ${(e as Error).message}`);
        await sleep(3000);
      }
    return { i, api, w, open: new Map<string, Kept>(), cancelled: new Set<string>(), unsure: 0 };
  }),
);
type Person = (typeof people)[number];
say(`${people.length} people with test dollars`);
const market = async (p: Person, key: string, left = 240) => {
  const m = await p.api.get(`/api/market?market=${key}`);
  return (m.rounds as any[]).find((r) => r.status === 'LIVE' && r.endS - Date.now() / 1000 > left) ?? null;
};
let halves = 0,
  compared = 0,
  sent = 0,
  refused = 0,
  away = 0;
/** places an order; what the server confirmed is written down and must be there after any restart */
async function place(
  p: Person,
  r: any,
  outcome: 'YES' | 'NO',
  side: 'BUY' | 'SELL',
  price: number,
  shares: number,
  rest: boolean,
) {
  try {
    const x = await p.api.order({
      roundId: r.id,
      endS: Math.min(r.endS, Math.floor(Date.now() / 1000) + 3000),
      outcome,
      side,
      price,
      shares,
      tif: rest ? 'GTC' : 'IOC',
    });
    sent++;
    if (rest && Number(x.remaining) > 0 && /RESTING|PARTIAL/.test(x.status))
      p.open.set(x.hash, { hash: x.hash, round: r.id, rest: Number(x.remaining) });
    return x;
  } catch (e) {
    const c = (e as { code?: string }).code ?? '';
    if (c === 'TRY_AGAIN') p.unsure++;
    if (c === 'HALTED' || c === 'TRY_AGAIN' || !c) away++;
    else {
      refused++;
      if (refused < 8) say(`refused: ${c} ${(e as Error).message}`);
    }
    return null;
  }
}
const cancel = async (p: Person, k: Kept) => {
  try {
    await p.api.cancel(k.round, k.hash);
    p.open.delete(k.hash);
    p.cancelled.add(k.hash);
  } catch {
    p.open.delete(k.hash); // not certain: no longer expected, and not expected to be gone either
  }
};
const LONG = ['btc-1h', 'eth-1h'];
/** orders far from the price, which wait, and one that is half filled by somebody else inside the spread of the market maker */
async function setUp(p: Person, k: number) {
  const r = await market(p, LONG[k % 2]!);
  if (!r) return;
  for (const [o, price] of [
    ['YES', 0.03 + 0.01 * (k % 3)],
    ['NO', 0.03 + 0.01 * ((k + 1) % 3)],
  ] as const)
    await place(p, r, o, 'BUY', price, 40 + k, true);
  // more than anybody offers at this price: the first part is traded at once, the rest waits in the book
  const b = (await market(p, LONG[k % 2]!))?.book,
    best = b?.asks[0];
  if (p.i !== (k - p.i) % people.length || !best) return;
  const want = Math.ceil(Number(best.shares)) + 15;
  if (want * best.price > 400) return;
  const x = await place(p, r, 'YES', 'BUY', best.price, want, true);
  if (x && Number(x.remaining) > 0 && Number(x.remaining) < want) halves++;
}
/** what the page shows now */
const shown = async (p: Person) =>
  new Map<string, number>(
    (await p.api.get('/api/me')).me.orders.map((o: any) => [o.hash as string, Number(o.remaining)]),
  );
/** buys from the market makers in the short rounds without a pause: these trades are in every state when the server dies */
let busy = false;
async function traffic(p: Person) {
  for (let n = 0; busy; n++) {
    const r = await market(p, ['btc-sol', 'btc', 'eth'][(p.i + n) % 3]!, 40).catch(() => null);
    const out = (p.i + n) % 2 ? 'NO' : 'YES',
      q = r?.book ? quoteBuy(r.book, out, 2) : null;
    if (r && q) await place(p, r, out, 'BUY', q.limit, q.shares, false);
    if (n % 3 === 2) {
      const l = await market(p, LONG[n % 2]!).catch(() => null);
      if (l && p.open.size < 30) await place(p, l, n % 2 ? 'NO' : 'YES', 'BUY', 0.02, 60, true);
    }
    await sleep(250);
  }
}

const offline: { how: string; ms: number }[] = [];
for (let n = 0; n < RESTARTS; n++) {
  const how = n % 2 ? 'SIGKILL' : 'SIGTERM';
  // the market makers are back with offers: how long that takes after a restart
  const t1 = Date.now();
  while (Date.now() - t1 < 60_000) {
    const r = await market(people[0]!, 'btc', 40).catch(() => null);
    if (!r || r.book?.asks.length) break;
    await sleep(300);
  }
  if (n) say(`offers of the market maker again after another ${(Date.now() - t1) / 1000} s`);
  await Promise.all(people.map((p, i) => setUp(p, n + i)));
  const c = [...people[n % USERS]!.open.values()][0];
  if (c) await cancel(people[n % USERS]!, c);
  await sleep(1500);
  const before = await Promise.all(people.map(shown));
  for (const [i, p] of people.entries())
    for (const [h, k] of p.open) {
      const now = before[i]!.get(h);
      if (now === undefined)
        p.open.delete(h); // filled in the meantime
      else {
        k.rest = now;
      }
    }
  busy = true;
  const run = people.map(traffic);
  await sleep(2500 + 700 * (n % 4));
  // the public page during the pause
  let page = 0,
    pages = 0,
    watch = true;
  const visitor = (async () => {
    while (watch) {
      pages++;
      if (
        await fetch(`${BASE}/`).then(
          async (r) => r.ok && (await r.text()).length > 100,
          () => false,
        )
      )
        page++;
      await sleep(200);
    }
  })();
  const t0 = Date.now(),
    old = server;
  old.kill(how as NodeJS.Signals);
  await gone(old);
  const stopped = Date.now() - t0;
  startServer();
  const back = await up(240_000),
    ms = Date.now() - t0;
  busy = false;
  await Promise.all(run);
  watch = false;
  await visitor;
  check(`restart ${n + 1} (${how}): the server is back`, back, { seconds: ms / 1000, stopping: stopped / 1000 });
  if (!back) break;
  offline.push({ how, ms });
  check(`restart ${n + 1}: the page stayed open`, page === pages, { page, pages });
  let wanted = 0,
    lost: unknown[] = [],
    strange: unknown[] = [];
  for (const p of people) {
    const now = await shown(p),
      took = ((await p.api.get('/api/me')).me.removed ?? []) as { hash: string }[];
    for (const [h, k] of p.open) {
      wanted++;
      const r = now.get(h);
      if (r === undefined) {
        lost.push({ person: p.i, order: h.slice(0, 8), told: took.some((t) => t.hash === h) });
        p.open.delete(h);
      } else if (r > k.rest + 1e-9) strange.push({ grew: h.slice(0, 8), from: k.rest, to: r });
      else k.rest = r;
    }
    for (const h of now.keys())
      if (p.cancelled.has(h)) strange.push({ back: h.slice(0, 8) });
      else if (!p.open.has(h) && p.unsure === 0 && !before[p.i]!.has(h)) strange.push({ unknown: h.slice(0, 8) });
  }
  compared += wanted; // at the full hour the long markets end and nothing waits for a moment
  check(`restart ${n + 1}: every waiting order is still there`, lost.length === 0, { wanted, lost });
  check(`restart ${n + 1}: nothing came back, grew or appeared`, strange.length === 0, strange);
  for (let k = 0; k < 20; k++) {
    // trading goes on: the first order after the restart
    const r = await market(people[0]!, 'btc-1h'),
      x = r && (await place(people[0]!, r, 'YES', 'BUY', 0.02, 60, true));
    if (x) break;
    await sleep(500);
  }
  say(`orders are accepted again after ${(Date.now() - t0) / 1000} s`);
}

// ---- the end: no order left, everything settled, every number equals the blockchain
for (const p of people)
  for (const [h] of await shown(p)) await cancel(p, { hash: h, round: '', rest: 0 }).catch(() => 0);
for (const p of people)
  for (const o of (await p.api.get('/api/me')).me.orders as any[]) await p.api.cancel(o.roundId, o.hash).catch(() => 0);
const chain = new LedgerReader(new rpc.Server(RPC), people[0]!.api.config.contract);
for (const p of people) {
  let me: any,
    on = 0n,
    ok = false;
  for (let k = 0; k < 40 && !ok; k++) {
    me = (await p.api.get('/api/me')).me;
    on = await chain.balance(p.w.address);
    ok =
      Number(me.balance.settling) === 0 &&
      Number(me.balance.inOrders) === 0 &&
      BigInt(Math.round(Number(me.balance.confirmed) * 1e7)) === on;
    if (!ok) await sleep(3000);
  }
  check(`person ${p.i}: balance equals the blockchain, nothing stuck in orders`, ok, {
    balance: me.balance,
    chain: String(on),
    orders: me.orders.length,
  });
  // the transaction of a trade that settled while the server was away is looked up every two minutes (src/beta/links.ts)
  let tr: any[] = [];
  for (let k = 0; k < 50; k++) {
    tr = (await p.api.get('/api/me/trades?limit=100')).rows;
    if (tr.every((x) => x.tx)) break;
    await sleep(4000);
  }
  const ids = new Set(tr.map((x) => x.fillId + x.outcome));
  check(
    `person ${p.i}: every trade once, each with its transaction`,
    tr.length > 0 &&
      ids.size === tr.length &&
      tr.every((x) => x.state === 'SETTLED' && /^[0-9a-f]{64}$/.test(x.tx ?? '')),
    { trades: tr.length, different: ids.size, open: tr.filter((x) => x.state !== 'SETTLED').length },
  );
}
const h = (await (await fetch(`http://127.0.0.1:${PORT}/api/health`)).json()) as { alarms: number };
// rounds of a time in which the copy was switched off are paid late and raise an alarm at the first start; the alarms of this run's last start count
check('no alarms', h.alarms === 0, h);
check('waiting orders were compared after most restarts', compared > RESTARTS * 5, { compared });
check('half-filled orders were part of the test', halves > 0, { halves });
say(
  `orders sent ${sent}, refused ${refused}, answered "short update" ${away}, not certain ${people.reduce((n, p) => n + p.unsure, 0)}`,
);
say(`offline ${offline.map((o) => `${o.how}=${(o.ms / 1000).toFixed(1)}s`).join(' ')}`);
say(`END ${fail ? 'NOT PASSED' : 'PASSED'} ${pass}/${pass + fail}`);
server!.kill('SIGTERM');
await gone(server!);
process.exit(fail ? 1 : 0);
