// LIVE trial of trading during a game on the TEST COPY of the beta: real Testnet transactions, but a SIMULATED game (this program plays the data source: price, score, result). New people trade before and during the game; one of them always knows of a basket before the price does.
//   BASE=https://<test copy> TEST_LOGIN_PRIVATE=<pem> LEAD_S=480 GAME_S=420 node --import tsx scripts/beta-game-live.ts      (the test copy reads PREDICT_API_BASE=https://<this service>/testnet)
import fs from 'node:fs';
import { createServer } from 'node:http';
import { sign, randomBytes } from 'node:crypto';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { Nostrax, quoteBuy, quoteSell, hex, unhex, type Wallet } from '../web/client/nostrax.js';
import { LedgerReader } from '../src/onchain/ledgerReader.js';
import { redact } from '../src/redact.js';
const BASE = process.env['BASE']!,
  PEM = process.env['TEST_LOGIN_PRIVATE']!.replace(/\\n/g, '\n'),
  LEAD = Number(process.env['LEAD_S'] ?? '480'),
  LEN = Number(process.env['GAME_S'] ?? '420');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = randomBytes(3).toString('hex');
// ---- the simulated game
const src = JSON.parse(
    fs.readFileSync(
      ['scripts/nba_resolved.json', 'fixtures/predict/nba_resolved.json'].find((x) => fs.existsSync(x))!,
      'utf8',
    ),
  ),
  done = ([] as any[]).concat(src.data ?? src).find((c) => /orl-atl/.test(c.slug));
const T = Math.ceil(Date.now() / 1000) + LEAD,
  END = T + LEN,
  RESULT = END + 40;
const iso = (s: number) => new Date(s * 1000).toISOString();
const et = (s: number) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(s * 1000);
const slug = `nba-orl-atl-${iso(T).slice(0, 10)}`,
  winner = 2; /* ATL, as in the real record */
