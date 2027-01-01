// The few functions of node:crypto that the matching program uses, for a browser. Only for the checker: it verifies, it never signs.
import * as ed from '@noble/ed25519';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { Buffer } from 'buffer';
ed.hashes.sha512 = sha512;
const u8 = (x: string | Uint8Array) => (typeof x === 'string' ? Buffer.from(x) : x);
export const createHash = (name: string) => {
  if (name !== 'sha256') throw new Error('unknown hash');
  const h = sha256.create(),
    o = {
      update: (x: string | Uint8Array) => {
        h.update(u8(x));
        return o;
      },
      digest: (f?: 'hex') => {
        const b = Buffer.from(h.digest());
        return f ? b.toString(f) : b;
      },
    };
  return o;
};
export type KeyObject = { raw: Uint8Array };
export const createPublicKey = (k: { key: Uint8Array }): KeyObject => {
  if (k.key.length !== 44) throw new Error('bad key');
  return { raw: Uint8Array.from(k.key.subarray(12)) };
};
export const verify = (_a: null, m: Uint8Array, k: KeyObject, sig: Uint8Array): boolean =>
  ed.verify(Uint8Array.from(sig), Uint8Array.from(m), k.raw, { zip215: false });
const never = (): never => {
  throw new Error('the checker does not sign');
};
export const createPrivateKey = never,
  sign = never,
  randomBytes = never;
