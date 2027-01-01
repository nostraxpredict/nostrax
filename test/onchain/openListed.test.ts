import { describe, it, expect } from 'vitest';
import { SdkTransport } from '../../src/onchain/sdkTransport.js';
import { listedId, type ListedRules } from '../../src/market/listed.js';
import { mkService, order, U } from '../orderentry/helpers.js';
import { signOrder, keyFromSeed, networkIdOf, TESTNET_PASSPHRASE } from '../../src/clob/message.js';
import { Keypair } from '@stellar/stellar-sdk';
const R = (n: string, o: Partial<ListedRules> = {}): ListedRules => ({
  metadataHash: n.repeat(64),
  marketType: 2,
  cutoff: 1_800_003_600,
  resolveNotBefore: 1_800_003_600,
  voidAfter: 1_800_090_000,
  voidPayoutYes: 500_000,
  takerFeeBps: 200,
  makerFeeBps: 0,
  keepDays: 30,
  ...o,
});
describe('listed markets are opened by their first trade', () => {
  it('the rules travel with the first batch, again after a failure, and no longer after a confirmed success', async () => {
    const t = new SdkTransport({
      configDir: 'x',
      contractId: 'CAFEZO5K6EWABXEQQKJ6AYFGFU6HNKN4AWTSC5XJZTAPO4QFJZVYZ4NI',
      readSource: 'r',
    });
    const calls: string[] = [];
    let bad = true;
    const seen: unknown[][] = [];
    (t as any).doInvoke = async (_s: string, m: string, ...a: unknown[]) => {
      calls.push(m);
      seen.push(a);
      if (bad) throw new Error('boom');
      return { txHash: 'h' };
    };
    const a = listedId(R('a'));
    t.registerListed(a, R('a'));
    const go = () => t.settleBatch('s1', [realFill(a)]);
    await expect(go()).rejects.toThrow('boom');
    bad = false;
    await go();
    await go();
    expect(calls).toEqual(['settle_batch_open', 'settle_batch_open', 'settle_batch']);
    expect(seen[0]![0] as any).toBeDefined();
    expect(() => t.registerListed(a, R('a', { takerFeeBps: 0 }))).toThrow(/do not belong/);
  });
  it('the service refuses a listed market without its rules, with other rules, or with another cutoff or fee', () => {
    const { svc } = mkService();
    const r = R('b'),
      id = listedId(r),
      base = { id, opensAtS: 1_799_999_000, cutoffS: r.cutoff, takerFeeBps: 200, makerFeeBps: 0 };
    expect(() => svc.addMarket(base)).toThrow(/needs its rules/);
    expect(() => svc.addMarket({ ...base, listed: R('c') })).toThrow(/do not belong/);
    expect(() => svc.addMarket({ ...base, listed: r, cutoffS: r.cutoff + 1 })).toThrow(/differ/);
    expect(() => svc.addMarket({ ...base, listed: r, takerFeeBps: 0 })).toThrow(/differ/);
    svc.addMarket({ ...base, listed: r });
  });
  it('early start: resting orders are gone, new ones refused, other markets keep trading', async () => {
    const x = mkService({ markets: [{}, {}] });
    x.addUser('alice', 1000n);
    const [a, b] = x.markets;
    const put = (m: string, n: string) =>
      x.svc.submit(x.apiKeys['alice']!, {
        clientOrderId: n,
        signed: order('alice', m, 0, 0, 400_000n, 5n, { maxFee: U }),
      });
    const r1 = await put(a!.id, 'c1');
    expect((r1 as any).ok).toBe(true);
    expect(x.svc.listMarkets()[0]!.status).toBe('OPEN');
    x.svc.closeEarly(a!.id);
    x.svc.closeEarly(a!.id);
    expect(x.svc.listMarkets()[0]!.status).not.toBe('OPEN');
    expect((x.svc as any).markets.get(a!.id).eng.openOrders('alice')).toHaveLength(0);
    expect(((await put(a!.id, 'c2')) as any).ok).toBe(false);
    expect(((await put(b!.id, 'c3')) as any).ok).toBe(true);
    void U;
  });
});
const maker = Keypair.random().publicKey();
const realFill = (m: string) => {
  const k = keyFromSeed('11'.repeat(32));
  const d = {
    networkId: networkIdOf(TESTNET_PASSPHRASE),
    contractId: 'CAFEZO5K6EWABXEQQKJ6AYFGFU6HNKN4AWTSC5XJZTAPO4QFJZVYZ4NI',
    tag: 'PMORDER3' as const,
  };
  const o = (side: 0 | 1) =>
    signOrder(d, k, {
      marketId: m,
      maker,
      outcome: 0,
      side,
      price: 500_000n,
      qty: 1n,
      expiry: 1_900_000_000n,
      nonce: 1n,
    });
  return { fillId: 'ab'.repeat(32), kind: 'TRADE', qty: 1n, price: 500_000n, a: o(0), b: o(1), seq: 0 } as never;
};
