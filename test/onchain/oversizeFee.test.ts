import { describe, it, expect } from 'vitest';
import {
  Account,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  rpc,
} from '@stellar/stellar-sdk';
import { SdkTransport } from '../../src/onchain/sdkTransport.js';
import { SubmissionError } from '../../src/clob/transport.js';

const C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
function mk(cfg: Partial<ConstructorParameters<typeof SdkTransport>[0]> = {}) {
  return new SdkTransport({
    configDir: 'unused',
    contractId: C,
    readSource: 'x',
    rpcUrl: 'https://127.0.0.1:1',
    ...cfg,
  }) as unknown as {
    buildOversizeInner(
      tx: unknown,
      sim: unknown,
    ): { inner: { fee: string; toEnvelope(): xdr.TransactionEnvelope }; res: bigint };
  };
}
function fixture(resourceFee: bigint) {
  const kp = Keypair.random();
  const data = new SorobanDataBuilder().setResourceFee(1000n).build();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), '1'), {
    fee: '1000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(C).call('noop'))
    .setSorobanData(data)
    .setTimeout(30)
    .build();
  const sim = {
    minResourceFee: resourceFee.toString(),
    transactionData: new SorobanDataBuilder(data).setResourceFee(resourceFee),
    latestLedger: 1,
    id: 'x',
    events: [],
    _parsed: true,
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  };
  return { tx, sim };
}
describe('oversize-fee path (Phase 4.4 WP2)', () => {
  it('declares a resource fee above the 32-bit field in the XDR while the inner fee field stays small', () => {
    const { tx, sim } = fixture(5_000_000_000n);
    expect(() => rpc.assembleTransaction(tx, sim as never).build()).toThrow(/uint32/); // the SDK guard that used to stall the market
    const r = mk().buildOversizeInner(tx, sim);
    const env = r.inner.toEnvelope() as unknown as { v1: () => unknown } & {
      v1: { tx: { fee: number; ext: { sorobanData: { resourceFee: bigint } } } };
    };
    expect(r.res).toBe(5_000_000_000n);
    expect(env.v1.tx.ext.sorobanData.resourceFee).toBe(5_000_000_000n);
    expect(env.v1.tx.fee).toBeLessThan(2 ** 32);
    expect(env.v1.tx.fee).toBeLessThan(100_000);
  });
  it('refuses (not-submitted) when the declared resource fee exceeds the policy ceiling', () => {
    const { tx, sim } = fixture(5_000_000_000n);
    try {
      mk({ maxResourceFeeStroops: 1_000_000_000n }).buildOversizeInner(tx, sim);
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(SubmissionError);
      expect((e as SubmissionError).name2).toBe('Sdk:FeeCap');
    }
  });
});
