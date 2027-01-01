import { describe, it, expect } from 'vitest';
import { Account, Keypair } from '@stellar/stellar-sdk';
import { SdkTransport } from '../../src/onchain/sdkTransport.js';
import { SubmissionError } from '../../src/clob/transport.js';
// F-82: a throttled / failing RPC BEFORE anything is sent is retried inside the transport (nothing was submitted, so a retry can never duplicate a settlement) instead of burning settlement attempts and voiding matched trades.
const C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
function mk(cfg: { getFails: number; simFails: number; prepRetryMs?: number }) {
  const t = new SdkTransport({
    configDir: 'unused',
    contractId: C,
    readSource: 's1',
    rpcUrl: 'https://127.0.0.1:1',
    prepRetryMs: cfg.prepRetryMs ?? 2000,
    prepBackoffMs: 5,
  });
  const kp = Keypair.random();
  const n = { get: 0, sim: 0, send: 0 };
  const x = t as unknown as { server: unknown; keys: Map<string, Keypair> };
  x.keys.set('s1', kp);
  x.server = {
    getAccount: async () => {
      if (n.get++ < cfg.getFails) throw new Error('Account not found: masked 429');
      return new Account(kp.publicKey(), '1');
    },
    simulateTransaction: async () => {
      if (n.sim++ < cfg.simFails) throw new Error('Request failed with status code 429');
      return { error: 'HostError: Error(Contract, #5)', events: [], id: 'x', latestLedger: 1, _parsed: true };
    },
    sendTransaction: async () => {
      n.send++;
      throw new Error('must not be reached');
    },
  };
  return { t, n };
}
describe('pre-submission RPC retries (F-82)', () => {
  it('survives throttled getAccount and simulate calls and reaches the contract answer', async () => {
    const { t, n } = mk({ getFails: 3, simFails: 2 });
    const e = await t.settleBatch('s1', []).catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(SubmissionError);
    expect(String(e)).toMatch(/Contract, #5/);
    expect(n.sim).toBe(3);
    expect(n.send).toBe(0);
  });
  it('gives up as provably not submitted when the outage outlasts the retry budget', async () => {
    const { t, n } = mk({ getFails: 1e9, simFails: 0, prepRetryMs: 60 });
    const e = await t.settleBatch('s1', []).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SubmissionError);
    expect((e as SubmissionError).outcome).toBe('not-submitted');
    expect(n.get).toBeGreaterThan(1);
    expect(n.send).toBe(0);
  });
});
