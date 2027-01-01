// Starts the beta. All settings and Testnet keys come from environment variables (deploy/beta/README.md); nothing secret is logged.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { cpuProfile } from './profile.js';
import { disk, packFinished } from './archive.js';
import { receiptSeed, receiptSigner } from '../check/receipt.js';
import path from 'node:path';
import fs from 'node:fs';
import pg from 'pg';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { RegistryStore } from '../registry/store.js';
import { acquireRunnerLock, ORDER_ENTRY_LOCK } from '../lifecycle/runnerLock.js';
import { SdkTransport } from '../onchain/sdkTransport.js';
import { failoverServer } from '../onchain/failoverRpc.js';
import { LedgerReader } from '../onchain/ledgerReader.js';
import { RoundChain } from '../rounds/chain.js';
import { PgLockStore } from '../orderentry/locks.js';
import { networkIdOf, TESTNET_PASSPHRASE, keyFromSeed, type Domain } from '../clob/message.js';
import { log, redact } from '../redact.js';
import { FEEDS, feedsOf, type Feed } from '../oracle/coins.js';
import { pastSigma } from './fair.js';
import { binanceCloses, binanceHistory } from '../oracle/sources.js';
import { Marks, MinuteFeed, readMark } from '../oracle/feeds.js';
import { BetaDb } from './db.js';
import { PriceFeed } from './prices.js';
import { market, botKeyName, botSeed, type Market } from './markets.js';
import { BetaApp, LEN, SLOTS, KEEP, TAKER_BPS } from './app.js';
import { Bot } from './bot.js';
import { EventDesk, type Group } from './events.js';
import { PolygonPayouts, PolymarketClient, isPolySlug } from '../provider/polymarket.js';
import { PredictClient } from '../provider/client.js';
import { RequestScheduler } from '../provider/scheduler.js';
import { Onboarder } from './onboard.js';
import { Funds } from './funds.js';
import { LocalLogin } from './localLogin.js';
import { findLinks } from './links.js';
import { TokenVerifier, type Issuer } from './auth.js';
import { BetaHttp } from './http.js';
const need = (k: string): string => {
  const v = process.env[k];
  if (!v) {
    console.error(`setting ${k} is missing`);
    process.exit(2);
  }
  return v;
};
const opt = (k: string, d: string) => process.env[k] || d;
const world = JSON.parse(need('BETA_WORLD')) as {
  contract: string;
  /** Reflector's contract on Stellar */
  oracle: string;
  /** keeps the start prices of one-day rounds */
  notebook?: string;
  asset: { code: string; issuer: string };
  markets: Parameters<typeof market>[0][];
};
const markets = world.markets.map(market);
const keys = JSON.parse(need('BETA_KEYS')) as Record<string, string>;
delete process.env['BETA_KEYS'];
const kp = (n: string) => {
  const s = keys[n];
  if (!s) {
    console.error(`key ${n} is missing`);
    process.exit(2);
  }
  return Keypair.fromSecret(s);
};
const rpcUrl = need('PM_RPC_URL'),
  dbUrl = need('DATABASE_URL');
