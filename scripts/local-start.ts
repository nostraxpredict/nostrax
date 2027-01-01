// Starts a complete private copy of Nostrax on Stellar Testnet. First start: makes new accounts, puts its own copy of our contract on Testnet and gives the market makers test dollars (about three minutes). Later starts continue with the same copy.
// Used by the Dockerfile. Needs DATABASE_URL (an empty Postgres) and STATE_DIR; no other setting, no key, no Stellar CLI. Everything it makes is worthless test money; the keys stay in STATE_DIR.
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { keyFromSeed, newKey } from '../src/clob/message.js';
import { botKeyName, botSeed, lengthName, market } from '../src/beta/markets.js';
import { redact } from '../src/redact.js';

const REFLECTOR = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63'; // the oracle that decides the rounds
const DIR = process.env['STATE_DIR'] ?? 'state',
  FILE = path.join(DIR, 'world.json'),
  WASM = process.env['WASM_DIR'] ?? 'deploy/local/wasm',
  PORT = Number(process.env['PORT'] ?? 8080),
  PUBLIC_PORT = process.env['PUBLIC_PORT'] || String(PORT);
const RPC = process.env['PM_RPC_URL'] || 'https://soroban-testnet.stellar.org',
  server = new rpc.Server(RPC, { timeout: 20_000 });
/** key, first coin, second coin, number of the series, seconds of a round */
const MARKETS = [
  ['btc-sol', 'BTC', 'SOL', 1, 300],
  ['btc', 'BTC', 'USD', 2, 300],
  ['eth', 'ETH', 'USD', 3, 300],
  ['btc-1h', 'BTC', 'USD', 4, 3600],
  ['eth-1h', 'ETH', 'USD', 5, 3600],
] as const;
const BOTS = MARKETS.map((m) => botKeyName(m[0])),
  ROLES = ['admin', 'issuer', 'payer', 'sponsor', 'faucet', 'sub1', ...BOTS];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  say = (s: string) => console.log(`[nostrax] ${s}`);

interface State {
  keys: Record<string, string>;
  botSeed: string;
  loginKey: string;
  /** finished steps and what they gave */
  steps: Record<string, string | number | true>;
}
fs.mkdirSync(DIR, { recursive: true });
const state: State = fs.existsSync(FILE)
  ? JSON.parse(fs.readFileSync(FILE, 'utf8'))
  : {
      keys: Object.fromEntries(ROLES.map((r) => [r, Keypair.random().secret()])),
      botSeed: newKey().seed,
      loginKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      }) as string,
      steps: {},
    };
const save = () => {
  fs.writeFileSync(`${FILE}.new`, JSON.stringify(state, null, 1), { mode: 0o600 });
  fs.renameSync(`${FILE}.new`, FILE);
};
save();
const K = Object.fromEntries(ROLES.map((r) => [r, Keypair.fromSecret(state.keys[r]!)])),
  pub = (r: string) => K[r]!.publicKey();

const TOTAL =
  ROLES.length +
  2 /* more fee money */ +
  1 +
  BOTS.length /* test dollars */ +
  6 /* contracts */ +
  MARKETS.length +
  2 * BOTS.length;
