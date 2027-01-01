// The page server: stands in front of the trading server, delivers the web page and passes /api/ on. It keeps no state and no keys, so a new version of the page goes live
// without touching trading, and the page stays open while the trading server restarts: then public answers come from the last ones seen, and orders get a clear "short update" answer.
import { Agent, createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { servePage } from '../beta/page.js';
import type { SeoMarket } from '../beta/seo.js';

export interface FrontCfg {
  port: number;
  host?: string;
  webDir: string;
  /** address of the trading server, e.g. http://beta-app.railway.internal:8080 */
  upstream: string;
  /** behind Railway's entrance: the visitor's address stands in x-real-ip; otherwise the connection's address is used */
  proxied: boolean;
  /** the public address, for search engines (beta/seo.ts) */
  site?: string;
  /** how long an answer may take (ms), default 10 minutes: opening an account waits for several Stellar transactions. Live events have no limit. */
  timeoutMs?: number;
}
/** public answers that may be repeated while the trading server is away; never anything of a user */
const REPEAT = /^\/api\/(config|cards|market|rounds|leaderboard|bot)(\/|\?|$)/;
const MAX_KEPT = 400,
  MAX_BYTES = 300_000;
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'x-forwarded-for',
  'x-real-ip',
]);
/** the request surely never reached the trading server */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

export class Front {
  readonly server: Server;
  /** a new connection for every request: a kept one may be closed by the trading server in the very moment it is used again, and then nobody knows whether an order arrived */
  private readonly agent = new Agent({ keepAlive: false });
  private readonly kept = new Map<string, { type: string; body: Buffer }>();
  readonly stats = { passed: 0, away: 0, repeated: 0 };
  constructor(private readonly c: FrontCfg) {
    this.server = createServer((q, s) => this.handle(q, s));
  }
  private markets: readonly SeoMarket[] = [];
  private reading: NodeJS.Timeout | null = null;
  /** the list of markets, for titles and the list of pages; the last one stays while trading is away */
  readMarkets(): Promise<void> {
    return new Promise((ok) => {
      const q = request(
        new URL('/api/config', this.c.upstream),
        { agent: this.agent, headers: { 'x-nostrax-front': '1' }, timeout: 10_000 },
        (r) => {
          const parts: Buffer[] = [];
          r.on('data', (d: Buffer) => parts.push(d));
          r.on('error', () => ok());
          r.on('end', () => {
            try {
              const j = JSON.parse(Buffer.concat(parts).toString()) as { markets?: SeoMarket[] };
              if (r.statusCode === 200 && j.markets?.length) this.markets = j.markets;
            } catch {
              /* asked again in a minute */
            }
            ok();
          });
        },
      );
      q.on('timeout', () => q.destroy());
      q.on('error', () => ok());
      q.end();
    });
  }
  listen(): Promise<number> {
    void this.readMarkets();
    this.reading = setInterval(() => void this.readMarkets(), 60_000);
    this.reading.unref();
    return new Promise((ok) =>
      this.server.listen({ port: this.c.port, ...(this.c.host ? { host: this.c.host } : {}) }, () =>
        ok((this.server.address() as { port: number }).port),
      ),
    );
  }
  close(): Promise<void> {
    if (this.reading) clearInterval(this.reading);
    return new Promise((ok) => {
      this.server.close(() => ok());
      this.server.closeIdleConnections();
      setTimeout(() => this.server.closeAllConnections(), 1000).unref();
    });
  }
  private json(s: ServerResponse, status: number, code: string, message: string): void {
    if (s.headersSent) return void s.destroy();
    s.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '3' });
    s.end(JSON.stringify({ ok: false, code, message }));
  }
  private handle(q: IncomingMessage, s: ServerResponse): void {
    s.setHeader('x-content-type-options', 'nosniff');
    s.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    s.setHeader('x-frame-options', 'DENY');
    const url = q.url ?? '/',
      p = url.split('?')[0]!;
    if (p === '/front/health') {
      s.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return void s.end(JSON.stringify({ ok: true, ...this.stats }));
    }
    if (p.startsWith('/api/')) return this.pass(q, s, url);
    const no = servePage(this.c.webDir, q.method ?? 'GET', p, s, {
      site: this.c.site ?? '',
      markets: () => this.markets,
    });
    if (no) this.json(s, no, no === 400 ? 'BAD_REQUEST' : 'NOT_FOUND', no === 400 ? 'bad address' : 'not found');
  }
  private pass(q: IncomingMessage, s: ServerResponse, url: string): void {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(q.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
    const seen = this.c.proxied ? q.headers['x-real-ip'] : undefined;
    headers['x-real-ip'] = typeof seen === 'string' && seen ? seen : (q.socket.remoteAddress ?? '?');
    const read = q.method === 'GET',
      keep = read && !q.headers.authorization && REPEAT.test(url),
      live = url.startsWith('/api/stream');
    let gone = false;
    const up = request(
      new URL(url, this.c.upstream),
      { method: q.method ?? 'GET', headers, agent: this.agent },
      (r) => {
        this.stats.passed++;
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
        if (live) up.setTimeout(0);
        s.writeHead(r.statusCode ?? 502, out);
        const parts: Buffer[] = [];
        let size = 0;
        if (keep && r.statusCode === 200)
          r.on('data', (d: Buffer) => {
            size += d.length;
            if (size <= MAX_BYTES) parts.push(d);
          });
        r.on('end', () => {
          if (size && size <= MAX_BYTES)
            this.remember(url, String(r.headers['content-type'] ?? ''), Buffer.concat(parts));
        });
        r.on('error', () => s.destroy());
        r.on('aborted', () => s.destroy());
        r.pipe(s);
      },
    );
    up.setTimeout(this.c.timeoutMs ?? 600_000, () => up.destroy(Object.assign(new Error('slow'), { code: 'SLOW' })));
    up.on('error', (e: NodeJS.ErrnoException) => {
      if (gone) return;
      this.stats.away++;
      const old = keep ? this.kept.get(url) : undefined;
      if (old && !s.headersSent) {
        this.stats.repeated++;
        s.writeHead(200, { 'content-type': old.type, 'cache-control': 'no-store', 'x-nostrax-repeated': '1' });
        return void s.end(old.body);
      }
      if (read || NOT_SENT.has(e.code ?? ''))
        return this.json(s, 503, 'HALTED', 'short update in progress; nothing was sent, please try again in a moment');
      // the connection broke after the request had left: it may or may not have arrived
      this.json(
        s,
        503,
        'TRY_AGAIN',
        'No answer arrived. Look at your open orders and your balance before you try again.',
      );
    });
    s.on('close', () => {
      if (s.writableFinished) return;
      gone = true;
      up.destroy(); // the visitor left
    });
    q.pipe(up);
  }
  private remember(url: string, type: string, body: Buffer): void {
    this.kept.delete(url);
    this.kept.set(url, { type, body });
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
  }
}