const domain: Domain = { networkId: networkIdOf(TESTNET_PASSPHRASE), contractId: world.contract, tag: 'PMORDER3' };
// a new world gets its own database on the same server; an existing one is never touched
if (opt('CREATE_DATABASE', '') === '1') {
  const u = new URL(dbUrl),
    name = u.pathname.slice(1);
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(name)) {
    console.error('unusable database name');
    process.exit(2);
  }
  u.pathname = '/postgres';
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  if (!(await c.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount) {
    await c.query(`CREATE DATABASE ${name}`);
    log('info', `database ${name} created`);
  }
  await c.end();
}
/** how long each part of the start took: the pause of an update is this, plus the change of the container */
const laps: string[] = [];
let lapAt = Date.now();
const lap = (name: string) => {
  laps.push(`${name}=${Date.now() - lapAt}ms`);
  lapAt = Date.now();
};
// another copy may still be finishing (new version being installed): wait for it, never run two
let lock = null;
for (let i = 0; i < 90 && !lock; i++) {
  lock = await acquireRunnerLock(
    dbUrl,
    () => {
      log('error', 'database lock lost, stopping');
      process.exit(4);
    },
    ORDER_ENTRY_LOCK,
  );
  if (!lock) await new Promise((r) => setTimeout(r, 1000));
}
if (!lock) {
  console.error('another copy is running');
  process.exit(3);
}
lap('lock');
const store = RegistryStore.connect(dbUrl);
await store.migrate();
const db = new BetaDb(store.pool);
await db.migrate();
lap('database');
const journalDir = opt('JOURNAL_DIR', '/data/journals');
fs.mkdirSync(journalDir, { recursive: true });
// public connection first, the provider with a key (PM_RPC_URL) as backup; RPC_MAIN=off uses only the provider
const mainRpc = opt('RPC_MAIN', 'https://soroban-testnet.stellar.org');
const net =
  mainRpc === 'off'
    ? null
    : failoverServer(mainRpc, rpcUrl, { onSwitch: (to, why) => log('warn', `network connection: now ${to} (${why})`) });
const server = net?.server ?? new rpc.Server(rpcUrl, { timeout: 15_000 }),
  reader = new LedgerReader(server, world.contract);
const subs = Object.keys(keys).filter((k) => /^sub\d+$/.test(k));
const transport = new SdkTransport({
  configDir: '/nonexistent',
  contractId: world.contract,
  server,
  readSource: subs[0]!,
  feeSource: 'sponsor',
  keySource: (n) => keys[n],
  pollMs: 1000,
  usedDurability: 'temporary',
});
const payer = kp('payer'),
  sponsor = kp('sponsor');
const groups = opt('EVENTS', '')
  .split(',')
  .filter((x): x is Group => x === 'sports' || x === 'politics');
/* this key can only decide sports and politics: the contract refuses it for the crypto rounds */
const resolver = groups.length ? kp('resolver') : null;
const chain = new RoundChain(server, world.contract, {
  payer: () => payer,
  ...(resolver ? { resolver: () => resolver } : {}),
});
const feed = new PriceFeed(undefined, (s) => log('warn', s));
feed.start();
const minutes = new MinuteFeed((s) => log('warn', s));
minutes.start();
/* the last 15 minutes, so that the estimate works right after a restart */
for (const c of FEEDS)
  void (async () => {
    for (let k = 0; k < 5; k++)
      try {
        const t = Math.floor(Date.now() / 1000);
        feed.book.fill(c, await binanceCloses(c, t - 900, t - 1));
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 2000));
      }
  })();
const app = new BetaApp({
  gameHoldMs: Number(opt('GAME_HOLD_MS', '3000')),
  pool: store.pool,
  db,
  domain,
  markets,
  submitters: subs,
  transport,
  chain: { balance: (a) => reader.balance(a), shares: (m, a, o) => reader.shares(m, a, o) },
  journalDir,
  locks: new PgLockStore(store.pool),
  prices: feed.book,
  marks: new Marks(
    async (c, at) =>
      (await readMark(server, world.oracle, c, at)) ??
      /* a start price that Reflector has forgotten */
      (world.notebook && Date.now() / 1000 - at > 3600 ? readMark(server, world.notebook, c, at) : null),
  ),
  notebook: chain,
  minutes,
  rounds: chain,
  closeLeadS: Number(opt('CLOSE_LEAD_S', '30')),
});
const grant = BigInt(opt('GRANT_USD', '1000')) * 10_000_000n,
  onboard = new Onboarder(
    { server, contractId: world.contract, asset: world.asset, sponsor, faucet: kp('faucet'), grantUnits: grant },
    db,
  );
try {
  const n = await onboard.reopenEmpty((a) => reader.balance(a));
  if (n) log('info', `${n} account(s) without test dollars go back to the setup`);
} catch (e) {
  log('warn', `empty accounts not checked: ${redact(e).slice(0, 160)}`);
}
lap('accounts');
const seed = need('BETA_BOT_SEED');
delete process.env['BETA_BOT_SEED']; // sports and politics: Predict.fun is only read (one shared, slow request queue); nothing is ever sent there
const ingame = Math.min(2, Number(opt('INGAME', '0')));
/* games with trading during the game at the same time; 0 = trading ends at the start */
/* politics markets open at the same time (one market maker bot each, all on one account) */ const politicsMax =
  Math.max(1, Math.min(3, Number(opt('POLITICS_MAX', '1')) || 1));