/** price of the first side: calm noise, and every 40 s a jump of about 10 cents that only the insider sees coming */
const steps = Math.ceil((LEN + LEAD) / 2) + 60,
  path: number[] = [];
{
  let s = 7,
    p = 0.5;
  const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < steps; i++) {
    const t = i * 2 - LEAD;
    if (t > 0 && t % 40 === 20) p += (p > 0.72 ? -1 : p < 0.28 ? 1 : rnd() < 0.5 ? -1 : 1) * (0.08 + rnd() * 0.05);
    else p += (rnd() - 0.5) * 0.008;
    p = Math.max(0.1, Math.min(0.9, p));
    path.push(p);
  }
}
const priceAt = (ms: number) => path[Math.max(0, Math.min(steps - 1, Math.floor((ms / 1000 - T + LEAD) / 2)))]!;
const jumpAts = Array.from({ length: Math.floor(LEN / 40) }, (_, k) => (T + 20 + k * 40) * 1000).filter(
  (ms) => ms < (END - 15) * 1000,
);
let asked = 0;
const record = () => {
  const now = Date.now() / 1000,
    over = now >= END,
    dec = now >= RESULT,
    p = priceAt(Date.now());
  const c = structuredClone(done);
  Object.assign(c, {
    slug,
    startsAt: iso(T),
    endsAt: iso(END),
    createdAt: iso(T - 86_400),
    publishedAt: iso(T - 86_000),
    status: dec ? 'RESOLVED' : 'OPEN',
  });
  const text = (d: string) =>
    d
      .replace(/scheduled for [^(]+ET/, `scheduled for ${et(T)} at 7:00 PM ET`)
      .replace(/start by [^,]+,[^,]+,[^,]+, 11:59 PM ET/, `start by ${et(T + 2 * 86_400)}, 11:59 PM ET`);
  c.description = text(c.description);
  const f = Math.max(0, Math.min(1, (now - T) / LEN));
  const sb = c.variantDetails.sports.scoreboard;
  sb.score = sb.score.map((x: any) => ({ ...x, score: Math.floor(x.score * f) }));
  Object.assign(sb, {
    isLive: now >= T && !over,
    finished: over,
    period: over ? 'VFT' : `Q${Math.min(4, 1 + Math.floor(f * 4))}`,
  });
  if (now < T) c.variantDetails.sports.scoreboard = null;
  for (const m of c.markets) {
    m.description = text(m.description);
    m.status = dec ? 'RESOLVED' : 'REGISTERED';
    m.tradingStatus = over ? 'CLOSED' : 'OPEN';
    m.resolvedAt = dec ? iso(RESULT) : null;
    if (!dec) m.resolution = null;
    for (const o of m.outcomes) {
      const own = o.indexSet === 1 ? p : 1 - p;
      if (!dec) {
        o.settlementStatus = null;
        o.payoutPerShare = null;
        o.status = null;
      }
      o.bestBid = over ? null : { price: Math.round((own - 0.01) * 1000) / 1000, size: 500 };
      o.bestAsk = over ? null : { price: Math.round((own + 0.01) * 1000) / 1000, size: 500 };
    }
  }
  return c;
};
createServer((q, s) => {
  asked++;
  const u = new URL(q.url ?? '/', 'http://x'),
    p = u.pathname.replace(/^\/testnet/, '');
  const j = (b: unknown, st = 200) => {
    s.writeHead(st, { 'content-type': 'application/json' });
    s.end(JSON.stringify(b));
  };
  if (p === '/v1/tags') return j({ data: [{ id: '1', name: 'NBA' }] });
  if (p === '/v1/categories') return j({ data: Date.now() / 1000 < T ? [record()] : [], cursor: null });
  if (p === `/v1/categories/${slug}`) return j({ data: record() });
  j({ message: 'SIMULATED data source: unknown address' }, p === '/' ? 200 : 404);
}).listen(Number(process.env['PORT'] ?? '8080'));
console.log(`SIMULATED game ${slug}: start ${iso(T)}, end ${iso(END)}, result ${iso(RESULT)}`);
// ---- the people
const e = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (sub: string) => {
  const n = Math.floor(Date.now() / 1000),
    m = `${e({ alg: 'ES256' })}.${e({ iss: 'nostrax-test', aud: 'nostrax-beta', sub, iat: n, exp: n + 3600 })}`;
  return `${m}.${sign('sha256', Buffer.from(m), { key: PEM, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
};
let pass = 0,
  fail = 0;
const check = (name: string, ok: boolean, seen: unknown = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${redact(JSON.stringify(seen) ?? '').slice(0, 300)}`);
};
const code = async (f: () => Promise<unknown>) => {
  try {
    await f();
    return 'accepted';
  } catch (x) {
    return (x as { code?: string }).code ?? String((x as Error).message).slice(0, 80);
  }
};
let key = '';
for (;;) {
  try {
    const c = (await (await fetch(`${BASE}/api/config`)).json()) as any;
    const m = c.markets.find((x: any) => x.kind === 'event' && x.startsS === T);
    if (m) {
      key = m.key;
      check('the simulated game is listed for trading during the game', m.endS > T + 600 && m.open, {
        key,
        endS: m.endS - T,
      });
      break;
    }
  } catch {
    /* the test copy is still starting */
  }
  if (Date.now() / 1000 > T - 60) {
    console.log('GAME TRIAL NOT RUN: the test copy did not list the game in time');
    await sleep(1e9);
  }
  await sleep(3000);
}
const people = await Promise.all(
  ['anna', 'ben', 'insider'].map(async (n) => {
    const kp = Keypair.random(),
      id = `game-${run}-${n}`,
      api = new Nostrax(BASE, async () => token(id));
    await api.init();
    const w: Wallet = { address: kp.publicKey(), signHash: async (h) => '0x' + hex(kp.sign(Buffer.from(unhex(h)))) };
    await api.post('/api/username', { username: `g_${run}_${n}` });
    await api.onboard(w, `test:${id}`, () => undefined);
    return { n, api, w };
  }),
);
const [anna, ben, insider] = people as [(typeof people)[0], (typeof people)[0], (typeof people)[0]];
const get = async () => await anna.api.get(`/api/market?market=${key}`);
const until = () => Math.floor(Date.now() / 1000) + 600;
const rid = (await get()).rounds[0].id;
const trade = async (p: typeof anna, side: 'BUY' | 'SELL', out: 'YES' | 'NO', x: number) => {
  const b = (await get()).rounds[0].book,
    q = side === 'BUY' ? quoteBuy(b, out, x) : quoteSell(b, out, x);
  if (!q) return { status: 'no offer', ms: 0, price: 0 };
  const t = Date.now();
  let status = '';
  const shares = side === 'BUY' ? (q as any).shares : x;
  const c = await code(async () => {
    status = (await p.api.order({ roundId: rid, endS: until(), outcome: out, side, price: q.limit, shares })).status;
  });
  return { status: c === 'accepted' ? status : c, ms: Date.now() - t, price: q.limit };
};
const before = await trade(anna!, 'BUY', 'YES', 20);
check('before the game an order is filled without a wait', before.status === 'FILLED' && before.ms < 2500, before);
const lim = await ben.api.order({
  roundId: rid,
  endS: until() + 900,
  outcome: 'YES',
  side: 'BUY',
  price: 0.2,
  shares: 10,
  tif: 'GTC',
});
check('a waiting order is accepted before the game', lim.status === 'RESTING', lim.status);
await sleep(Math.max(0, (T + 4) * 1000 - Date.now()));
check('waiting orders are gone when the game starts', (await ben.api.get('/api/me')).me.orders.length === 0);
{
  let m: any;
  for (let i = 0; i < 20; i++) {
    m = await get();
    if (m.rounds[0].book?.asks.length && m.event.game?.live) break;
    await sleep(500);
  }
  check(
    'trading stays open, the score is live, offers are back',
    m.event.open && m.event.holdMs === 3000 && m.event.game?.live === true && m.rounds[0].book.asks.length > 0,
    m.event,
  );
}
// normal trades and the insider at the same time
const normal: Awaited<ReturnType<typeof trade>>[] = [],
  sold: typeof normal = [],
  sn: { edge: number; filled: number; want: string; got: string }[] = [];
