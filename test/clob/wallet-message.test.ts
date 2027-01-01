import { describe, it, expect } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { createHash } from 'node:crypto';
import {
  signWalletOrder,
  verifyWalletOrder,
  verifyOrder,
  signOrder,
  signWalletCancel,
  verifyWalletCancel,
  walletOrderDigest,
  walletCancelDigest,
  orderHash,
  keyFromSeed,
} from '../../src/clob/message.js';
import { DOMAIN } from './helpers.js';

const kp = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const seed = Buffer.from(kp.rawSecretKey()).toString('hex');
const k = keyFromSeed(seed);
const base = {
  marketId: 'ab'.repeat(32),
  maker: kp.publicKey(),
  outcome: 0 as const,
  side: 0 as const,
  price: 500_000n,
  qty: 1000n,
  expiry: 2_000_000_000n,
  nonce: 5n,
  maxFee: 10n,
};
describe('wallet-signed orders (SEP-53 digest of the order hash)', () => {
  it('the node:crypto signature equals the Stellar SDK wallet signature over the same digest (same bytes the contract verifies)', () => {
    const so = signWalletOrder(DOMAIN, k, base);
    expect(k.publicKey).toBe(Buffer.from(kp.rawPublicKey()).toString('hex'));
    const digest = walletOrderDigest(orderHash(DOMAIN, so.order, k.publicKey));
    expect(so.sig).toBe(Buffer.from(kp.sign(digest)).toString('hex'));
    expect(
      digest.equals(
        createHash('sha256')
          .update(
            Buffer.concat([
              Buffer.from('Stellar Signed Message:\n'),
              Buffer.from(orderHash(DOMAIN, so.order, k.publicKey)),
            ]),
          )
          .digest(),
      ),
    ).toBe(true);
  });
  it('verifies, and a wallet-flagged order can never be satisfied by a plain trading-key signature (or the reverse)', () => {
    const so = signWalletOrder(DOMAIN, k, base);
    expect(verifyWalletOrder(DOMAIN, so, k.publicKey)).toBe(true);
    expect(verifyOrder(DOMAIN, so, k.publicKey)).toBe(true);
    const plainSig = signOrder(DOMAIN, k, so.order);
    expect(verifyOrder(DOMAIN, plainSig, k.publicKey)).toBe(false);
    const prefunded = signOrder(DOMAIN, k, { ...base, flags: 0 });
    expect(verifyWalletOrder(DOMAIN, prefunded, k.publicKey)).toBe(false);
    expect(verifyOrder(DOMAIN, { ...so, order: { ...so.order, qty: 2000n } }, k.publicKey)).toBe(false);
  });
  it('cancel signatures are bound to the order hash and to the wallet key', () => {
    const h = 'cd'.repeat(32);
    const sig = signWalletCancel(k, h);
    expect(verifyWalletCancel(k.publicKey, h, sig)).toBe(true);
    expect(verifyWalletCancel(k.publicKey, 'ce'.repeat(32), sig)).toBe(false);
    expect(verifyWalletCancel(keyFromSeed('09'.repeat(32)).publicKey, h, sig)).toBe(false);
    expect(sig).toBe(Buffer.from(kp.sign(walletCancelDigest(h))).toString('hex'));
  });
});