let problem = '';
/** runs a step once, also over several starts; network faults are tried again */
const step = async (name: string, f: () => Promise<string | number | void>): Promise<void> => {
  if (state.steps[name]) return;
  for (let k = 0; ; k++)
    try {
      const v = await f();
      state.steps[name] = v || true;
      save();
      say(`${Object.keys(state.steps).length}/${TOTAL} ${name}`);
      return;
    } catch (e) {
      problem = `${name}: ${redact(String((e as Error).message)).slice(0, 200)}`;
      if (k >= 5) throw new Error(problem);
      say(`trying again: ${problem}`);
      await sleep(3000 * (k + 1));
    }
};
const friend = async (a: string): Promise<void> => {
  const r = await fetch(`https://friendbot.stellar.org?addr=${a}`, { signal: AbortSignal.timeout(40_000) }),
    t = await r.text();
  if (!r.ok && !/exist|already funded/i.test(t)) throw new Error(`the Testnet faucet answered ${r.status}`);
};
/** Sends one transaction and waits until it is certain what happened: it can only be repeated after it has expired or failed. */
const send = async (by: string, ops: xdr.Operation[], also: string[] = [], contract = false): Promise<string> => {
  const src = K[by]!,
    b = new TransactionBuilder(await server.getAccount(src.publicKey()), {
      fee: '100000',
      networkPassphrase: Networks.TESTNET,
    });
  for (const o of ops) b.addOperation(o);
  let tx = b.setTimeout(60).build();
  if (contract) tx = (await server.prepareTransaction(tx)) as typeof tx;
  tx.sign(src, ...also.map((x) => K[x]!));
  const end = Date.now() + 80_000,
    r = await server.sendTransaction(tx);
  if (r.status === 'ERROR') throw new Error('the network refused the transaction');
  for (;;) {
    await sleep(1000);
    const g = await server.getTransaction(r.hash).catch(() => null);
    if (g?.status === 'SUCCESS') return r.hash;
    if (g?.status === 'FAILED') throw new Error(`transaction ${r.hash} failed`);
    if (g && Date.now() > end) throw new Error('the transaction expired');
    if (Date.now() > end + 120_000) throw new Error('the network does not answer');
    if (r.status === 'TRY_AGAIN_LATER') await server.sendTransaction(tx).catch(() => null);
  }
};
const u = (n: number | bigint, type: 'u32' | 'u64' | 'i128') =>
    nativeToScVal(type === 'u32' ? Number(n) : BigInt(n), { type }),
  adr = (a: string) => new Address(a).toScVal(),
  sym = (s: string) => xdr.ScVal.scvSymbol(s),
  map = (o: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(
      Object.keys(o)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k]! })),
    );
const main = () => String(state.steps['contract']),
  call = (by: string, fn: string, ...a: xdr.ScVal[]) => send(by, [new Contract(main()).call(fn, ...a)], [], true);
const ask = async (c: string, fn: string, ...a: xdr.ScVal[]) => {
  const r = await server.simulateTransaction(
    new TransactionBuilder(await server.getAccount(pub('admin')), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(c).call(fn, ...a))
      .setTimeout(60)
      .build(),
  );
  if (rpc.Api.isSimulationError(r)) return null;
  return scValToNative(r.result!.retval) as unknown;
};
const wasm = (f: string) => fs.readFileSync(path.join(WASM, f)),
  hashOf = (b: Buffer) => createHash('sha256').update(b).digest();
/** the address of a new contract follows from its owner and the salt */
const addressOf = (by: string, salt: Buffer) => {
  const p = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: createHash('sha256').update(Networks.TESTNET).digest(),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(pub(by)).toScAddress(), salt }),
      ),
    }),
  );
  return Address.contract(createHash('sha256').update(p.toXDR()).digest()).toString();
};
const deploy = async (file: string, args: xdr.ScVal[]): Promise<string> => {
  const salt = randomBytes(32);
  await send(
    'admin',
    [
      Operation.createCustomContract({
        address: new Address(pub('admin')),
        wasmHash: hashOf(wasm(file)),
        salt,
        constructorArgs: args,
      }),
    ],
    [],
    true,
  );
  return addressOf('admin', salt);
};