let empty = 0,
  looks = 0;
const gaps: number[] = [];
await Promise.all([
  (async () => {
    while (Date.now() < (END - 25) * 1000) {
      const b = await get().catch(() => null);
      const k = b?.rounds[0].book;
      looks++;
      if (!k?.asks.length || !k?.bids.length) empty++;
      else gaps.push(Math.abs((k.asks[0].price + k.bids[0].price) / 2 - priceAt(Date.now())));
      await sleep(1000);
    }
  })(),
  (async () => {
    for (let i = 0; Date.now() < (END - 30) * 1000; i++) {
      normal.push(await trade(i % 2 ? ben : anna!, 'BUY', i % 3 ? 'NO' : 'YES', 10));
      if (i % 4 === 3) {
        const r = (await anna!.api.get('/api/me')).me.positions.find((z: any) => z.roundId === rid),
          h = Math.floor(Number(r?.shares?.YES ?? 0) / 3);
        if (h > 5) sold.push(await trade(anna!, 'SELL', 'YES', h));
      }
      await sleep(6000);
    }
  })(),
  (async () => {
    /* sees every basket one second before the price: takes the old offer */ for (const at of jumpAts) {
      await sleep(Math.max(0, at - 1000 - Date.now()));
      const now = priceAt(at - 1000),
        next = priceAt(at + 500),
        out = next > now ? 'YES' : 'NO';
      const pos0 = (await insider.api.get('/api/me')).me;
      const r = await trade(insider, 'BUY', out, 25);
      const fair = out === 'YES' ? next : 1 - next;
      const filled = r.status === 'FILLED' || r.status === 'PARTIAL' ? 1 : 0;
      void pos0;
      sn.push({ edge: r.price ? fair - r.price : 0, filled, want: out, got: r.status });
    }
  })(),
]);
const st = (l: { status: string }[]) =>
  l.reduce((a: Record<string, number>, x) => ({ ...a, [x.status]: (a[x.status] ?? 0) + 1 }), {});
