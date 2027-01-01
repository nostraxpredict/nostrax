import { describe, it, expect } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { FailoverClient, failoverServer, type Post } from '../../src/onchain/failoverRpc.js';
const ans = (latestLedger: number, x: object = {}) => ({ data: { result: { latestLedger, ...x } } });
const down = (): never => {
  throw Object.assign(new Error('x'), { response: { status: 503 } });
};
const read = { method: 'getLedgerEntries' },
  send = { method: 'sendTransaction', params: { transaction: 'T' } };
const make = (m: Post, b: Post, o = {}) => {
  let t = 1_000_000;
  const log: string[] = [];
  const c = new FailoverClient(m, b, {
    now: () => t,
    staleWaitMs: 1,
    onSwitch: (to, y) => log.push(`${to}: ${y}`),
    ...o,
  });
  return {
    c,
    log,
    tick: (ms: number) => {
      t += ms;
    },
  };
};
describe('two network connections behind one', () => {
  it('uses only the main one while it works', async () => {
    const { c } = make(
      async () => ans(5),
      async () => ans(5),
    );
    for (let i = 0; i < 10; i++) await c.post(read);
    expect(c.stats).toMatchObject({ main: 10, backup: 0, switches: 0 });
  });
  it('a failed read is answered by the backup at once; after 3 failures the main one is left alone, tried again later, and taken back', async () => {
    let ok = false;
    const { c, log, tick } = make(
      async () => (ok ? ans(7) : down()),
      async () => ans(7),
    );
    for (let i = 0; i < 6; i++) expect((await c.post(read)).data.result.latestLedger).toBe(7);
    expect(c.stats).toMatchObject({ main: 3, backup: 6, switches: 1 });
    expect(c.using).toBe('backup');
    tick(30_001);
    await c.post(read);
    expect(c.stats.main).toBe(4);
    expect(c.using).toBe('backup');
    tick(30_001);
    await c.post(read);
    expect(c.stats.main).toBe(4);
    /* second pause is longer */
    ok = true;
    tick(30_001);
    await c.post(read);
    expect(c.stats.main).toBe(5);
    expect(c.using).toBe('main');
    expect(log).toEqual(['backup: HTTP 503', 'main: answers again']);
  });
  it('one failure does not switch; "busy" counts as a failure; both down = an error', async () => {
    let n = 0;
    const a = make(
      async () => (n++ === 0 ? { data: { error: { code: -32004 } } } : ans(1)),
      async () => ans(1),
    );
    await a.c.post(read);
    await a.c.post(read);
    expect(a.c.stats).toMatchObject({ main: 2, backup: 1, switches: 0 });
    const b = make(
      async () => down(),
      async () => down(),
    );
    await expect(b.c.post(read)).rejects.toThrow();
  });
  it('an ordinary error answer (bad request) is passed on, not retried', async () => {
    const { c } = make(
      async () => ({ data: { error: { code: -32602, message: 'bad' } } }),
      async () => ans(1),
    );
    expect((await c.post(read)).data.error.code).toBe(-32602);
    expect(c.stats.backup).toBe(0);
  });
  it('sending: the same signed transaction goes to the backup, and only a clear yes counts', async () => {
    const got: unknown[] = [];
    const y = make(
      async () => down(),
      async (b) => {
        got.push(b);
        return ans(3, { status: 'DUPLICATE' });
      },
    );
    expect((await y.c.post(send)).data.result.status).toBe('DUPLICATE');
    expect(got).toEqual([send]);
    for (const status of ['ERROR', 'TRY_AGAIN_LATER']) {
      const z = make(
        async () => down(),
        async () => ans(3, { status }),
      );
      await expect(z.c.post(send)).rejects.toThrow();
    } // the first one may have passed it on: never reported as "refused"
    const w = make(
      async () => ans(3, { status: 'ERROR' }),
      async () => ans(3, { status: 'PENDING' }),
    );
    expect((await w.c.post(send)).data.result.status).toBe('ERROR');
    expect(w.c.stats.backup).toBe(0);
  }); // a clear refusal is final
  it('an answer older than a ledger already seen is not used', async () => {
    let l = 9;
    const a = make(
      async () => ans(l),
      async () => ans(10),
    );
    await a.c.post({ method: 'getTransaction' });
    l = 10;
    await a.c.post({ method: 'getTransaction' });
    l = 9;
    expect((await a.c.post(read)).data.result.latestLedger).toBe(10);
    expect(a.c.stats.old).toBeGreaterThan(0);
    const b = make(
      async () => ans(b0),
      async () => ans(5),
    );
    let b0 = 8;
    await b.c.post(read);
    b0 = 6;
    await expect(b.c.post(read)).rejects.toThrow(/behind/);
    b.tick(60_001);
    expect((await b.c.post(read)).data.result.latestLedger).toBe(6);
  }); // a wrong high number cannot block for ever
  it('works underneath the real Stellar library, with real HTTP', async () => {
    const seen: string[] = [];
    const srv = async (name: string, h: (m: string) => [number, object]): Promise<Server> => {
      const s = createServer((q, r) => {
        let d = '';
        q.on('data', (x) => (d += x));
        q.on('end', () => {
          const m = JSON.parse(d).method;
          seen.push(`${name}:${m}`);
          const [code, result] = h(m);
          r.writeHead(code, { 'content-type': 'application/json' });
          r.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
        });
      });
      await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
      return s;
    };
    const a = await srv('main', () => [429, {}]),
      b = await srv('backup', (m) => [
        200,
        m === 'sendTransaction'
          ? { status: 'PENDING', hash: 'ab'.repeat(32), latestLedger: 4, latestLedgerCloseTime: '1' }
          : m === 'getLedgerEntries'
            ? { entries: [], latestLedger: 4 }
            : { sequence: 4, id: 'x', protocolVersion: 25 },
      ]);
    const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    try {
      const { server, client } = failoverServer(url(a), url(b), { allowHttp: true });
      const kp = Keypair.random();
      await expect(server.getAccount(kp.publicKey())).rejects.toThrow(/not found/i);
      const tx = new TransactionBuilder(new Account(kp.publicKey(), '1'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(Operation.payment({ destination: kp.publicKey(), asset: Asset.native(), amount: '1' }))
        .setTimeout(30)
        .build();
      tx.sign(kp);
      expect((await server.sendTransaction(tx)).status).toBe('PENDING');
      expect(seen).toEqual([
        'main:getLedgerEntries',
        'backup:getLedgerEntries',
        'main:sendTransaction',
        'backup:sendTransaction',
      ]);
      expect(client.stats).toMatchObject({ mainFailed: 2, backup: 2 });
    } finally {
      a.close();
      b.close();
    }
  });
});