async function setup(): Promise<void> {
  say('first start: building your own copy on Stellar Testnet, about three minutes');
  for (let i = 0; i < ROLES.length; i += 4)
    await Promise.all(ROLES.slice(i, i + 4).map((r) => step(`account ${r}`, () => friend(pub(r)))));
  const asset = new Asset('TUSDC', pub('issuer')),
    token = asset.contractId(Networks.TESTNET),
    dollars = (r: string, amount: string) =>
      step(`test dollars ${r}`, () =>
        send(
          r,
          [
            Operation.changeTrust({ asset }),
            Operation.payment({ source: pub('issuer'), destination: pub(r), asset, amount }),
          ],
          ['issuer'],
        ),
      );
  await Promise.all([
    // the sponsor pays all network fees: each helper account brings 10,000 test XLM and is merged into it
    (async () => {
      for (let i = 1; i <= 2; i++)
        await step(`fee money ${i}`, async () => {
          const t = Keypair.random();
          await friend(t.publicKey());
          await sleep(6000);
          const tx = new TransactionBuilder(await server.getAccount(t.publicKey()), {
            fee: '10000',
            networkPassphrase: Networks.TESTNET,
          })
            .addOperation(Operation.accountMerge({ destination: pub('sponsor') }))
            .setTimeout(60)
            .build();
          tx.sign(t);
          const r = await server.sendTransaction(tx),
            g = await server.pollTransaction(r.hash, { attempts: 40 });
          if (g.status !== 'SUCCESS') throw new Error('not received');
        });
    })(),
    (async () => {
      await dollars('faucet', '50000000');
    })(),
    ...BOTS.map((b) => dollars(b, '1000000')),
    step('test dollar contract', () => send('payer', [Operation.createStellarAssetContract({ asset })], [], true)),
    (async () => {
      await step('code pm_exchange_v70', () =>
        send('admin', [Operation.uploadContractWasm({ wasm: wasm('pm_exchange_v70.wasm') })], [], true),
      );
      await step('code updown_oracle', () =>
        send('admin', [Operation.uploadContractWasm({ wasm: wasm('updown_oracle.wasm') })], [], true),
      );
      await step('contract', () => deploy('pm_exchange_v70.wasm', []));
      await step('helper contract', () => deploy('updown_oracle.wasm', [adr(REFLECTOR)]));
    })(),
  ]);
  // The result key is made up here and never stored, so nobody has it; crypto rounds are decided by the oracle and refuse it anyway.
  await step('contract settings', async () => {
    if ((await ask(main(), 'matcher_address')) === pub('sub1')) return;
    await call(
      'admin',
      'init',
      adr(pub('admin')),
      adr(Keypair.random().publicKey()),
      adr(pub('sub1')),
      adr(token),
      u(5, 'u64'),
    );
  });
  await Promise.all([
    (async () => {
      for (const [key, a, b, n, len] of MARKETS)
        await step(`series ${key}`, async () => {
          const old = (await ask(main(), 'series', u(n, 'u32'))) as { first_start: bigint } | null;
          if (old) return Number(old.first_start); // made before, but the answer was lost
          const first = Math.floor(Date.now() / 1000 / len) * len,
            oracle = b === 'USD' ? String(state.steps['helper contract']) : REFLECTOR,
            t = market({ key, series: n, firstStartS: first, lengthS: len, pair: [a, b], oracle });
          await call(
            'admin',
            'create_oracle_series',
            u(n, 'u32'),
            map({
              metadata_hash: xdr.ScVal.scvBytes(
                hashOf(Buffer.from(`Nostrax: ${t.title}, ${lengthName(len)}. ${t.rule}`)),
              ),
              market_type: u(5, 'u32'),
              first_start: u(first, 'u64'),
              length_s: u(len, 'u64'),
              open_ahead_s: u(Math.max(3600, 2 * len), 'u64'),
              close_before_s: u(0, 'u64'),
              void_delay_s: u(t.voidAfterS, 'u64'),
              taker_fee_bps: u(200, 'u32'),
              maker_fee_bps: u(0, 'u32'),
              last_start: u(18446744073709551615n, 'u64'),
              keep_days: u(30, 'u32'),
              slots: u(t.slots, 'u32'),
            }),
            map({ oracle: adr(oracle), yes: sym(a), no: sym(b) }),
          );
          return first;
        });
    })(),
    ...MARKETS.map(async ([key]) => {
      const b = botKeyName(key);
      await step(`trading key ${b}`, () =>
        call(
          b,
          'register_key',
          adr(pub(b)),
          xdr.ScVal.scvBytes(Buffer.from(keyFromSeed(botSeed(state.botSeed, key)).publicKey, 'hex')),
        ),
      );
      await step(`deposit ${b}`, () => call(b, 'deposit', adr(pub(b)), u(1_000_000n * 10_000_000n, 'i128')));
    }),
  ]);
  state.steps['ready'] = true;
  save();
}

