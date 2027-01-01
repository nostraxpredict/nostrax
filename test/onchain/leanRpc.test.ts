import { describe, it, expect } from 'vitest';
import { Account, Keypair, SorobanDataBuilder, xdr } from '@stellar/stellar-sdk';
import { SdkTransport } from '../../src/onchain/sdkTransport.js';
import { SubmissionError } from '../../src/clob/transport.js';
import { ContractError } from '../../src/onchain/stellarCli.js';
import { Harness } from '../clob/helpers.js';
const C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const fills = (n: number) => {
  const h = new Harness(true, 1_000_000_000n, 1_000_000n);
  for (let i = 0; i < n; i++) {
    h.order('bob', 0, 1, 500_000n, 10n);
    h.order('alice', 0, 0, 500_000n, 10n);
  }
  return h.fills.map((f) => ({
    ...f,
    a: { ...f.a, order: { ...f.a.order, maker: K } },
    b: { ...f.b, order: { ...f.b.order, maker: K } },
  }));
};
const K = Keypair.random().publicKey();
function mk(mode: (hash: string, n: number) => 'SUCCESS' | 'FAILED' | 'NOT_FOUND' = () => 'SUCCESS', landed = true) {
  const t = new SdkTransport({
    configDir: 'unused',
    contractId: C,
    readSource: 's1',
    rpcUrl: 'https://127.0.0.1:1',
    usedDurability: 'temporary',
    watchMs: 1500,
    pollMs: 20,
    confirmTimeoutMs: 7000,
  });
  const n = { acct: 0, entries: 0, tx: 0, keys: [] as number[], seqs: [] as string[] };
  let h = 0;
  const x = t as unknown as { server: unknown; keys: Map<string, Keypair> };
  for (const s of ['s1', 's2']) x.keys.set(s, Keypair.random());
  x.server = {
    getAccount: async (a: string) => {
      n.acct++;
      return new Account(a, '100');
    },
    simulateTransaction: async (tx: { sequence: string }) => {
      n.seqs.push(tx.sequence);
      return {
        minResourceFee: '100',
        transactionData: new SorobanDataBuilder().setResourceFee(100n),
        latestLedger: 1,
        id: 'x',
        events: [],
        _parsed: true,
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
      };
    },
    sendTransaction: async () => ({ status: 'PENDING', hash: `h${++h}` }),
    getLedgerEntries: async (...k: xdr.LedgerKey[]) => {
      n.entries++;
      n.keys.push(k.length);
      return { entries: landed ? k.map((key) => ({ key })) : [], latestLedger: 1 };
    },
    getTransaction: async (hash: string) => {
      n.tx++;
      return { status: mode(hash, n.tx), ledger: 5, createdAt: 1 };
    },
  };
  return { t, n };
}
describe('lean RPC mode: shared confirmation watch and remembered sequence numbers', () => {
  it('two submitters share ONE watch request, one transaction read each, and the second round needs no account read', async () => {
    const { t, n } = mk();
    const f = fills(4);
    const [a, b] = await Promise.all([t.settleBatch('s1', [f[0]!]), t.settleBatch('s2', [f[1]!])]);
    expect([a!.txHash, b!.txHash].sort()).toEqual(['h1', 'h2']);
    expect(n).toMatchObject({ acct: 2, entries: 1, tx: 2 });
    expect(n.keys).toEqual([2]);
    await t.settleBatch('s1', [f[2]!]);
    expect(n.acct).toBe(2);
    expect(n.seqs).toEqual(['101', '101', '102']); // consecutive, never repeated
  });
  it('a transaction that FAILED on-chain is reported as failed after the watch window, and the sequence number is read again', async () => {
    const { t, n } = mk((h) => (h === 'h1' ? 'FAILED' : 'SUCCESS'), false);
    const f = fills(2);
    const e = await t.settleBatch('s1', [f[0]!]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ContractError);
    expect((e as ContractError).name2).toBe('TxFailed');
    expect(e).not.toBeInstanceOf(SubmissionError);
    await t.settleBatch('s1', [f[1]!]);
    expect(n.acct).toBe(2);
  });
  it('a transaction that never lands stays an UNKNOWN outcome (never "not submitted") and forces a fresh account read', async () => {
    const { t, n } = mk(() => 'NOT_FOUND', false);
    const f = fills(1);
    const e = await t.settleBatch('s1', [f[0]!]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SubmissionError);
    expect((e as SubmissionError).outcome).toBe('unknown');
    expect(n.acct).toBe(1);
    expect((t as unknown as { nextSeq: Map<string, string> }).nextSeq.size).toBe(0);
  }, 15000);
  it('proof of expiry: only "in no ledger" AND "a ledger closed after the time bound" AND "history covers the sending time" makes a lost transaction resendable', async () => {
    const run = async (latest: (max: number) => number, oldest: (max: number) => number) => {
      const { t } = mk(() => 'NOT_FOUND', false);
      let max = 0;
      const srv = (t as unknown as { server: Record<string, unknown> }).server;
      const sim = srv['simulateTransaction'] as (tx: unknown) => Promise<unknown>;
      srv['simulateTransaction'] = async (tx: { timeBounds: { maxTime: string } }) => {
        max = Number(tx.timeBounds.maxTime);
        return sim(tx);
      };
      srv['getTransaction'] = async () => ({
        status: 'NOT_FOUND',
        latestLedger: 9,
        latestLedgerCloseTime: latest(max),
        oldestLedgerCloseTime: oldest(max),
      });
      const e = (await t.settleBatch('s1', [fills(1)[0]!]).catch((x: unknown) => x)) as SubmissionError;
      return [e.name2, e.outcome];
    };
    expect(
      await run(
        (m) => m + 1,
        (m) => m - 9999,
      ),
    ).toEqual(['Sdk:Expired', 'not-submitted']);
    expect(
      await run(
        (m) => m,
        (m) => m - 9999,
      ),
    ).toEqual(['Sdk:ConfirmTimeout', 'unknown']); // the bound itself is still valid: not proven
    expect(
      await run(
        (m) => m + 100,
        (m) => m - 10,
      ),
    ).toEqual(['Sdk:ConfirmTimeout', 'unknown']); // the node's history starts after we sent it: it may have landed before
  }, 40000);
});
