// Live Testnet proof for sports markets on the beta's contract (D-095): rules from a real Predict.fun NBA record, SIMULATED game times and result (labelled), real contract, real transactions, results and payouts by ListedRunner with the server's own result key.
// Also proves the limits of that key: it cannot decide a crypto round, and nobody else can decide the game. Runs on Railway (service beta-tester, ENTRY=scripts/beta-event-live.ts); needs BETA_WORLD, BETA_KEYS, BETA_BOT_SEED, PM_RPC_URL.
import fs from 'node:fs';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { redact } from '../src/redact.js';
import { SdkTransport } from '../src/onchain/sdkTransport.js';
import { LedgerReader } from '../src/onchain/ledgerReader.js';
import { RoundChain } from '../src/rounds/chain.js';
import { ListedRunner, type ListedMarket, type StoredDecision } from '../src/rounds/listedRunner.js';
import { ProviderCategory } from '../src/provider/schemas.js';
import { nbaAdapter } from '../src/adapters/nba.js';
import { metadataHash, type MarketSpec } from '../src/market/model.js';
import { rulesFromSpec } from '../src/market/sports.js';
import { keyFromSeed, signOrder, networkIdOf, type Order } from '../src/clob/message.js';
import { botSeed } from '../src/beta/markets.js';
import { roundId } from '../src/oracle/series.js';
import type { Fill } from '../src/clob/engine.js';
import { randomBytes } from 'node:crypto';
const need = (n: string) => {
  const v = process.env[n];
  if (!v) {
    console.error(`${n} is missing`);
    process.exit(2);
  }
  return v;
};
const world = JSON.parse(need('BETA_WORLD')),
  keys = JSON.parse(need('BETA_KEYS')) as Record<string, string>,
  seed = need('BETA_BOT_SEED').trim();
const server = new rpc.Server(need('PM_RPC_URL'), { timeout: 15_000 }),
  U = 10_000_000n,
  now = () => Math.floor(Date.now() / 1000),
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  iso = (t: number) => new Date(t * 1000).toISOString();
let bad = 0,
  n = 0;