if (!state.steps['ready']) {
  const page = createServer((q, s) => {
    const n = Object.keys(state.steps).length;
    if (q.url?.startsWith('/api/')) {
      s.writeHead(503, { 'content-type': 'application/json' });
      s.end(JSON.stringify({ ok: false, code: 'SETUP', done: n, of: TOTAL }));
      return;
    }
    s.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    s.end(
      `<!doctype html><meta http-equiv="refresh" content="3"><title>Nostrax is starting</title><body style="background:#0f0f0f;color:#eee;font:18px system-ui;display:grid;place-content:center;height:90vh;text-align:center"><h1>Nostrax is starting</h1><p>Your own copy is being put on Stellar Testnet: step ${n} of ${TOTAL}.<br>This happens only once and takes about three minutes.</p>`,
    );
  }).listen(PORT);
  const stop = () => process.exit(0);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    await setup();
  } catch (e) {
    console.error(
      `[nostrax] the setup stopped at: ${redact(String((e as Error).message))}\n[nostrax] Start it again to continue from here (is the internet connection working, and https://status.stellar.org?).`,
    );
    process.exit(1);
  }
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  await new Promise<void>((r) => {
    page.close(() => r());
    page.closeAllConnections();
  });
} else if (
  await server.getAccount(pub('sponsor')).then(
    () => false,
    (e) => /not found/i.test(String((e as Error).message)),
  )
) {
  console.error(
    '[nostrax] Stellar Testnet was reset since your last start, so your copy is gone. Delete the saved data and start again: docker compose down -v && docker compose up',
  );
  process.exit(1);
}

const helper = String(state.steps['helper contract']);
const world = {
  contract: main(),
  oracle: REFLECTOR,
  asset: { code: 'TUSDC', issuer: pub('issuer') },
  markets: MARKETS.map(([key, a, b, n, len]) => ({
    key,
    series: n,
    firstStartS: Number(state.steps[`series ${key}`]),
    lengthS: len,
    pair: [a, b],
    oracle: b === 'USD' ? helper : REFLECTOR,
  })),
};
const env: Record<string, string> = {
  BETA_WORLD: JSON.stringify(world),
  BETA_KEYS: JSON.stringify(
    Object.fromEntries(ROLES.filter((r) => r !== 'admin' && r !== 'issuer').map((r) => [r, state.keys[r]!])),
  ),
  BETA_BOT_SEED: state.botSeed,
  LOCAL_LOGIN_KEY: state.loginKey,
  PM_RPC_URL: RPC,
  RPC_MAIN: 'off',
  JOURNAL_DIR: path.join(DIR, 'journals'),
  WEB_DIR: path.resolve('web/dist'),
  PORT: String(PORT),
  EVENTS: '',
  MAX_NEW_PER_IP_DAY: '1000',
};
for (const k of ['PRIVY_APP_ID', 'PRIVY_VERIFICATION_KEY', 'BETA_TEST_LOGIN_KEY', 'PREDICT_API_KEY'])
  delete process.env[k];
Object.assign(process.env, env);
await import('../src/beta/main.js');
console.log(
  `\n  Nostrax is ready:  http://localhost:${PUBLIC_PORT}\n  Your contract:     https://stellar.expert/explorer/testnet/contract/${main()}\n  Same code as ours: sha256 ${hashOf(wasm('pm_exchange_v70.wasm')).toString('hex')}\n  Stop: Ctrl+C. Start again with the same data: docker compose up. Start from zero: docker compose down -v\n`,
);
