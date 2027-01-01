import { describe, it, expect } from 'vitest';
import { RequestScheduler, ProviderError, ProviderOutage } from '../src/provider/scheduler.js';
import { redact } from '../src/redact.js';

function harness(responses: Array<() => Response | Promise<Response>>, over: Record<string, unknown> = {}) {
  let t = 1_000_000;
  const sleeps: number[] = [];
  const calls: { url: string; headers: any; at: number }[] = [];
  let i = 0;
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, headers: init?.headers, at: t });
    const r = responses[Math.min(i++, responses.length - 1)]!;
    return r();
  }) as unknown as typeof fetch;
  const s = new RequestScheduler({
    baseUrl: 'https://x.test',
    apiKey: 'SECRET-KEY-123456',
    rpm: 150,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
    random: () => 0.5,
    ...over,
  });
  return { s, calls, sleeps, clock: () => t };
}
const ok =
  (body: unknown = { data: [] }, h: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), { status: 200, headers: h });
const status =
  (code: number, h: Record<string, string> = {}) =>
  () =>
    new Response('{}', { status: code, headers: h });

describe('RequestScheduler', () => {
  it('spaces requests to the shared 150 rpm budget (400ms)', async () => {
    const { s, calls } = harness([ok()]);
    await Promise.all(['/a', '/b', '/c', '/d'].map((p) => s.get(p)));
    const gaps = calls.slice(1).map((c, i) => c.at - calls[i]!.at);
    expect(gaps.every((g) => g >= 399)).toBe(true);
    expect(calls[0]!.headers['x-api-key']).toBe('SECRET-KEY-123456');
  });
  it('never exceeds the budget over a minute', async () => {
    const { s, calls } = harness([ok()]);
    await Promise.all(Array.from({ length: 300 }, (_, i) => s.get('/p' + i)));
    const span = calls.at(-1)!.at - calls[0]!.at;
    expect(300 / (span / 60_000)).toBeLessThanOrEqual(152);
  });
  it('de-duplicates identical in-flight requests', async () => {
    const { s, calls } = harness([ok({ data: [1] })]);
    const [a, b, c] = await Promise.all([s.get('/same'), s.get('/same'), s.get('/same')]);
    expect(calls).toHaveLength(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(s.stats.deduped).toBe(2);
  });
  it('on 429 waits for RateLimit-Reset (no Retry-After) then succeeds', async () => {
    const { s, sleeps } = harness([status(429, { 'RateLimit-Reset': '7' }), ok()]);
    await s.get('/x');
    expect(sleeps.some((ms) => ms >= 7000 && ms < 8100)).toBe(true);
    expect(s.stats.rateLimited).toBe(1);
  });
  it('prefers Retry-After over RateLimit-Reset when present', async () => {
    const { s, sleeps } = harness([status(429, { 'Retry-After': '3', 'RateLimit-Reset': '30' }), ok()]);
    await s.get('/x');
    expect(sleeps.some((ms) => ms >= 3000 && ms < 4100)).toBe(true);
    expect(sleeps.some((ms) => ms >= 30000)).toBe(false);
  });
  it('retries 5xx with exponential backoff and jitter', async () => {
    const { s, sleeps } = harness([status(503), status(503), status(503), ok()], { breakerThreshold: 10 });
    await s.get('/x');
    const backoffs = sleeps.filter((x) => x >= 500);
    expect(backoffs.length).toBeGreaterThanOrEqual(3);
    expect(backoffs[1]!).toBeGreaterThan(backoffs[0]!);
    expect(backoffs[2]!).toBeGreaterThan(backoffs[1]!);
  });
  it('does not retry a non-retryable 404', async () => {
    const { s, calls } = harness([status(404)]);
    await expect(s.get('/missing')).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
  });
  it('opens the breaker on sustained outage, fails fast, then recovers after cooldown', async () => {
    const { s, calls, clock } = harness([status(500), status(500), status(500), status(500), status(500), ok()], {
      breakerThreshold: 5,
      breakerCooldownMs: 60_000,
    });
    await expect(s.get('/x')).rejects.toBeInstanceOf(ProviderOutage);
    const n = calls.length;
    await expect(s.get('/y')).rejects.toBeInstanceOf(ProviderOutage);
    expect(calls.length).toBe(n); // failed fast, no provider call
    (s as any).o.now = () => clock() + 61_000;
    await expect(s.get('/z')).resolves.toBeTruthy();
  });
  it('waits for the window when RateLimit-Remaining is nearly exhausted', async () => {
    const { s, sleeps } = harness([
      ok({}, { 'RateLimit-Limit': '250', 'RateLimit-Remaining': '3', 'RateLimit-Reset': '20' }),
      ok(),
    ]);
    await s.get('/a');
    await s.get('/b');
    expect(sleeps.some((ms) => ms >= 19_000)).toBe(true);
    expect(s.lastRateLimit).toBeNull();
  });
  it('network errors are retried and secrets never appear in error text', async () => {
    const { s } = harness(
      [
        () => {
          throw new Error('connect failed https://x.test with x-api-key: SECRET-KEY-123456');
        },
      ],
      { breakerThreshold: 99, maxAttempts: 2 },
    );
    const e: any = await s.get('/x').catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(String(e.message)).not.toContain('SECRET-KEY-123456');
  });
});

describe('redact', () => {
  it('scrubs env secrets, api-key headers, bearer tokens and DB passwords', () => {
    process.env['PREDICT_API_KEY'] = 'abcdef-live-key';
    const out = redact('k=abcdef-live-key x-api-key: zzz Authorization: Bearer tok123 postgres://u:pw@h/db');
    for (const bad of ['abcdef-live-key', 'zzz', 'tok123', ':pw@']) expect(out).not.toContain(bad);
    delete process.env['PREDICT_API_KEY'];
  });
});

import { errWithCause } from '../src/provider/scheduler.js';
describe('network failure diagnostics', () => {
  it('keeps the real reason hidden behind "TypeError: fetch failed"', () => {
    const e = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.predict.fun'), { code: 'ENOTFOUND' }),
    });
    expect(errWithCause(e)).toBe('TypeError: fetch failed [cause: ENOTFOUND]');
    expect(errWithCause(new Error('x'))).toBe('Error: x');
  });
});
