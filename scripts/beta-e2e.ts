// LIVE end-to-end trial of the beta over its public address: new people (throw-away wallets) sign up, get test dollars, trade, sell, wait for the result and check that every amount equals the blockchain. Uses the browser client the page uses.
//   BASE=https://... TEST_LOGIN_PRIVATE=<pem> USERS=3 ROUNDS=1 node --import tsx scripts/beta-e2e.ts
import { sign, randomBytes } from 'node:crypto';
import { Asset, Keypair, Networks, Operation, rpc, TransactionBuilder } from '@stellar/stellar-sdk';
import { Nostrax, quoteBuy, quoteSell, hex, unhex, signOrder, type Wallet } from '../web/client/nostrax.js';
import { LedgerReader } from '../src/onchain/ledgerReader.js';
import { redact } from '../src/redact.js';
const BASE = process.env['BASE']!,
  PEM = process.env['TEST_LOGIN_PRIVATE']!.replace(/\\n/g, '\n'),
  N = Number(process.env['USERS'] ?? '3'),
  ROUNDS = Number(process.env['ROUNDS'] ?? '1');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = randomBytes(3).toString('hex');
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
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${redact(JSON.stringify(seen) ?? '').slice(0, 260)}`);
};
const code = async (f: () => Promise<unknown>) => {
  try {
    await f();
    return 'accepted';
  } catch (x) {
    return (x as { code?: string }).code ?? String((x as Error).message).slice(0, 80);
  }
};
const people = await Promise.all(
  Array.from({ length: N }, async (_, i) => {
    const kp = Keypair.random(),
      id = `e2e-${run}-${i}`,
      api = new Nostrax(BASE, async () => token(id));
    await api.init();
    if (i === N - 1) {
      /* a wallet from an earlier version: exists, trusts the test dollar, empty */ await fetch(
        `https://friendbot.stellar.org/?addr=${kp.publicKey()}`,
      );
      const h = new rpc.Server(process.env['PM_RPC_URL'] ?? 'https://soroban-testnet.stellar.org');
      const tx = new TransactionBuilder(await h.getAccount(kp.publicKey()), {
        fee: '10000',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          Operation.changeTrust({ asset: new Asset((api.config as any).asset.code, (api.config as any).asset.issuer) }),
        )
        .setTimeout(60)
        .build();
      tx.sign(kp);
      const r = await h.sendTransaction(tx);
      check('older wallet prepared', (await h.pollTransaction(r.hash, { attempts: 30 })).status === 'SUCCESS');
    }
    let asked = 0;
    const w: Wallet = {
      address: kp.publicKey(),
      signHash: async (h) => {
        asked++;
        return '0x' + hex(kp.sign(Buffer.from(unhex(h))));
      },
    };
    const t0 = Date.now();
    await api.post('/api/username', { username: `test_${run}_${i}` });
    const steps: string[] = [];
    await api.onboard(w, `test:${id}`, (s) => steps.push(s));
    const me = (await api.get('/api/me')).me;
    check(`person ${i} signed up and has 1000 test dollars`, me.ready && me.balance.available === '1000', {
      seconds: Math.round((Date.now() - t0) / 1000),
      walletQuestions: asked,
      steps,
    });
    return { api, w, kp, id, bought: 0 };
  }),
);
const MKT = `/api/market?market=${process.env['MARKET'] ?? 'btc-sol'}`;
const cfg = people[0]!.api.config,
  server = new rpc.Server(process.env['PM_RPC_URL'] ?? 'https://soroban-testnet.stellar.org'),
  chain = new LedgerReader(server, cfg.contract);