/* TREND=1: what is trending on both sites (D-098); TREND=look: only writes that list to the log */
const trend = opt('TREND', ''),
  trendMax = (g: Group) => Math.max(1, Math.min(20, Number(opt(`TREND_${g.toUpperCase()}`, '10')) || 10)),
  trendOn = trend === '1',
  /* dates or names of one question */
  trendParts = Math.max(1, Math.min(10, Number(opt('TREND_PARTS', '5')) || 5)),
  /* open markets of a group, each with its own market maker bot: a game has a winner and a spread, a question several dates; twice the places, because traded markets stay */
  trendCap = (g: Group) => (g === 'sports' ? 4 * trendMax(g) : trendMax(g) * (trendParts + 2));
let desk: EventDesk | null = null;
if (groups.length) {
  const base = opt('PREDICT_API_BASE', 'https://api.predict.fun'),
    apiKey = process.env['PREDICT_API_KEY'];
  /* politics from Polymarket (read-only, no key): POLITICS_SOURCE=polymarket; markets listed before keep their own source until they are paid */
  const poly = opt('POLITICS_SOURCE', 'predict') === 'polymarket',
    usable = !!apiKey || /testnet/.test(base);
  if (!usable) log('warn', 'PREDICT_API_KEY is missing: no markets from this source');
  if (usable || poly || trend) {
    const pm = new PolymarketClient(
      new RequestScheduler({
        baseUrl: 'https://gamma-api.polymarket.com',
        rpm: 200,
        fetchImpl: (u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(20_000) }),
      }),
      new PolygonPayouts(),
    );
    const client = new PredictClient(new RequestScheduler({ baseUrl: base, ...(apiKey ? { apiKey } : {}), rpm: 110 }));
    /* the limit for everything together is 150 a minute */
    const sport = opt('EVENT_SPORT', 'NBA'),
      pins = {
        ...(process.env['PIN_SPORTS'] ? { sports: process.env['PIN_SPORTS'] } : {}),
        ...(process.env['PIN_POLITICS'] ? { politics: process.env['PIN_POLITICS'] } : {}),
      };
    desk = new EventDesk({
      app,
      chain,
      store: db,
      groups,
      pin: pins,
      max: { politics: politicsMax },
      ...(trend
        ? {
            trend: {
              max: { sports: trendMax('sports'), politics: trendMax('politics') },
              parts: trendParts,
              cap: { sports: trendCap('sports'), politics: trendCap('politics') },
              look: !trendOn,
              own: new Set(groups.map((g) => kp(botKeyName(g)).publicKey())),
            },
          }
        : {}),
      ...(ingame
        ? {
            inGame: {
              max: ingame,
              tradeS: Number(opt('GAME_TRADE_S', '18000')),
              resultAfterS: Number(opt('GAME_RESULT_AFTER_S', '5400')),
              minLeadS: Number(opt('GAME_MIN_LEAD_S', '1800')),
            },
          }
        : {}),
      ...(sport === 'NBA' ? {} : { league: () => true }),
      ...(opt('GAME_WATCH', '0') === '1' ? { watch: true } : {}),
      provider: {
        byCondition: (id) => pm.byCondition(id),
        trending: async (g) => {
          const failed = (who: string) => (e: unknown) => {
            log('warn', `trending: ${who} did not answer: ${redact(e).slice(0, 160)}`);
            return null;
          };
          const first = async () => {
            const tag = (await client.tags()).find((t) => t.name === (g === 'sports' ? 'Sports' : 'Politics'));
            if (!tag) throw new Error('topic not found');
            return client.trending([tag.id]);
          };
          const [predict, both] = await Promise.all([
            usable ? first().catch(failed('A')) : [],
            pm.trending(g).catch(failed('B')),
          ]);
          return { predict, poly: both };
        },
        book: (id) => client.orderbook(id),
        category: async (s) => {
          if (isPolySlug(s)) return pm.category(s);
          if (!usable) throw new Error('no key for this source');
          return (await client.category(s)).cat;
        },
        open: async (g) => {
          if (g === 'politics' && poly) return pm.open();
          if (!usable) return [];
          const name = g === 'politics' ? 'Politics' : sport,
            tag = (await client.tags()).find((t) => t.name === name);
          if (!tag) throw new Error(`no tag ${name}`);
          return (await client.categories({ status: 'OPEN', tagIds: [tag.id], first: 100 })).categories;
        },
      },
    });
    await desk.load();
  }
}
lap('events');
const bots = markets.map((m) => ({
  market: m,
  id: m.key === 'btc-sol' ? 'market-maker' : `market-maker-${m.key}`,
  address: kp(botKeyName(m.key)).publicKey(),
  key: keyFromSeed(botSeed(seed, m.key)),
}));
const eventBots = desk
  ? groups.map((g) => ({
      group: g,
      id: `market-maker-${g}`,
      address: kp(botKeyName(g)).publicKey(),
      key: keyFromSeed(
        botSeed(seed, `${opt('BOT_KEY_TAG', '')}${g}` /* a test copy has market makers with keys of their own */),
      ),
    }))
  : [];
