import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { LocalLogin } from '../../src/beta/localLogin.js';
import { TokenVerifier } from '../../src/beta/auth.js';
const pem = () =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const A = 'a'.repeat(64),
  B = 'b'.repeat(64);
describe('login of a private copy', () => {
  it('the same secret is always the same user, another secret another one', () => {
    const l = new LocalLogin(pem()),
      v = new TokenVerifier([l.issuer]);
    const a = l.token(A)!,
      b = l.token(B)!;
    expect(v.userOf(a.token)).toBe(a.userId);
    expect(a.userId).toMatch(/^local:[0-9a-f]{32}$/);
    expect(l.token(A)!.userId).toBe(a.userId);
    expect(b.userId).not.toBe(a.userId);
    expect(a.userId).not.toContain(A.slice(0, 32));
  });
  it('refuses anything that is not a full secret', () => {
    const l = new LocalLogin(pem());
    for (const x of ['', 'a', A + 'a', A.toUpperCase(), 'g'.repeat(64), null, undefined, 1, {}, [A]])
      expect(l.token(x)).toBeNull();
  });
  it('a server without this login does not accept its tokens, nor those of another copy', () => {
    const l = new LocalLogin(pem()),
      t = l.token(A)!.token;
    expect(new TokenVerifier([]).userOf(t)).toBeNull();
    expect(new TokenVerifier([new LocalLogin(pem()).issuer]).userOf(t)).toBeNull();
    expect(new TokenVerifier([{ ...l.issuer, iss: 'privy.io' }]).userOf(t)).toBeNull();
  });
  it('a token ends after an hour', () => {
    let now = Math.floor(Date.now() / 1000);
    const l = new LocalLogin(pem(), () => now),
      v = new TokenVerifier([l.issuer], undefined, () => now),
      t = l.token(A)!.token;
    expect(v.userOf(t)).not.toBeNull();
    now += 3601;
    expect(v.userOf(t)).toBeNull();
  });
});
