// The page server: the page stays open while the trading server restarts, nothing private is ever repeated, and nobody is told that an order was not sent when that is not certain.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Front } from '../../src/front/server.js';

const LIST = [{ key: 'btc-sol', title: 'BTC vs SOL', question: 'Which one?', kind: 'rounds', lengthS: 300 }];
let dir: string, front: Front, base: string, up: Server, port: number;
let calls: { method: string; url: string; ip: unknown; auth: unknown; body: string }[] = [];
const answer = (q: IncomingMessage, s: ServerResponse) => {
  let body = '';
  q.on('data', (d) => (body += d));
  q.on('end', () => {
    if (q.headers['x-nostrax-front']) return void s.end(JSON.stringify({ ok: true, markets: LIST })); // the page server's own question
    calls.push({ method: q.method!, url: q.url!, ip: q.headers['x-real-ip'], auth: q.headers.authorization, body });
    if (q.url === '/api/stream') {
      s.writeHead(200, { 'content-type': 'text/event-stream' });
      return void s.write('event: price\ndata: {"a":1}\n\n');
    }
    if (body.includes('slow')) return void setTimeout(() => s.end('{"ok":true}'), 1200);
    if (q.url === '/api/orders' && body.includes('break')) return void q.socket.destroy();
    if (q.url === '/api/me' && !q.headers.authorization) s.writeHead(401, { 'content-type': 'application/json' });
    else s.writeHead(200, { 'content-type': 'application/json' });
    s.end(JSON.stringify({ ok: true, url: q.url, n: calls.length }));
  });
};
const start = (p = 0) =>
  new Promise<void>((ok) => {
    up = createServer(answer);
    up.listen(p, '127.0.0.1', () => {
      port = (up.address() as { port: number }).port;
      ok();
    });
  });
const stop = () =>
  new Promise<void>((ok) => {
    up.close(() => ok());
    up.closeAllConnections();
  });