log(
  'info',
  `started: ${JSON.stringify(await app.start([...bots, ...eventBots].map((b) => ({ id: b.id, address: b.address, tradingKey: b.key.publicKey }))))}`,
);
lap('orders and balances');
desk?.start();
/* how much the prices moved in the last hours (1-hour rounds) or days (1-day rounds), read again every five minutes */
const moved = new Map<Feed, { at: number; closes: number[] }>(),
  longFeeds = [...new Set(markets.filter((m) => m.lengthS > LEN).flatMap((m) => feedsOf(m.pair)))];
const readMoves = () => {
  for (const c of longFeeds)
    void binanceHistory(c)
      .then((closes) => moved.set(c, { at: Date.now(), closes }))
      .catch((e) => log('warn', `price history of ${c}: ${redact(e).slice(0, 120)}`));
};
if (longFeeds.length) {
  readMoves();
  setInterval(readMoves, 300_000);
}
const longPlan = (m: Market) => {
  const day = m.lengthS === 86_400,
    coin = feedsOf(m.pair)[0]!;
  let seen = 0,
    s: number | null = null;
  return {
    scale: day ? 1 : 0.8,
    sigma: () => {
      const h = moved.get(coin);
      if (!h || Date.now() - h.at > 3_600_000) return null;
      if (h.at !== seen) {
        seen = h.at;
        s = pastSigma(h.closes, 300, day ? 86_400 : 10_800);
      }
      return s;
    },
    move: 0.008,
    minMs: 3000,
    keepMs: day ? 600_000 : 120_000,
    nextLeadS: day ? 3600 : 900,
  };
};
const mms = (
  opt('BOT', '1') === '1' &&
  opt('BOT_ROUNDS', '1') ===
    '1' /* 0: a test copy that shares the accounts of these market makers with the live service */
    ? bots
    : []
).map((b) => ({
  ...b,
  bot: new Bot({
    app,
    market: b.market,
    domain,
    accountId: b.id,
    address: b.address,
    key: b.key,
    maxDayLossUsd: Number(opt('BOT_MAX_DAY_LOSS', '20000')),
    quotes: {
      sizeUsd: Number(opt('BOT_SIZE', '250')),
      maxRoundLossUsd: Number(opt('BOT_ROUND_LOSS', '2500')),
      /* no offers in the last seconds; as long as the stop for orders */
      stopS: Number(opt('CLOSE_LEAD_S', '30')),
      halfSpread: Number(opt('BOT_HALF_SPREAD', '0.01')),
      ...(b.market.lengthS > LEN ? { halfSpread: 0.015, levels: 2 } : {}),
    },
    ...(b.market.lengthS > LEN ? { long: longPlan(b.market) } : {}),
  }),
}));
const counters: Record<Group, { n: number }> = { sports: { n: 0 }, politics: { n: 0 } };
const eventMms = (opt('BOT', '1') === '1' ? eventBots : []).flatMap((b) =>
  Array.from({ length: trendOn ? trendCap(b.group) : b.group === 'politics' ? politicsMax : 1 }, (_x, i) => ({
    ...b,
    slot: i,
    bot: new Bot({
      app,
      ...(trendOn ? { counter: counters[b.group] } : { lane: i as 0 | 1 | 2 }),
      market: () => {
        const e = trendOn
            ? desk!.slot(b.group, i)
            : b.group === 'politics'
              ? desk!.openAll('politics')[i]
              : desk!.open(b.group),
          p = e && desk!.ref(e);
        return e && p != null
          ? {
              round: { id: e.id, startS: e.listedS, endS: e.cutoffS, market: e },
              p,
              /* further dates and spreads: smaller offers */
              scale: trendOn && (e.hot ?? 0) % 1 > 0.001 ? 0.4 : 1,
            }
          : null;
      },
      domain,
      accountId: b.id,
      address: b.address,
      key: b.key,
      maxDayLossUsd: Number(opt('BOT_MAX_DAY_LOSS', '20000')),
      quotes: { sizeUsd: 250, maxRoundLossUsd: 5000, halfSpread: 0.02, stopS: 120, minPrice: 0.01 },
    }),
  })),
); // During a game: smaller, wider and only with a price that is a few seconds old. One bot per game, all on the account of the sports market maker.
const gameMms = (opt('BOT', '1') === '1' && ingame ? eventBots.filter((b) => b.group === 'sports') : []).flatMap((b) =>
  Array.from({ length: ingame }, (_x, i) => ({
    ...b,
    bot: new Bot({
      app,
      ...(trendOn ? { counter: counters.sports } : { lane: (i + 1) as 1 | 2 }),
      market: () => {
        const e = desk!.inPlay()[i],
          p = e && desk!.gameRef(e);
        return e && p != null ? { round: { id: e.id, startS: e.listedS, endS: e.cutoffS, market: e }, p } : null;
      },
      domain,
      accountId: b.id,
      address: b.address,
      key: b.key,
      maxDayLossUsd: Number(opt('BOT_MAX_DAY_LOSS', '20000')),
      quotes: {
        sizeUsd: 50,
        maxRoundLossUsd: 1000,
        halfSpread: 0.03,
        levels: 2,
        levelStep: 0.02,
        stopS: 120,
        minPrice: 0.02,
      },
    }),
  })),
);
const allMms = [...mms, ...eventMms, ...gameMms];
mms.forEach((m) => m.bot.start(m.market.lengthS > LEN ? 1000 : 250));
eventMms.forEach((m) => m.bot.start(trendOn ? 1000 : 250));
gameMms.forEach((m) => m.bot.start());
for (const a of new Set(allMms.map((m) => m.address)))
  setInterval(
    () =>
      void db
        .scorecard([a], Math.floor(Date.now() / 86_400_000) * 86_400)
        .then((s) => {
          for (const m of allMms) if (m.address === a) m.bot.dayLoss(-Number(s.pnl) / 1e7);
        })
        .catch(() => undefined),
    20_000,
  );
