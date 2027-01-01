import { describe, it, expect } from 'vitest';
import {
  orderMessage,
  orderHash,
  keyFromSeed,
  signOrder,
  verifyOrder,
  contractAddressXdr,
  type Order,
  type Domain,
} from '../../src/clob/message.js';

// Vector printed by the Rust test `cross_language_test_vector` (contracts/pm_exchange/src/test_trading.rs):
// key seed [1;32], contract = the first contract registered in the Soroban test env, network id = 32 zero bytes.
const V = {
  contractXdr: '00000012000000010000000000000000000000000000000000000000000000000000000000000007',
  network: '00'.repeat(32),
  market: '01'.repeat(32),
  key: '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c',
  msg: '504d4f524445523200000000000000000000000000000000000000000000000000000000000000000000001200000001000000000000000000000000000000000000000000000000000000000000000701010101010101010101010101010101010101010101010101010101010101018a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c000000000000000927c00000000000000000000000000000303900000000000f695000000000000000070000000000000000000000000000000000000000',
  hash: '6d019bb4595b640610fbcbf013bb4d277ba8d28ee463cbb6878b770c41c7219e',
  sig: 'e768b6256bf5ba700fbebcc4b769346ef81839581bb723ddfc4598965103c0a441e20c454ce9cb4d62ba42aa8d82ef2fab187d085a0fc011eb9e4302c56a7b0f',
};
// The Soroban test env's first contract is strkey-encodable: build the C... id from the 32-byte hash 0..07 to exercise our decoder.
function strkeyEncodeContract(raw: Buffer): string {
  const payload = Buffer.concat([Buffer.from([2 << 3]), raw]);
  let crc = 0;
  for (const b of payload) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  const full = Buffer.concat([payload, Buffer.from([crc & 0xff, crc >> 8])]);
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0,
    val = 0,
    out = '';
  for (const b of full) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += A[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += A[(val << (5 - bits)) & 31];
  return out;
}

describe('order message / hash / signature match the contract byte for byte', () => {
  const contractId = strkeyEncodeContract(Buffer.from(V.contractXdr.slice(16), 'hex'));
  const d: Domain = { networkId: V.network, contractId };
  const o: Order = {
    marketId: V.market,
    maker: 'GA',
    outcome: 0,
    side: 0,
    price: 600_000n,
    qty: 12345n,
    expiry: 1_010_000n,
    nonce: 7n,
  };
  const k = keyFromSeed('01'.repeat(32));
  it('decodes the contract strkey to the same ScVal XDR the contract appends', () => {
    expect(contractAddressXdr(contractId).toString('hex')).toBe(V.contractXdr);
  });
  it('public key, message, hash and signature equal the Rust vector', () => {
    expect(k.publicKey).toBe(V.key);
    expect(orderMessage(d, o, k.publicKey).toString('hex')).toBe(V.msg);
    expect(orderHash(d, o, k.publicKey)).toBe(V.hash);
    expect(signOrder(d, k, o).sig).toBe(V.sig); // ed25519 is deterministic
  });
  it('verifies, and rejects tampering and a different domain', () => {
    const so = signOrder(d, k, o);
    expect(verifyOrder(d, so, k.publicKey)).toBe(true);
    expect(verifyOrder(d, { ...so, order: { ...o, qty: 12346n } }, k.publicKey)).toBe(false);
    expect(verifyOrder({ ...d, networkId: '11'.repeat(32) }, so, k.publicKey)).toBe(false);
    expect(verifyOrder({ ...d, contractId: strkeyEncodeContract(Buffer.alloc(32, 9)) }, so, k.publicKey)).toBe(false);
  });
});