const fl = normal.filter((x) => x.status === 'FILLED');
console.log('normal', JSON.stringify(st(normal)), 'sales', JSON.stringify(st(sold)), 'insider', JSON.stringify(sn));
check('normal orders are filled during the game', fl.length >= normal.length * 0.5 && fl.length > 5, {
  filled: fl.length,
  of: normal.length,
});
check(
  'every filled order waited about 3 seconds',
  fl.every((x) => x.ms >= 2900 && x.ms < 8000),
  { min: Math.min(...fl.map((x) => x.ms)), max: Math.max(...fl.map((x) => x.ms)) },
);
check(
  'selling works during the game',
  sold.some((x) => x.status === 'FILLED'),
  st(sold),
);
const good = sn.filter((x) => x.edge > 0.02);
check('the insider never gets an old price', good.length >= 3 && good.every((x) => !x.filled), {
  tries: sn.length,
  worthwhile: good.length,
  filled: good.filter((x) => x.filled).length,
});
gaps.sort((a, b) => a - b);
check('our offers follow the price', gaps[Math.floor(gaps.length / 2)]! < 0.03, {
  medianDistance: gaps[Math.floor(gaps.length / 2)]?.toFixed(4),
  secondsWithoutOffers: empty,
  of: looks,
});
// the end
await sleep(Math.max(0, (END + 6) * 1000 - Date.now()));
const m2 = await get();
check('trading ends with the game', !m2.event.open && m2.event.game?.finished === true, m2.event);
check(
  'an order after the end is refused',
  (await code(() =>
    anna!.api.order({ roundId: rid, endS: until(), outcome: 'YES', side: 'BUY', price: 0.5, shares: 5 }),
  )) !== 'accepted',
);
let paid = 0;
for (let k = 0; k < 200 && !paid; k++) {
  const m = await get().catch(() => null);
  if (m?.event.winner) {
    paid = Date.now() / 1000;
    check('the right side won', m.event.winner === (winner === 2 ? 'NO' : 'YES'), m.event.winner);
  } else await sleep(2000);
}
check('decided and paid without anybody doing anything', paid > 0, {
  secondsAfterResult: Math.round(paid - RESULT),
  secondsBeforeLatestEnd: Math.round(m2.rounds[0].endS - paid),
});
await sleep(4000);
const cfg = anna!.api.config,
  chain = new LedgerReader(
    new rpc.Server(process.env['PM_RPC_URL'] ?? 'https://soroban-testnet.stellar.org'),
    cfg.contract,
  );
for (const p of people) {
  const me = (await p.api.get('/api/me')).me,
    res = (await p.api.get('/api/me/results')).rows,
    on = await chain.balance(p.w.address),
    pnl = res.reduce((a: number, x: any) => a + Math.round(Number(x.pnl) * 1e7), 0);
  check(
    `${p.n}: page, profit and blockchain agree to the last digit`,
    BigInt(Math.round(Number(me.balance.confirmed) * 1e7)) === on &&
      on === 10_000_000_000n + BigInt(pnl) &&
      me.positions.length === 0,
    { chain: String(on), pnl: pnl / 1e7 },
  );
  const tr = (await p.api.get('/api/me/trades')).rows;
  check(
    `${p.n}: every trade is on Stellar`,
    tr.every((x: any) => x.state === 'SETTLED' && x.tx),
    { trades: tr.length, example: tr[0]?.tx },
  );
}
const h = await anna!.api.get('/api/health');
check('no alarms', h.alarms === 0 && h.ok, h);
console.log(
  `GAME TRIAL ${fail ? 'NOT PASSED' : 'PASSED'} ${pass}/${pass + fail} (simulated game, real Testnet trades; the data source was asked ${asked} times) bot ${JSON.stringify(await anna!.api.get('/api/bot')).slice(0, 500)}`,
);
await sleep(1e9);