const issuers: Issuer[] = [];
const appId = opt('PRIVY_APP_ID', '');
if (appId && process.env['PRIVY_VERIFICATION_KEY'])
  issuers.push({ iss: 'privy.io', aud: appId.trim(), publicKey: process.env['PRIVY_VERIFICATION_KEY'] });
if (process.env['BETA_TEST_LOGIN_KEY']) {
  issuers.push({
    iss: 'nostrax-test',
    aud: 'nostrax-beta',
    publicKey: process.env['BETA_TEST_LOGIN_KEY'],
    prefix: 'test:',
  });
  log('warn', 'the TEST login is switched on');
}
/* a private copy on one's own computer (scripts/local-start.ts); never together with the real login */
const localKey = process.env['LOCAL_LOGIN_KEY'];
delete process.env['LOCAL_LOGIN_KEY'];
if (localKey && appId) {
  console.error('LOCAL_LOGIN_KEY and PRIVY_APP_ID cannot be used together');
  process.exit(2);
}
const local = localKey ? new LocalLogin(localKey) : null;
if (local) {
  issuers.push(local.issuer);
  log('warn', 'login without a password: for a private copy only');
}
if (!issuers.length) log('warn', 'nobody can log in: the Privy settings are missing');
const auth = new TokenVerifier(issuers, (iss) => app.alarm(`login ${iss} is off: its public key is not readable`));
const privyKeys = async () => {
  if (!appId) return;
  try {
    const r = await fetch(`https://auth.privy.io/api/v1/apps/${encodeURIComponent(appId.trim())}/jwks.json`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok)
      log('info', `Privy login keys: ${auth.setPublished({ iss: 'privy.io', aud: appId.trim() }, await r.json())}`);
  } catch {
    /* the configured key keeps working */
  }
};
void privyKeys();
setInterval(() => void privyKeys(), 3_600_000);
const receipts = receiptSigner(receiptSeed(seed, opt('BOT_KEY_TAG', opt('RAILWAY_SERVICE_NAME', ''))));
const funds = new Funds({ svc: app.svc, chain: onboard, apiKey: (id) => app.apiKey(id), log });
const http = new BetaHttp({
  receipts,
  funds,
  ...(local ? { local } : {}),
  score: (e) => desk?.score(e) ?? null,
  app,
  db,
  auth,
  onboard,
  bots: [
    ...bots.map((b) => ({ ...b, name: b.market.key })),
    ...eventBots.map((b) => ({ ...b, name: b.group as string })),
  ].map((b) => {
    const bot = [...mms, ...eventMms].find((x) => x.id === b.id)?.bot;
    return { market: b.name, address: b.address, ...(bot ? { bot } : {}) };
  }),
  port: Number(opt('PORT', '8080')),
  origins: opt('WEB_ORIGINS', '').split(',').filter(Boolean),
  webDir: opt('WEB_DIR', '/app/web/dist'),
  proxied: !!process.env['RAILWAY_ENVIRONMENT'],
  maxNewPerDay: Number(opt('MAX_NEW_PER_DAY', '1000')),
  maxNewPerIpDay: Number(opt('MAX_NEW_PER_IP_DAY', '10')),
  config: {
    network: 'testnet',
    eventsBy: desk ? 'operator' : null,
    networkId: domain.networkId,
    contract: world.contract,
    oracle: world.oracle,
    asset: world.asset,
    roundLengthS: LEN,
    slots: SLOTS,
    keepDays: KEEP,
    takerFeeBps: TAKER_BPS,
    makerFeeBps: 0,
    minOrderUsd: 1,
    closeLeadS: app.closeLeadS,
    grantUsd: Number(grant / 10_000_000n),
    leaderboardMinRounds: Number(opt('LEADERBOARD_MIN_ROUNDS', '10')),
    receiptKey: receipts.publicKey,
    privyAppId: appId || null,
    ...(local ? { localLogin: true } : {}),
  },
});
log('info', `web address ready on port ${await http.listen()}`);
lap('rest');
log('info', `start took ${Math.round(process.uptime() * 1000)}ms: ${laps.join(' ')} ${app.laps.join(' ')}`);
/* trades that were settled while the server was away: their transaction is looked up in the events of the contract */
const links = () =>
  void findLinks(db, server, world.contract)
    .then((n) => n && log('info', `${n} transaction(s) of earlier trades found`))
    .catch((e) => log('warn', `transactions of earlier trades not read: ${redact(e).slice(0, 160)}`));
