// LIVE Testnet trial of contract v7.0 with the REAL Reflector oracle. Own throw-away accounts and an own contract copy; collateral = test XLM. Every attack is a real transaction signed only by the attacker.
//   WASM=pm_exchange_v70.wasm node --import tsx scripts/oracle-live.ts
import fs from 'node:fs';
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
const ORACLE = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63',
  s = new rpc.Server('https://soroban-testnet.stellar.org', { timeout: 15_000 }),
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = 0,
  bad = 0;
const check = (n: string, c: boolean, x: unknown = '') => {
  c ? ok++ : bad++;
  console.log(
    `${c ? 'PASS' : 'FAIL'} ${n} ${typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
  );
};
const u = (n: number | bigint, type: 'u32' | 'u64' | 'i128') =>
    nativeToScVal(type === 'u32' ? Number(n) : BigInt(n), { type }),
  adr = (k: Keypair | string) => new Address(typeof k === 'string' ? k : k.publicKey()).toScVal(),
  sym = xdr.ScVal.scvSymbol,
  rec = (o: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(
      Object.keys(o)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k]! })),
    ),
  b32 = (h: string) => xdr.ScVal.scvBytes(Buffer.from(h, 'hex')),
  vec = (...a: xdr.ScVal[]) => xdr.ScVal.scvVec(a);
type R = { ok: boolean; hash?: string; value?: any; code?: number | null; why?: string; ledger?: number; fee?: string };
const retry = async <T>(f: () => Promise<T>): Promise<T> => {
  for (let k = 0; ; k++)
    try {
      return await f();
    } catch (e) {
      if (k >= 5) throw e;
      await sleep(800 * (k + 1));
    }
};
/** `tamper` changes the simulated transaction before it is signed; a refusal in the simulation is reported with its contract error code */
async function send(who: Keypair, op: xdr.Operation, tamper?: (d: SorobanDataBuilder) => void): Promise<R> {
  const tx = new TransactionBuilder(await retry(() => s.getAccount(who.publicKey())), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const sim = await retry(() => s.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) {
    const m = /Error\(Contract, #(\d+)\)/.exec(sim.error);
    return { ok: false, code: m ? Number(m[1]) : null, why: sim.error.slice(0, 160) };
  }
  if (tamper) tamper((sim as rpc.Api.SimulateTransactionSuccessResponse).transactionData);
  const t = rpc.assembleTransaction(tx, sim).build();
  t.sign(who);
  const r = await retry(() => s.sendTransaction(t));
  if (r.status === 'ERROR') return { ok: false, why: 'refused by the network' };
  for (let i = 0; i < 45; i++) {
    await sleep(1000);
    const g = await s.getTransaction(r.hash).catch(() => null);
    if (g?.status === 'SUCCESS')
      return { ok: true, hash: r.hash, ledger: g.ledger, value: g.returnValue ? scValToNative(g.returnValue) : null };
    if (g?.status === 'FAILED') return { ok: false, hash: r.hash, why: 'FAILED on the ledger' };
  }
  return { ok: false, hash: r.hash, why: 'unknown' };
}
const read = async (c: string, fn: string, ...a: xdr.ScVal[]) => {
  const k = Keypair.random();
  const { Account } = await import('@stellar/stellar-sdk');
  const tx = new TransactionBuilder(new Account(k.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(c).call(fn, ...a))
    .setTimeout(60)
    .build();
  const r = await retry(() => s.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(r)) return { err: Number(/Contract, #(\d+)/.exec(r.error)?.[1] ?? -1) };
  return {
    v: scValToNative((r as rpc.Api.SimulateTransactionSuccessResponse).result!.retval),
    instr: Number((r as rpc.Api.SimulateTransactionSuccessResponse).transactionData.build().resources.instructions),
  };
};
const K = Object.fromEntries(
  ['admin', 'resolver', 'alice', 'bob', 'stranger'].map((n) => [n, Keypair.random()]),
) as Record<string, Keypair>;
await Promise.all(
  Object.values(K).map((k) =>
    retry(async () => {
      const r = await fetch(`https://friendbot.stellar.org?addr=${k.publicKey()}`);
      if (!r.ok) throw new Error('friendbot');
    }),
  ),
);
const wasm = fs.readFileSync(process.env['WASM']!);
const up = await send(K['admin']!, Operation.uploadContractWasm({ wasm }));
if (!up.ok) throw new Error(`upload ${up.why}`);
const made = await send(
  K['admin']!,
  Operation.createCustomContract({
    address: new Address(K['admin']!.publicKey()),
    wasmHash: up.value,
    salt: Keypair.random().rawPublicKey() as Buffer,
  }),
);
if (!made.ok) throw new Error(`create ${made.why}`);
const C = String(made.value),
  c = new Contract(C);
