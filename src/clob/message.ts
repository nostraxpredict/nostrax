import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as edSign,
  verify as edVerify,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

export const PAYOUT_SCALE = 1_000_000n;

/** Side of an order. Buy = 0, Sell = 1 (same encoding as the contract). */
export type Side = 0 | 1;
export type Outcome = 0 | 1;

export interface Order {
  marketId: string; // 32-byte hex (on-chain market id)
  maker: string; // Stellar address (G...)
  outcome: Outcome;
  side: Side;
  price: bigint; // micro-collateral per share, 1..PAYOUT_SCALE-1
  qty: bigint; // shares, > 0
  expiry: bigint; // unix seconds
  nonce: bigint; // u64
  maxFee?: bigint; // i128: max CUMULATIVE trading fee this order authorizes (default 0 = can never be charged a fee)
  flags?: number; // u32: bit 0 = maker-only (can never be the taker, so never pays a taker fee)
}
export interface SignedOrder {
  order: Order;
  sig: string; /* 64-byte hex */
}

const B32 = /^[0-9a-f]{64}$/;
const hex = (b: Uint8Array | Buffer) => Buffer.from(b).toString('hex');

// ---- strkey (contract addresses) ----
const B32ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(s: string): Buffer {
  let bits = 0,
    val = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = B32ALPHA.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function crc16xmodem(buf: Buffer): number {
  let crc = 0;
  for (const b of buf) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
function strkeyDecode(s: string, version: number): Buffer {
  const raw = b32decode(s);
  if (raw.length !== 35 || raw[0] !== version) throw new Error('bad strkey');
  const payload = raw.subarray(0, 33);
  if (crc16xmodem(payload) !== raw.readUInt16LE(33)) throw new Error('bad strkey checksum');
  return Buffer.from(payload.subarray(1));
}
/** XDR of an ScVal::Address(contract): what the contract appends via Address::to_xdr. */
export function contractAddressXdr(contractId: string): Buffer {
  return Buffer.concat([Buffer.from('0000001200000001', 'hex'), strkeyDecode(contractId, 2 << 3)]);
}
/** XDR of an ScVal::Address(account) is not needed: the message binds the maker through its registered trading key. */

function u64be(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt.asUintN(64, v));
  return b;
}
function i128be(v: bigint): Buffer {
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(BigInt.asUintN(64, v >> 64n), 0);
  b.writeBigUInt64BE(BigInt.asUintN(64, v), 8);
  return b;
}

/** `tag` selects the signing domain: 'PMORDER2' = contracts v6..v6.3 (legacy p(1-p) fee curve), 'PMORDER3' = v6.4+ (approved min(p,1-p) fee curve, D-074). An order signed under one tag is invalid under the other, so it can never be re-interpreted under a different fee formula. */
export interface Domain {
  networkId: string /* 32B hex: sha256(passphrase) */;
  contractId: string /* C... */;
  tag?: 'PMORDER2' | 'PMORDER3';
}
export const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
export const networkIdOf = (passphrase: string) => createHash('sha256').update(passphrase).digest('hex');

/** Byte-for-byte the message built by the contract's order_message(). */
export function orderMessage(d: Domain, o: Order, tradingKeyHex: string): Buffer {
  if (!B32.test(o.marketId) || !B32.test(tradingKeyHex) || !B32.test(d.networkId)) throw new Error('bad hex field');
  return Buffer.concat([
    Buffer.from(d.tag ?? 'PMORDER2'),
    Buffer.from(d.networkId, 'hex'),
    contractAddressXdr(d.contractId),
    Buffer.from(o.marketId, 'hex'),
    Buffer.from(tradingKeyHex, 'hex'),
    Buffer.from([o.outcome, o.side]),
    u64be(o.price),
    i128be(o.qty),
    u64be(o.expiry),
    u64be(o.nonce),
    i128be(o.maxFee ?? 0n),
    Buffer.from([0, 0, 0, (o.flags ?? 0) & 0xff]),
  ]);
}
export const orderHash = (d: Domain, o: Order, tradingKeyHex: string): string =>
  createHash('sha256')
    .update(orderMessage(d, o, tradingKeyHex))
    .digest('hex');

// ---- ed25519 trading keys (node:crypto) ----
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
export interface KeyPair {
  seed: string;
  publicKey: string;
}
export function keyFromSeed(seedHex: string): KeyPair {
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(seedHex, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  const pub = createPublicKey(priv).export({ format: 'der', type: 'spki' }) as Buffer;
  return { seed: seedHex, publicKey: hex(pub.subarray(SPKI.length)) };
}
export const newKey = (): KeyPair => keyFromSeed(randomBytes(32).toString('hex'));
export function signOrder(d: Domain, k: KeyPair, o: Order): SignedOrder {
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(k.seed, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  return { order: o, sig: hex(edSign(null, orderMessage(d, o, k.publicKey), priv)) };
}
/** Parsed public keys, bounded (oldest entry out): parsing the key costs almost as much as the ed25519 check itself. Only the PARSED KEY is cached, never a verification result: every signature is still verified. */
const PUB_MAX = 20_000;
const pubCache = new Map<string, KeyObject>();
function pubKeyOf(hexKey: string): KeyObject {
  const hit = pubCache.get(hexKey);
  if (hit) return hit;
  const k = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(hexKey, 'hex')]), format: 'der', type: 'spki' });
  if (pubCache.size >= PUB_MAX) pubCache.delete(pubCache.keys().next().value!);
  pubCache.set(hexKey, k);
  return k;
}
export function verifyOrder(d: Domain, so: SignedOrder, tradingKeyHex: string): boolean {
  if (((so.order.flags ?? 0) & 2) !== 0) return verifyWalletOrder(d, so, tradingKeyHex); // wallet-signed (SEP-53 digest); a wallet flag can never be satisfied by a plain trading-key signature
  try {
    const pub = pubKeyOf(tradingKeyHex);
    return edVerify(null, orderMessage(d, so.order, tradingKeyHex), pub, Buffer.from(so.sig, 'hex'));
  } catch {
    return false;
  }
}
/** Off-chain cancel authorization (the engine's book); on-chain cancel is a separate maker-signed transaction. */
export const cancelMessage = (hash: string) => Buffer.concat([Buffer.from('PMCANCEL1'), Buffer.from(hash, 'hex')]);
export function signCancel(k: KeyPair, hash: string): string {
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(k.seed, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  return hex(edSign(null, cancelMessage(hash), priv));
}
export function verifyCancel(tradingKeyHex: string, hash: string, sig: string): boolean {
  try {
    const pub = pubKeyOf(tradingKeyHex);
    return edVerify(null, cancelMessage(hash), pub, Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}

// ---- Phase 4.2: wallet-funded orders (flag bit 1). The wallet's own ed25519 key signs the SEP-53 digest of the order hash; the key is the one inside the G... address.
export const FLAG_WALLET = 2;
export const isWalletOrder = (o: { flags?: number }): boolean => ((o.flags ?? 0) & FLAG_WALLET) !== 0;
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();
/** SEP-53 signMessage digest of a hex string: sha256("Stellar Signed Message:\n" ++ hex). The contract builds exactly this from the order hash. */
export const sep53Digest = (hexString: string): Buffer =>
  sha256(Buffer.concat([Buffer.from('Stellar Signed Message:\n'), Buffer.from(hexString)]));
export const walletOrderDigest = (orderHashHex: string): Buffer => sep53Digest(orderHashHex);
/** hash a wallet signs to CANCEL one order: sha256("PMCANCEL1" ++ order hash); then SEP-53 over its hex (identical to the contract's cancel_digest). */
export const walletCancelDigest = (orderHashHex: string): Buffer =>
  sep53Digest(sha256(Buffer.concat([Buffer.from('PMCANCEL1'), Buffer.from(orderHashHex, 'hex')])).toString('hex'));
function edSignDigest(seedHex: string, digest: Buffer): string {
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(seedHex, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  return hex(edSign(null, digest, priv));
}
function edVerifyDigest(pubHex: string, digest: Buffer, sig: string): boolean {
  try {
    const pub = pubKeyOf(pubHex);
    return edVerify(null, digest, pub, Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}
/** Signs an order as a wallet would (wallet key seed = the 32-byte ed25519 seed of the Stellar account). Sets the wallet flag. */
export function signWalletOrder(d: Domain, k: KeyPair, o: Order): SignedOrder {
  const o2 = { ...o, flags: (o.flags ?? 0) | FLAG_WALLET };
  return { order: o2, sig: edSignDigest(k.seed, walletOrderDigest(orderHash(d, o2, k.publicKey))) };
}
export const verifyWalletOrder = (d: Domain, so: SignedOrder, walletKeyHex: string): boolean =>
  isWalletOrder(so.order) &&
  edVerifyDigest(walletKeyHex, walletOrderDigest(orderHash(d, so.order, walletKeyHex)), so.sig);
export const signWalletCancel = (k: KeyPair, hash: string): string => edSignDigest(k.seed, walletCancelDigest(hash));
export const verifyWalletCancel = (walletKeyHex: string, hash: string, sig: string): boolean =>
  edVerifyDigest(walletKeyHex, walletCancelDigest(hash), sig);