setTimeout(links, 15_000);
setInterval(links, 120_000);
/* the journals of finished markets are compressed (also those of earlier contracts next to this folder); a nearly full disk is an alarm */
let packing = false;
const pack = async () => {
  if (packing) return;
  packing = true;
  try {
    const up = path.dirname(journalDir),
      dirs = [
        journalDir,
        ...fs
          .readdirSync(up)
          .filter((x) => x.startsWith('journals') && path.join(up, x) !== journalDir)
          .map((x) => path.join(up, x))
          .filter((x) => fs.statSync(x).isDirectory()),
      ];
    const r = await packFinished(dirs, (id) => app.rounds.has(id), { pauseMs: 20 });
    if (r.files)
      log(
        'info',
        `journals compressed: ${r.files} files, ${Math.round(r.before / 1e6)} -> ${Math.round(r.after / 1e6)} MB`,
      );
    const d = disk(journalDir);
    if (d.free < 0.15) app.alarm(`the disk is nearly full: ${d.used} of ${d.total} MB`);
  } catch (e) {
    log('warn', `journals: ${redact(e).slice(0, 200)}`);
  } finally {
    packing = false;
  }
};
setTimeout(() => void pack(), 60_000);
setInterval(() => void pack(), 600_000);
/* longest time in the last minute in which the program could not answer anybody */
const lag = monitorEventLoopDelay({
  resolution: 10,
});
lag.enable();
/* PROFILE_S=30: which functions use the time, once, two minutes after the start (only names and shares are written) */
const prof = Number(opt('PROFILE_S', '0'));
if (prof > 0)
  setTimeout(
    () =>
      void cpuProfile(prof)
        .then((t) => log('info', `PROFILE ${t}`))
        .catch((e) => log('warn', redact(e))),
    120_000,
  );
