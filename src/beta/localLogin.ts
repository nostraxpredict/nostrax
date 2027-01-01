// Login for a private copy on your own computer (scripts/local-start.ts), so that it needs no Privy app. The page keeps a random secret in the browser; whoever has it is that user.
// Never used on the public server: main.ts refuses to start with both logins. A name made here starts with "local:", so it can never be the name of a Privy user.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import type { Issuer } from './auth.js';
const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
export class LocalLogin {
  private readonly key: KeyObject;
  readonly issuer: Issuer;
  constructor(
    pem: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.key = createPrivateKey(pem);
    this.issuer = {
      iss: 'nostrax-local',
      aud: 'nostrax-local',
      prefix: 'local:',
      publicKey: createPublicKey(this.key).export({ type: 'spki', format: 'pem' }) as string,
    };
  }
  /** null = not a usable secret */
  token(secret: unknown): { userId: string; token: string } | null {
    if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) return null;
    const sub = createHash('sha256').update(`nostrax local user ${secret}`).digest('hex').slice(0, 32),
      t = this.now(),
      m = `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ iss: this.issuer.iss, aud: this.issuer.aud, sub, iat: t, exp: t + 3600 })}`;
    return {
      userId: `local:${sub}`,
      token: `${m}.${sign('sha256', Buffer.from(m), { key: this.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`,
    };
  }
}
