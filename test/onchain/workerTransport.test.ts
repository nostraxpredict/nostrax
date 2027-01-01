import { describe, it, expect, afterEach } from 'vitest';
import { WorkerTransport } from '../../src/onchain/workerTransport.js';
import { listedId } from '../../src/market/listed.js';
import { SubmissionError } from '../../src/clob/transport.js';
import { ContractError } from '../../src/onchain/stellarCli.js';
const all: WorkerTransport[] = [];
const mk = () => {
  const t = new WorkerTransport(
    { configDir: 'x', contractId: 'c', readSource: 'r' },
    new URL('./fakeWorker.mjs', import.meta.url),
    3000,
  );
  all.push(t);
  return t;
};
afterEach(async () => {
  for (const t of all.splice(0)) await t.close();
});
const err = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as Error,
  );
const F = [{ fillId: 'a', qty: 7n }] as never;
describe('WorkerTransport: settlement off the main thread', () => {
  it('returns results (bigint amounts survive the thread boundary) and chain reads', async () => {
    const t = mk();
    expect(await t.settleBatch('s1', F)).toMatchObject({ txHash: 'h1', qty: 7n });
    expect(await t.fillUsed('used')).toBe(true);
    expect(await t.fillUsed('no')).toBe(false);
  });
  it('keeps the error types the dispatcher decides on', async () => {
    const t = mk();
    const a = (await err(t.settleBatch('notsent', F))) as SubmissionError;
    expect(a).toBeInstanceOf(SubmissionError);
    expect(a.outcome).toBe('not-submitted');
    const b = (await err(t.settleBatch('unknown', F))) as SubmissionError;
    expect([b.outcome, b.sentAtMs]).toEqual(['unknown', 5]);
    const c = (await err(t.settleBatch('contract', F))) as ContractError;
    expect(c).not.toBeInstanceOf(SubmissionError);
    expect([c.code, c.name2]).toEqual([12, 'PriceLimit']);
    const d = (await err(t.settleBatch('other', F))) as SubmissionError;
    expect(d.outcome).toBe('unknown');
    expect(Date.now() - d.sentAtMs).toBeLessThan(5000); // unrecognised failure: fail safe, never "not sent"
  });
  it('worker crash: EVERY open settlement becomes an unknown outcome (never not-submitted), then the worker restarts and serves again', async () => {
    const t = mk();
    const open = err(t.settleBatch('hang', F)),
      read = err(t.settleBatch('hang', F));
    await t.fillUsed('no');
    const died = err(t.settleBatch('die', F));
    for (const e of await Promise.all([open, read, died])) {
      expect(e).toBeInstanceOf(SubmissionError);
      expect((e as SubmissionError).outcome).toBe('unknown');
      expect(Date.now() - (e as SubmissionError).sentAtMs).toBeLessThan(5000);
    }
    expect(t.restarts).toBe(1);
    expect(await t.settleBatch('s1', F)).toMatchObject({ txHash: 'h1' }); // waits for the restart instead of burning an attempt
  });
  it('rules of listed markets reach the worker and are sent again to a restarted worker', async () => {
    const t = mk();
    const r = {
      metadataHash: 'aa'.repeat(32),
      marketType: 2,
      cutoff: 1_800_003_600,
      resolveNotBefore: 1_800_003_600,
      voidAfter: 1_800_090_000,
      voidPayoutYes: 500_000,
      takerFeeBps: 200,
      makerFeeBps: 0,
      keepDays: 30,
    };
    const id = listedId(r);
    t.registerListed(id, r);
    expect(await t.settleBatch('listed', F)).toEqual([id]);
    await err(t.settleBatch('die', F));
    expect(await t.settleBatch('listed', F)).toEqual([id]);
  });
  it('close() resolves open settlements as unknown', async () => {
    const t = mk();
    const e = err(t.settleBatch('hang', F));
    await t.fillUsed('no');
    await t.close();
    expect(((await e) as SubmissionError).outcome).toBe('unknown');
  });
});