setInterval(() => {
  const m = process.memoryUsage();
  log(
    'info',
    `STATUS ${
      trendOn && desk
        ? `trending=${JSON.stringify(desk.trending)} ${groups
            .map((g) => {
              const b = eventMms.filter((m) => m.group === g).map((m) => m.bot);
              return `${g}: open=${desk!.openAll(g).length} quoting=${b.filter((x) => x.status.quoting).length} placed=${b.reduce((n, x) => n + x.stats.placed, 0)} refused=${b.reduce((n, x) => n + x.stats.refused, 0)}`;
            })
            .join(' ')} `
        : ''
    }${desk?.watched.reads ? `watch[${desk.watchText()}] ` : ''}lag=${Math.round(lag.max / 1e6)}ms/${Math.round(lag.percentile(99) / 1e6)}ms mem=${Math.round(m.rss / 1e6)}MB disk=${((d) => `${d.used}/${d.total}MB`)(disk(journalDir))} rounds=${app.rounds.size} fills=${app.svc.stats.fills} settled=${app.svc.stats.settled} failed=${app.svc.stats.failed} unsettled=${app.disp.totalBacklog()} paidRounds=${app.runner.stats.paidRounds} alarms=${app.alarms.length} minutes=${Math.round(app.minuteAge())}s/${minutes.stats.exchanges}ex/${minutes.stats.errors}err net=${ingame && desk ? `game=${JSON.stringify(desk.game)} held=${app.svc.stats.held} ` : ''}${net ? `${net.client.using} ${JSON.stringify(net.client.stats)}` : 'provider only'} bots=${JSON.stringify([...mms.map((m) => ({ name: m.market.key, bot: m.bot })), ...(trendOn ? [] : eventMms).map((m) => ({ name: m.slot ? `${m.group}${m.slot + 1}` : m.group, bot: m.bot })), ...gameMms.map((m, i) => ({ name: `game${i + 1}`, bot: m.bot }))].map((m) => ({ m: m.name, ...m.bot.status, ...m.bot.stats })))}`,
  );
  lag.reset();
}, 60_000);
let ending = false;
const end = async (why: string) => {
  if (ending) return;
  ending = true;
  log('info', `stopping: ${why}`);
  const t = setTimeout(() => process.exit(1), 25_000);
  try {
    desk?.stop();
    await Promise.all([...mms, ...eventMms, ...gameMms].map((m) => m.bot.stop()));
    await app.stop();
    feed.stop();
    minutes.stop();
    await http.close();
    await lock!.release();
  } catch (e) {
    log('error', redact(e));
  }
  clearTimeout(t);
  process.exit(0);
};
process.on('SIGTERM', () => void end('SIGTERM'));
process.on('SIGINT', () => void end('SIGINT'));
process.on('unhandledRejection', (e) => app.alarm(`unhandled: ${redact(e).slice(0, 200)}`));