beforeEach(async () => {
  calls = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-'));
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(
    path.join(dir, 'web', 'index.html'),
    '<html><head><title>x</title></head><body><p>page</p></body></html>',
  );
  fs.writeFileSync(path.join(dir, 'web', 'preview.png'), 'png');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
  await start();
  front = new Front({
    port: 0,
    host: '127.0.0.1',
    webDir: path.join(dir, 'web'),
    upstream: `http://127.0.0.1:${port}`,
    proxied: false,
    site: 'https://example.org',
  });
  base = `http://127.0.0.1:${await front.listen()}`;
});
afterEach(async () => {
  await front.close();
  await stop().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
const get = async (u: string, h: Record<string, string> = {}) => {
  const r = await fetch(base + u, { headers: h });
  return { status: r.status, text: await r.text(), h: r.headers };
};
const post = async (u: string, body: string) => {
  const r = await fetch(base + u, { method: 'POST', body, headers: { authorization: 'Bearer x' } });
  return { status: r.status, j: (await r.json()) as { ok: boolean; code: string } };
};

describe('page server', () => {
  it('delivers the page and its files, and nothing outside', async () => {
    expect((await get('/')).text).toContain('page');
    expect((await get('/btc-sol')).text).toContain('page');
    expect((await get('/preview.png')).h.get('content-type')).toBe('image/png');
    expect((await get('/nothing.js')).status).toBe(404);
    for (const x of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt'])
      expect((await get(x)).text).not.toContain('secret');
    expect(calls).toEqual([]);
  });
  it('gives every address its title, also while trading is away; unknown addresses are "not found"', async () => {
    await front.readMarkets();
    await stop();
    expect((await get('/btc-sol')).text).toContain('<title>BTC vs SOL, 5 minutes · Nostrax</title>');
    expect((await get('/nothing')).status).toBe(404);
    expect((await get('/sitemap.xml')).text).toContain('https://example.org/btc-sol');
    expect((await get('/robots.txt')).text).toContain('Sitemap:');
  });
  it('passes requests on unchanged, with the real address of the visitor', async () => {
    const r = await get('/api/rounds?market=btc&limit=3', { 'x-real-ip': '6.6.6.6', authorization: 'Bearer t' });
    expect(JSON.parse(r.text).url).toBe('/api/rounds?market=btc&limit=3');
    expect(calls[0]).toMatchObject({ method: 'GET', auth: 'Bearer t' });
    expect(calls[0]!.ip).not.toBe('6.6.6.6'); // nobody can pretend to be somebody else
    expect((await post('/api/orders', '{"a":1}')).status).toBe(200);
    expect(calls[1]).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect((await get('/api/me')).status).toBe(401);
  });
  it('while trading restarts: the page and public answers stay, private ones and orders get a clear answer', async () => {
    const first = (await get('/api/config')).text;
    await get('/api/me', { authorization: 'Bearer t' });
    await get('/api/config?x=1', { authorization: 'Bearer t' });
    await stop();
    expect((await get('/')).text).toContain('page');
    const again = await get('/api/config');
    expect([again.status, again.text, again.h.get('x-nostrax-repeated')]).toEqual([200, first, '1']);
    for (const [u, h] of [
      ['/api/me', { authorization: 'Bearer t' }],
      ['/api/me', {}],
      ['/api/config?x=1', {}],
      ['/api/health', {}],
    ] as const)
      expect((await get(u, h)).status).toBe(503);
    expect((await post('/api/orders', '{}')).j.code).toBe('HALTED');
    await start(port);
    expect((await get('/api/config')).h.get('x-nostrax-repeated')).toBeNull();
    expect((await post('/api/orders', '{}')).status).toBe(200);
  });
  it('an order whose answer got lost is never called "not sent", and is not sent a second time', async () => {
    const r = await post('/api/orders', '{"break":1}');
    expect([r.status, r.j.code]).toEqual([503, 'TRY_AGAIN']);
    expect(calls.filter((c) => c.method === 'POST').length).toBe(1);
  });
  it('orders after a pause never meet a connection that the trading server is just closing', async () => {
    up.keepAliveTimeout = 40;
    for (let i = 0; i < 40; i++) {
      expect((await post('/api/orders', `{"i":${i}}`)).status).toBe(200);
      await new Promise((z) => setTimeout(z, 36 + (i % 10)));
    }
    expect(calls.length).toBe(40);
  });
  it('a slow answer (opening an account) is waited for; a limit, where set, is not called "not sent"', async () => {
    expect((await post('/api/onboard/sign', 'slow')).status).toBe(200);
    const short = new Front({
      port: 0,
      host: '127.0.0.1',
      webDir: dir,
      upstream: `http://127.0.0.1:${port}`,
      proxied: false,
      timeoutMs: 200,
    });
    const at = `http://127.0.0.1:${await short.listen()}`,
      r = await fetch(`${at}/api/orders`, { method: 'POST', body: 'slow' });
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([503, 'TRY_AGAIN']);
    await short.close();
  });
  it('live events pass through at once and end when trading stops, so that the page connects again', async () => {
    const r = await fetch(`${base}/api/stream`);
    const rd = r.body!.getReader();
    expect(new TextDecoder().decode((await rd.read()).value)).toContain('event: price');
    await stop();
    const end = await rd.read().then(
      (x) => x.done,
      () => true,
    );
    expect(end).toBe(true);
    expect((await get('/api/stream')).status).toBe(503);
  });
  it('a closed page closes its connection to the trading server', async () => {
    const ac = new AbortController();
    const r = await fetch(`${base}/api/stream`, { signal: ac.signal });
    await r.body!.getReader().read();
    ac.abort();
    for (let i = 0; i < 50; i++) {
      const n = await new Promise<number>((ok) => up.getConnections((_e, k) => ok(k)));
      if (n === 0) return;
      await new Promise((z) => setTimeout(z, 20));
    }
    throw new Error('the connection stayed open');
  });
});