const ann = people[0]!;
for (let k = 0; ; k++) {
  const { rounds } = await ann.api.get(MKT);
  if (
    rounds[0].status === 'LIVE' &&
    rounds[0].endS - Date.now() / 1000 > 200 &&
    rounds[0].book?.asks.length &&
    rounds[0].book.chance?.YES > 0.15 &&
    rounds[0].book.chance.YES < 0.85 /* a nearly decided round has no sellers */
  )
    break;
  if (k > 200) throw new Error('no open round with offers');
  await sleep(2000);
}
await ann.api.onboard(ann.w, `test:${ann.id}`);
check('signing up again gives no second gift', (await ann.api.get('/api/me')).me.balance.available === '1000');
const seen: string[] = [];
const stopS = ann.api.stream((ev, d) => {
  if (ev === 'fill' && d.state === 'SETTLED') seen.push(d.fillId);
});
const traded: { id: string; endS: number }[] = [];
for (let n = 0; n < ROUNDS; n++) {
  const m = await ann.api.get(MKT),
    r = m.rounds[0];
  if (traded.some((t) => t.id === r.id)) {
    await sleep((r.endS + 3) * 1000 - Date.now());
    n--;
    continue;
  }
  if (r.status !== 'LIVE' || !r.book?.asks.length || !r.book?.bids.length) {
    await sleep(1000);
    n--;
    continue;
  }
  traded.push(r);
  let k = 0;
  console.log(
    `round ${new Date(r.startS * 1000).toISOString().slice(11, 16)} chance ${JSON.stringify(r.book.chance)} best ${r.book.bids[0].price}/${r.book.asks[0].price}`,
  );
  await Promise.all(
    people.map(async (p, i) => {
      for (const usd of [5, 25, 100]) {
        const out = (i % 2 ? 'NO' : 'YES') as 'YES' | 'NO',
          t = Date.now();
        let res = '';
        for (let a = 0; a < 5 && res !== 'FILLED'; a++) {
          const b = (await p.api.get(MKT)).rounds.find((x: any) => x.id === r.id)?.book,
            q = quoteBuy(b, out, usd);
          if (!q) {
            res = 'no offer';
            await sleep(500);
            continue;
          }
          const x = await code(async () => {
            res = (
              await p.api.order({
                roundId: r.id,
                endS: r.endS,
                outcome: out,
                side: 'BUY',
                price: q.limit,
                shares: q.shares,
              })
            ).status;
            if (res !== 'FILLED') await sleep(300);
          });
          if (x !== 'accepted') {
            res = x;
            await sleep(500);
          }
        }
        check(`person ${i} buys $${usd} of ${out}`, res === 'FILLED', { res, ms: Date.now() - t });
        if (res === 'FILLED') k++;
      }
    }),
  );
  if (n === 0) {
    const forged = signOrder(cfg, people[1]!.api.key!, {
      roundId: r.id,
      endS: r.endS,
      maker: ann.w.address,
      outcome: 'YES',
      side: 'BUY',
      price: 0.9,
      shares: 5,
    });
    check(
      "an order for somebody else's account is refused",
      (await code(() => people[1]!.api.post('/api/orders', forged))) !== 'accepted',
    );
    check(
      'an order with a wrong signature is refused',
      (await code(() => ann.api.post('/api/orders', forged))) === 'BAD_SIGNATURE',
    );
    check(
      'more than the balance is refused',
      (await code(() =>
        ann.api.order({ roundId: r.id, endS: r.endS, outcome: 'YES', side: 'BUY', price: 0.99, shares: 5000 }),
      )) === 'INSUFFICIENT_FUNDS',
    );
    const other = new Nostrax(BASE, async () => 'x.y.z');
    check('a forged login is refused', (await code(() => other.get('/api/me'))) === 'UNAUTHENTICATED');
  }
  await sleep(12_000);
  const pos = (await ann.api.get('/api/me')).me.positions.find((x: any) => x.roundId === r.id);
  const half = Math.floor(Number(pos?.shares?.YES ?? 0) / 2);
  let sold = 'no offer';
  for (let a = 0; a < 6 && sold !== 'FILLED'; a++) {
    const b = (await ann.api.get(MKT)).rounds.find((x: any) => x.id === r.id)?.book,
      q = quoteSell(b, 'YES', half);
    if (!q) {
      await sleep(700);
      continue;
    }
    const c = await code(async () => {
      sold = (
        await ann.api.order({ roundId: r.id, endS: r.endS, outcome: 'YES', side: 'SELL', price: q.limit, shares: half })
      ).status;
    });
    if (c !== 'accepted') {
      sold = c;
      await sleep(700);
    }
  }
  if (sold === 'BELOW_MIN_ORDER_VALUE' && n + 1 < ROUNDS)
    console.log('     the shares are worth less than one dollar now, selling is tried in the next round');
  else check('selling half before the end', sold === 'FILLED', { half, sold });
}
const lastR = traded.at(-1)!;
await sleep(Math.max(0, (lastR.endS - 50) * 1000 - Date.now()));
check(
  'no new orders in the last minute',
  ['SOFT_CLOSE', 'MARKET_CLOSED'].includes(
    await code(() =>
      ann.api.order({ roundId: lastR.id, endS: lastR.endS, outcome: 'YES', side: 'BUY', price: 0.9, shares: 5 }),
    ),
  ),
);
let paidAt = 0;
for (let k = 0; k < 150; k++) {
  const rows = (await ann.api.get('/api/me/results')).rows;
  if (traded.every((t) => rows.some((x: any) => x.roundId === t.id))) {
    paidAt = Date.now() / 1000;
    break;
  }
  await sleep(2000);
}
check('the round was decided and paid without anybody doing anything', paidAt > 0, {
  secondsAfterEnd: Math.round(paidAt - lastR.endS),
});
await sleep(3000);
for (const [i, p] of people.entries()) {
  const me = (await p.api.get('/api/me')).me,
    res = (await p.api.get('/api/me/results')).rows,
    on = await chain.balance(p.w.address);
  const pnl = res.reduce((a: number, x: any) => a + Math.round(Number(x.pnl) * 1e7), 0);
  check(
    `person ${i}: page, profit and blockchain agree to the last digit`,
    BigInt(Math.round(Number(me.balance.confirmed) * 1e7)) === on &&
      on === 10_000_000_000n + BigInt(pnl) &&
      me.positions.length === 0,
    { balance: me.balance.confirmed, chain: String(on), pnl: pnl / 1e7 },
  );
  const tr = (await p.api.get('/api/me/trades')).rows;
  check(
    `person ${i}: every trade has its transaction on Stellar`,
    tr.length > 0 && tr.every((x: any) => x.state === 'SETTLED' && /^[0-9a-f]{64}$/.test(x.tx ?? '')),
    { trades: tr.length, example: tr[0]?.tx },
  );
}
const pr = await ann.api.get(`/api/rounds/${lastR.id}/proof`);
check('the result can be checked by anybody', pr.proof.verdict.status !== 'HOLD', {
  verdict: pr.proof.verdict,
  returnPpm: pr.proof.returnPpm,
});
check('live events arrived on the page', seen.length > 0, { fills: seen.length });
stopS();
const h = await ann.api.get('/api/health');
check('no alarms', h.alarms === 0 && h.ok, h);
console.log(
  `E2E ${fail ? 'NOT PASSED' : 'PASSED'} ${pass}/${pass + fail} bot ${JSON.stringify(await ann.api.get('/api/bot')).slice(0, 700)}`,
);
process.exit(fail ? 1 : 0);
