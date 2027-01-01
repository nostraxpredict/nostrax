// Login check. Privy signs a short access token (JWT, ES256) for the logged-in person; the server only verifies it with Privy's public key. No password, email or Privy secret is needed here.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
export interface Issuer {
  iss: string;
  aud: string;
  /** PEM */
  publicKey: string;
  /** prefix put in front of the user id, so two issuers can never name the same person */
  prefix?: string;
}
/** A key pasted into a settings page often loses its line breaks, or gets quotes or spaces around it: rebuild the standard form. Only the layout is repaired, never the key. */
export const tidyKey = (s: string): string => {
  const b = s
    .replace(/\\n/g, '\n')
    .replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '')
    .replace(/[\s"']/g, '');
  return `-----BEGIN PUBLIC KEY-----\n${(b.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PUBLIC KEY-----\n`;
};
const j = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Record<string, unknown>;
export class TokenVerifier {
  private keys: { i: Issuer; k: KeyObject }[];
  constructor(
    issuers: Issuer[],
    /** an unreadable key switches off only that login, never the whole program */
    onBad: (iss: string) => void = (iss) => {
      throw new Error(`the public key of ${iss} is not readable`);
    },
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.keys = issuers.flatMap((i) => {
      try {
        return [{ i, k: createPublicKey(tidyKey(i.publicKey)) }];
      } catch {
        onBad(i.iss);
        return [];
      }
    });
  }
  /** Replaces the extra keys of an issuer by its published list (Privy publishes more than one and may change them); the configured key always stays. An empty or unreadable list changes nothing. Returns how many were read. */
  setPublished(i: Omit<Issuer, 'publicKey'>, jwks: unknown): number {
    const l = (jwks as { keys?: unknown[] } | null)?.keys;
    if (!Array.isArray(l)) return 0;
    const add = l.slice(0, 10).flatMap((x) => {
      try {
        const o = x as { kty?: string; crv?: string };
        return o.kty === 'EC' && o.crv === 'P-256' ? [createPublicKey({ key: x as never, format: 'jwk' })] : [];
      } catch {
        return [];
      }
    });
    if (!add.length) return 0;
    this.published.set(
      i.iss,
      add.map((k) => ({ i: { ...i, publicKey: '' }, k })),
    );
    return add.length;
  }
  private published = new Map<string, { i: Issuer; k: KeyObject }[]>();
  /** the user id, or null for anything that is not a valid, unexpired token of a known issuer */
  userOf(token: string): string | null {
    try {
      if (token.length > 4096) return null;
      const p = token.split('.');
      if (p.length !== 3) return null;
      const h = j(p[0]!),
        b = j(p[1]!);
      if (h['alg'] !== 'ES256') return null;
      const es = [...this.keys, ...[...this.published.values()].flat()].filter(
        (x) =>
          x.i.iss === b['iss'] && (b['aud'] === x.i.aud || (Array.isArray(b['aud']) && b['aud'].includes(x.i.aud))),
      );
      const e = es.find((x) =>
        verify(
          'sha256',
          Buffer.from(`${p[0]}.${p[1]}`),
          { key: x.k, dsaEncoding: 'ieee-p1363' },
          Buffer.from(p[2]!, 'base64url'),
        ),
      );
      if (!e) return null;
      const t = this.now();
      if (typeof b['exp'] !== 'number' || b['exp'] <= t || (typeof b['iat'] === 'number' && b['iat'] > t + 60))
        return null;
      const sub = b['sub'];
      return typeof sub === 'string' && sub.length > 0 && sub.length <= 200 ? (e.i.prefix ?? '') + sub : null;
    } catch {
      return null;
    }
  }
}