console.log('contract', C);
const must = async (n: string, p: Promise<R>) => {
  const r = await p;
  if (!r.ok) throw new Error(`${n}: ${r.code} ${r.why}`);
  return r;
};
const xlm = Asset.native().contractId(Networks.TESTNET);
await must(
  'init',
  send(K['admin']!, c.call('init', adr(K['admin']!), adr(K['resolver']!), adr(K['admin']!), adr(xlm), u(5, 'u64'))),
);
let S = Math.floor(Date.now() / 300_000) * 300;
const rules = (o = {}) =>
    rec({
      metadata_hash: xdr.ScVal.scvBytes(Buffer.alloc(32, 7)),
      market_type: u(5, 'u32'),
      first_start: u(S, 'u64'),
      length_s: u(300, 'u64'),
      open_ahead_s: u(3600, 'u64'),
      close_before_s: u(0, 'u64'),
      void_delay_s: u(3600, 'u64'),
      taker_fee_bps: u(200, 'u32'),
      maker_fee_bps: u(0, 'u32'),
      last_start: u(18446744073709551615n, 'u64'),
      keep_days: u(30, 'u32'),
      slots: u(2, 'u32'),
      ...o,
    }),
  rule = (o: string) => rec({ oracle: adr(o), yes: sym('BTC'), no: sym('SOL') });
check(
  'a contract that is no oracle is refused',
  (await send(K['admin']!, c.call('create_oracle_series', u(1, 'u32'), rules(), rule(xlm)))).code === 40,
);
check(
  'only the admin registers a series',
  !(await send(K['stranger']!, c.call('create_oracle_series', u(1, 'u32'), rules(), rule(ORACLE)))).ok,
);
await must('series', send(K['admin']!, c.call('create_oracle_series', u(1, 'u32'), rules(), rule(ORACLE))));
console.log('rule', JSON.stringify((await read(C, 'oracle_rule', u(1, 'u32'))).v));
if (Date.now() / 1000 > S + 255) S += 300;
const rounds = [S, S + 300];
const ids: string[] = [];
for (const t of rounds) ids.push(Buffer.from((await read(C, 'round_id', u(1, 'u32'), u(t, 'u64'))).v).toString('hex'));
await must('deposit', send(K['alice']!, c.call('deposit', adr(K['alice']!), u(1_000_000_000, 'i128'))));
for (const id of ids) {
  await must('split', send(K['alice']!, c.call('split', adr(K['alice']!), b32(id), u(100_000_000, 'i128'))));
  await must(
    'move',
    send(
      K['alice']!,
      c.call('transfer_shares', adr(K['alice']!), adr(K['bob']!), b32(id), u(1, 'u32'), u(100_000_000, 'i128')),
    ),
  );
}
const oneZero = vec(u(1_000_000, 'u32'), u(0, 'u32')),
  run = (id: string) => vec(rec({ id: b32(id), payout_yes: u(1_000_000, 'u32') }));
check(
  'finishing before the end is refused',
  (await send(K['stranger']!, c.call('finalize_round', b32(ids[1]!)))).code === 11,
);
const price = async (coin: string, t: number) =>
  (await read(ORACLE, 'price', vec(sym('Other'), sym(coin)), u(t, 'u64'))).v as {
    price: bigint;
    timestamp: bigint;
  } | null;
