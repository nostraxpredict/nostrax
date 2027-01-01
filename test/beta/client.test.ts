// The browser client must build byte for byte what the server and the contract check.
import { describe, it, expect } from 'vitest';
import {
  contractBytes,
  hex,
  keyFromSignature,
  orderMessage,
  quoteBuy,
  quoteSell,
  signOrder,
  unhex,
  bindHash,
  type Config,
} from '../../web/client/nostrax.js';
import {
  orderMessage as serverMessage,
  verifyOrder,
  type Domain,
  networkIdOf,
  TESTNET_PASSPHRASE,
} from '../../src/clob/message.js';
import { decodeSubmit } from '../../src/orderentry/http.js';
import { bindHash as serverBind } from '../../src/beta/onboard.js';
import { maxPossibleFee, feeAmount } from '../../src/clob/fees.js';
import { Rng } from '../../src/sim/prng.js';
const contract = 'CAZ7YBIAGBVAHNYVTDQDOZARC3NWLDFQVJ5YZIP2JTIL32OWVOV57I4I',
  networkId = networkIdOf(TESTNET_PASSPHRASE);
const d: Domain = { networkId, contractId: contract, tag: 'PMORDER3' };
const cfg = { networkId, contract, takerFeeBps: 200 } as Config;
const key = keyFromSignature(new Uint8Array(64).fill(7));
describe('browser client', () => {
  it('orders signed in the browser are valid for the server (200 random orders)', () => {
    const r = new Rng(5);
    for (let k = 0; k < 200; k++) {
      const roundId = hex(Uint8Array.from({ length: 32 }, () => Math.floor(r.next() * 256)));
      const b = signOrder(cfg, key, {
        roundId,
        endS: 1_800_000_000 + k,
        maker: 'GTEST',
        outcome: r.next() < 0.5 ? 'YES' : 'NO',
        side: r.next() < 0.5 ? 'BUY' : 'SELL',
        price: Math.round(1 + r.next() * 997) / 1000,
        shares: Math.round(r.next() * 1e5) / 100 + 1,
      });
      const s = decodeSubmit(JSON.parse(JSON.stringify(b)));
      expect(verifyOrder(d, s.signed, key.publicKey)).toBe(true);
      expect(s.signed.order.maxFee).toBe(maxPossibleFee(200, s.signed.order.qty));
      s.signed.order.qty += 1n;
      expect(verifyOrder(d, s.signed, key.publicKey)).toBe(false);
    }
  });
  it('same bytes as the server', () => {
    const o = {
      roundId: 'ab'.repeat(32),
      outcome: 1 as const,
      side: 0 as const,
      price: 480_000n,
      qty: 123_456_789n,
      expiry: 1_800_000_000n,
      nonce: 99n,
      maxFee: 5n,
    };
    expect(hex(orderMessage(cfg, key.publicKey, o))).toBe(
      serverMessage(d, { marketId: o.roundId, maker: 'G', ...o }, key.publicKey).toString('hex'),
    );
    expect(contractBytes(contract)).toHaveLength(32);
    expect(() => contractBytes('G' + contract.slice(1))).toThrow();
  });
  it('same link signature text, stable key', () => {
    expect(bindHash('testnet', 'u', 'G', 'k')).toBe('0x' + serverBind('testnet', 'u', 'G', 'k').toString('hex'));
    expect(keyFromSignature(new Uint8Array(64).fill(7)).publicKey).toBe(key.publicKey);
    expect(() => unhex('zz')).toThrow();
  });
  it('one tap: never spends more than asked, shares and fee fit the book', () => {
    const book = {
      bids: [
        { price: 0.48, shares: '100' },
        { price: 0.47, shares: '500' },
      ],
      asks: [
        { price: 0.52, shares: '100' },
        { price: 0.53, shares: '500' },
      ],
    };
    for (const usd of [5, 25, 100])
      for (const o of ['YES', 'NO'] as const) {
        const q = quoteBuy(book, o, usd)!;
        const cost = q.shares * q.avgPrice + q.fee;
        expect(cost).toBeLessThanOrEqual(usd + 0.02);
        expect(cost).toBeGreaterThan(usd - 0.05);
        expect(q.limit).toBeGreaterThanOrEqual(0.52);
      }
    expect(quoteBuy(null, 'YES', 5)).toBeNull();
    expect(quoteBuy(book, 'YES', 5)!.fee).toBeCloseTo(
      Number(feeAmount(200, 520_000n, BigInt(Math.round(quoteBuy(book, 'YES', 5)!.shares * 1e7)))) / 1e7,
      3,
    );
    expect(quoteSell(book, 'NO', 10)!.best).toBeCloseTo(0.48, 9);
  });
});