const rec = (name: string, ok: boolean, x: unknown) => {
  n++;
  if (!ok) bad++;
  console.log(
    redact(
      `${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
    ),
  );
};
const kp = (k: string) => Keypair.fromSecret(keys[k]!),
  A = kp('bot-sports').publicKey(),
  B = kp('bot-politics').publicKey(),
  ka = keyFromSeed(botSeed(seed, 'sports')),
  kb = keyFromSeed(botSeed(seed, 'politics'));
const tr = new SdkTransport({
  configDir: '/nonexistent',
  contractId: world.contract,
  server,
  readSource: 'sub2',
  feeSource: 'sponsor',
  keySource: (k) => keys[k],
  pollMs: 1000,
  usedDurability: 'temporary',
});
const reader = new LedgerReader(server, world.contract);
const rc = new RoundChain(server, world.contract, { payer: () => kp('payer'), resolver: () => kp('resolver') }),
  stranger = new RoundChain(server, world.contract, { payer: () => kp('payer'), resolver: () => kp('payer') });
const domain = {
  networkId: networkIdOf('Test SDF Network ; September 2015'),
  contractId: world.contract as string,
  tag: 'PMORDER3' as const,
};
let nonce = BigInt(Date.now()) * 1000n;
const ord = (id: string, first: boolean, price: bigint, qty: bigint, until: number) =>
  signOrder(domain, first ? ka : kb, {
    marketId: id,
    maker: first ? A : B,
    outcome: first ? 0 : 1,
    side: 0,
    price,
    qty,
    expiry: BigInt(until),
    nonce: nonce++,
    maxFee: qty,
  } satisfies Order);
const mint = (id: string, qty: bigint, until: number): Fill =>
  ({
    fillId: randomBytes(32).toString('hex'),
    kind: 'MINT',
    qty,
    price: 550_000n,
    a: ord(id, true, 600_000n, qty, until),
    b: ord(id, false, 500_000n, qty, until),
    seq: 0,
    taker: 0,
  }) as Fill;
const j = JSON.parse(
    fs.readFileSync(
      ['scripts/nba_resolved.json', 'fixtures/predict/nba_resolved.json'].find((x) => fs.existsSync(x))!,
      'utf8',
    ),
  ),
  real = ProviderCategory.parse((j.data ?? j)[0]),
  base = nbaAdapter.normalize(real).specs.find((s) => s.marketType === 'SPORTS_MONEYLINE')!;
const START = now() + 100,
  END = START + 40,
  slug = `nba-orl-atl-simulated-${START}`;
const sp = structuredClone(base) as MarketSpec;
sp.providerCategorySlug = slug;
sp.timing = {
  ...sp.timing,
  opensAt: iso(now() - 3600),
  tradingCutoff: iso(START),
  observationStart: iso(START),
  noResultDeadline: iso(START + 2 * 86_400),
};
delete (sp.timing as { publishedAt?: string }).publishedAt;
sp.details = { ...sp.details, nominalEventEnd: iso(END), gameSlug: slug };
const { id, rules } = rulesFromSpec(sp, now());
const m: ListedMarket = {
  id,
  spec: sp,
  metadataHash: metadataHash(sp),
  cutoffS: rules.cutoff,
  resolveNotBeforeS: rules.resolveNotBefore,
  voidAfterS: rules.voidAfter,
};
const open = structuredClone(real) as any;
open.slug = slug;
open.startsAt = iso(START);
open.endsAt = iso(END);
open.status = 'OPEN';
delete open.variantDetails.sports.scoreboard;
for (const x of open.markets) {
  x.status = 'REGISTERED';
  x.resolvedAt = null;
  x.resolution = null;
  for (const o of x.outcomes) {
    o.settlementStatus = null;
    o.payoutPerShare = null;
  }
}
let cat = open;
const dec = new Map<string, StoredDecision>(),
  ev: string[] = [],
  alarms: string[] = [];
const run = new ListedRunner(
  {
    now,
    category: async () => cat,
    readMarkets: (i) => rc.readRounds(i),
    resolve: (v) => rc.resolve(v),
    payOut: (i, u) => rc.payOut(i, u),
    holders: async () => [A, B],
    loadDecision: async (i) => dec.get(i) ?? null,
    saveDecision: async (i, d) => {
      dec.set(i, d);
    },
    closeEarly: () => undefined,
    drained: async () => true,
    alarm: (k, _m, d) => {
      alarms.push(`${k} ${d}`);
    },
    event: (k) => {
      ev.push(`${k} ${now() - END} s after the end`);
    },
  },
  { pollAfterS: 5, pollBeforeS: 20 },
);
const bal = async () => [await reader.balance(A), await reader.balance(B)] as [bigint, bigint];
const refused = async (f: () => Promise<unknown>) => {
  try {
    await f();
    return null;
  } catch (e) {
    return redact(String((e as Error).message))
      .replace(/\s+/g, ' ')
      .slice(0, 140);
  }
};
for (const old of (process.env['PAY_ROUNDS'] ?? '').split(',').filter(Boolean)) {
  await rc.payOut(old, [A, B]);
  console.log('     paid an older round of this script', old);
}
const b0 = await bal();
tr.registerListed(id, rules);
const f = await tr.settleBatch('sub2', [mint(id, 10n * U, START)]);
rec('the first trade opens the game on the contract', (await rc.readRounds([id])).get(id)?.status === 'ACTIVE', {
  tx: f.txHash,
});
// a crypto round with money in it: our result key must be refused
const s0 = Math.floor(now() / 300) * 300,
  s = now() - s0 > 270 ? s0 + 300 : s0,
  series = world.markets.find((x: any) => x.key === 'eth').series,
  round = roundId(series, s, 30, { slots: 2, lengthS: 300 });
const g = await tr.settleBatch('sub2', [mint(round, 5n * U, s + 300)]);
const before = (await rc.readRounds([round])).get(round);
const w1 = await refused(() => rc.resolve([{ id: round, payoutYes: 1_000_000 }]));
rec(
  'our result key cannot decide a crypto round',
  before?.status === 'ACTIVE' &&
    w1 !== null &&
    /#38/.test(w1) &&
    (await rc.readRounds([round])).get(round)?.status === 'ACTIVE',
  { round: iso(s), trade: g.txHash, answer: w1 },
);
rec(
  'no result before the end of the game',
  /#\d+/.test((await refused(() => rc.resolve([{ id, payoutYes: 1_000_000 }]))) ?? '') &&
    now() < rules.resolveNotBefore,
  {},
);
while (now() < rules.resolveNotBefore + 8) await sleep(1000);
{
  const w2 = await refused(() => stranger.resolve([{ id, payoutYes: 1_000_000 }]));
  rec('a stranger cannot decide the game', w2 !== null && (await rc.readRounds([id])).get(id)?.status === 'ACTIVE', {
    answer: w2,
  });
}
const done = structuredClone(real) as any;
done.slug = slug;
done.startsAt = iso(START);
done.endsAt = iso(END);
for (const x of done.markets) x.resolvedAt = iso(END + 2);
cat = done;
run.add(m);
run.start(3000);
for (let i = 0; i < 300 && run.pending; i++) await sleep(1000);
run.stop();
const yes = dec.get(id)?.payoutYes;
rec(
  'the result was checked, recorded and paid by the server alone',
  run.pending === 0 && alarms.length === 0 && (yes === 0 || yes === 1_000_000),
  { ev, payoutYes: yes, first: sp.outcomes[0]!.label, alarms },
);
const w3 = await rc.resolve([{ id, payoutYes: yes ? 0 : 1_000_000 }]).then(
  () => 'accepted, no effect',
  (e) => String(e).slice(0, 80),
);
rec('a recorded result cannot be changed', (await rc.readRounds([id])).get(id)?.payoutYes === yes, { answer: w3 });
while (now() < s + 340) await sleep(1000);
let fin: { payoutYes: number; tx: string } | null = null;
for (let i = 0; i < 12 && !fin; i++) {
  fin = await rc.finalize(round).catch((e) => {
    console.log(`     decision: ${redact(String((e as Error).message)).slice(0, 120)}`);
    return null;
  });
  /* a lost answer is not a failure: the chain knows (the server's runner does the same) */ if (!fin) {
    const v = (await rc.readRounds([round])).get(round);
    if (v?.status === 'RESOLVED') fin = { payoutYes: v.payoutYes!, tx: 'read from the chain' };
    else await sleep(5000);
  }
}
if (fin) await rc.payOut(round, [A, B]);
rec('the crypto round was decided by the contract from the oracle', !!fin, fin);
if (fin && yes !== undefined) {
  const b1 = await bal(),
    y2 = BigInt(fin.payoutYes),
    y1 = BigInt(yes),
    M = 1_000_000n;
  const cost = (q: bigint) => (q * 550_000n) / M,
    fee = (q: bigint) => (q * 450_000n * 200n) / M / 10_000n;
  const ea = -cost(10n * U) - cost(5n * U) - fee(10n * U) - fee(5n * U) + (10n * U * y1) / M + (5n * U * y2) / M,
    eb = -(10n * U - cost(10n * U)) - (5n * U - cost(5n * U)) + (10n * U * (M - y1)) / M + (5n * U * (M - y2)) / M;
  rec('every balance is right to the last digit', b1[0] - b0[0] === ea && b1[1] - b0[1] === eb, {
    a: b1[0] - b0[0],
    ea,
    b: b1[1] - b0[1],
    eb,
  });
}
console.log(
  `EVENT LIVE ${bad ? 'NOT PASSED' : 'PASSED'} ${n - bad}/${n} (SIMULATED game, real contract and transactions)`,
);
process.exit(bad ? 1 : 0);