// Reflector keeps its two newest prices in its main entry and older ones in entries of their own: round 2 is attacked by hiding the main entry, round 1 (finished later, when its start price is "old") by hiding only the old prices.
async function hide(id: string, all: boolean) {
  const O = new Address(ORACLE).toScAddress().toXDR('base64');
  let removed = 0;
  const t = await send(K['bob']!, c.call('finalize_round', b32(id)), (d) => {
    const keep = d.getReadOnly().filter((k) => {
      const o =
        k.type === 'contractData' &&
        k.contractData.contract.toXDR('base64') === O &&
        (all || k.contractData.key.type !== 'scvLedgerKeyContractInstance');
      if (o) removed++;
      return !o;
    });
    d.setFootprint(keep, d.getReadWrite());
  });
  const still = (await read(C, 'market', b32(id))).v as any;
  check(
    `hidden oracle prices (${all ? 'newest' : 'older'}): transaction fails, round stays open`,
    removed > 0 && !t.ok && Number(still?.status) === 1,
    { removed, ...t },
  );
}
async function finish(n: number) {
  const id = ids[n]!,
    st = rounds[n]!,
    end = st + 300;
  const f = await send(K['stranger']!, c.call('finalize_round', b32(id)));
  const [bs, be, ss, se] = await Promise.all([
    price('BTC', st),
    price('BTC', end),
    price('SOL', st),
    price('SOL', end),
  ]);
  const y = be!.price * ss!.price,
    x = se!.price * bs!.price,
    want = y > x ? 1_000_000 : y < x ? 0 : 500_000;
  check(
    'a stranger finishes the round; the winner is the one our own calculation gives',
    f.ok && Number(f.value) === want,
    { ...f, want, seconds: Math.round(Date.now() / 1000 - end) },
  );
  check('a second result is refused', (await send(K['stranger']!, c.call('finalize_round', b32(id)))).code === 9);
  await must('pay', send(K['stranger']!, c.call('redeem_for', b32(id), vec(adr(K['alice']!), adr(K['bob']!)))));
  console.log(
    'balances',
    String((await read(C, 'balance', adr(K['alice']!))).v),
    String((await read(C, 'balance', adr(K['bob']!))).v),
  );
}
for (let n = 0; n < 2; n++) {
  const id = ids[n]!,
    end = rounds[n]! + 300;
  while (Date.now() / 1000 < end + 6) await sleep(500);
  if (n === 0) {
    const e = await send(K['stranger']!, c.call('finalize_round', b32(id)));
    check('right after the end, without published prices, nothing happens', e.code === 39, e);
  }
  check(
    'result key: resolve_rounds refused',
    (await send(K['resolver']!, c.call('resolve_rounds', run(id)))).code === 38,
  );
  check('result key: resolve refused', (await send(K['resolver']!, c.call('resolve', b32(id), oneZero))).code === 38);
  check('result key: void refused', (await send(K['resolver']!, c.call('void_by_resolver', b32(id)))).code === 38);
  check('admin: resolve refused', !(await send(K['admin']!, c.call('resolve', b32(id), oneZero))).ok);
  check('early 50/50 refused', (await send(K['bob']!, c.call('void_expired', b32(id)))).code === 11);
  let r = await read(C, 'finalize_round', b32(id));
  while (r.err === 39 && Date.now() / 1000 < end + 240) {
    await sleep(1500);
    r = await read(C, 'finalize_round', b32(id));
  }
  console.log('TIMING price published after', Math.round(Date.now() / 1000 - end), 's; instructions', r.instr);
}
await hide(ids[1]!, true);
await finish(1);
await hide(ids[0]!, false);
await finish(0);
const sum =
  BigInt((await read(C, 'balance', adr(K['alice']!))).v) + BigInt((await read(C, 'balance', adr(K['bob']!))).v);
check('no money created or lost', sum === 1_000_000_000n, sum);
console.log(`ORACLE LIVE END: ${ok} ok, ${bad} failed`);
process.exit(0);
