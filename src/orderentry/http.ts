// Phase 4: authenticated HTTP + SSE API over the order-entry service. External market makers connect here with an API key and sign their own orders with
// their own trading key: no internal signing key ever leaves the operator, and the API exposes nothing a normal user cannot do.
// Wire format: JSON, every integer (price, qty, expiry, nonce, maxFee) is a DECIMAL STRING. See docs/MARKET_MAKER_API.md.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { OrderEntryService, SubmitReq, SvcEvent } from './service.js';
import type { Order, SignedOrder } from '../clob/message.js';
import { redact } from '../redact.js';

const MAX_BODY = 32 * 1024;
const DEC = /^[0-9]{1,38}$/;
const STATUS: Record<string, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN_MAKER: 403,
  RATE_LIMITED: 429,
  BAD_REQUEST: 400,
  UNKNOWN_MARKET: 404,
  IDEMPOTENCY_CONFLICT: 409,
  HALTED: 503,
  SETTLEMENT_UNAVAILABLE: 503,
  CONGESTED: 503,
  QUEUE_LIMIT: 503,
  ACCOUNT_NOT_SYNCED: 409,
};
const ser = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

export function decodeOrder(o: unknown): Order {
  const r = o as Record<string, unknown>;
  if (!r || typeof r !== 'object') throw new Error('order must be an object');
  const dec = (k: string, opt = false): bigint | undefined => {
    const v = r[k];
    if (v === undefined && opt) return undefined;
    if (typeof v !== 'string' || !DEC.test(v)) throw new Error(`${k} must be a decimal string`);
    return BigInt(v);
  };
  if (typeof r.marketId !== 'string' || !/^[0-9a-f]{64}$/.test(r.marketId))
    throw new Error('marketId must be 64 hex chars');
  if (typeof r.maker !== 'string' || r.maker.length > 80) throw new Error('maker must be a string');
  if (r.outcome !== 0 && r.outcome !== 1) throw new Error('outcome must be 0 or 1');
  if (r.side !== 0 && r.side !== 1) throw new Error('side must be 0 or 1');
  const out: Order = {
    marketId: r.marketId,
    maker: r.maker,
    outcome: r.outcome,
    side: r.side,
    price: dec('price')!,
    qty: dec('qty')!,
    expiry: dec('expiry')!,
    nonce: dec('nonce')!,
  };
  const mf = dec('maxFee', true);
  if (mf !== undefined) out.maxFee = mf;
  if (r.flags !== undefined) {
    if (typeof r.flags !== 'number' || !Number.isInteger(r.flags) || r.flags < 0 || r.flags > 0xffffffff)
      throw new Error('flags must be a u32');
    out.flags = r.flags;
  }
  return out;
}
export const encodeOrder = (o: Order) => ({
  marketId: o.marketId,
  maker: o.maker,
  outcome: o.outcome,
  side: o.side,
  price: o.price.toString(),
  qty: o.qty.toString(),
  expiry: o.expiry.toString(),
  nonce: o.nonce.toString(),
  ...(o.maxFee !== undefined ? { maxFee: o.maxFee.toString() } : {}),
  ...(o.flags !== undefined ? { flags: o.flags } : {}),
});
export function decodeSubmit(b: unknown): SubmitReq {
  const r = b as Record<string, unknown>;
  if (!r || typeof r !== 'object') throw new Error('body must be an object');
  if (typeof r.clientOrderId !== 'string') throw new Error('clientOrderId required');
  if (typeof r.sig !== 'string' || !/^[0-9a-f]{128}$/.test(r.sig)) throw new Error('sig must be 128 hex chars');
  const tif = r.tif ?? 'GTC';
  if (tif !== 'GTC' && tif !== 'IOC' && tif !== 'FOK') throw new Error('tif must be GTC, IOC or FOK');
  const signed: SignedOrder = { order: decodeOrder(r.order), sig: r.sig };
  return { clientOrderId: r.clientOrderId, signed, tif, postOnly: r.postOnly === true } as SubmitReq;
}

export interface HttpCfg {
  port: number;
  host?: string;
  ipRatePerSec: number;
  ipBurst: number;
  maxStreams: number;
  heartbeatMs: number;
}
export const DEFAULT_HTTP: HttpCfg = {
  port: 0,
  host: '127.0.0.1',
  ipRatePerSec: 50,
  ipBurst: 100,
  maxStreams: 200,
  heartbeatMs: 15000,
};

export class OrderEntryHttp {
  readonly server: Server;
  private ipBuckets = new Map<string, { t: number; ts: number }>();
  private streams = 0;
  private unsub: (() => void) | null = null;
  private sinks = new Set<(e: SvcEvent) => void>();
  constructor(
    private readonly svc: OrderEntryService,
    private readonly cfg: HttpCfg = DEFAULT_HTTP,
    private readonly log: (s: string) => void = () => undefined,
  ) {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        this.log(redact(`http error: ${String((e as Error).message ?? e)}`));
        if (!res.headersSent) this.send(res, 500, { ok: false, code: 'INTERNAL', message: 'internal error' });
        else res.end();
      });
    });
    this.unsub = svc.subscribe((e) => {
      for (const s of this.sinks) s(e);
    });
  }
  listen(): Promise<number> {
    return new Promise((ok) =>
      this.server.listen(this.cfg.port, this.cfg.host ?? '127.0.0.1', () =>
        ok((this.server.address() as { port: number }).port),
      ),
    );
  }
  close(): Promise<void> {
    this.unsub?.();
    return new Promise((ok) => {
      this.server.closeAllConnections?.();
      this.server.close(() => ok());
    });
  }

  private send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
    const s = ser(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(s),
      ...extra,
    });
    res.end(s);
  }
  private result(res: ServerResponse, r: { ok: boolean; code?: string; retryAfterMs?: number }) {
    if (r.ok) return this.send(res, 200, r);
    const st = STATUS[r.code ?? ''] ?? 422;
    const extra: Record<string, string> = {};
    if (r.retryAfterMs) extra['retry-after'] = String(Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    this.send(res, st, r, extra);
  }
  private ipOk(ip: string): boolean {
    const now = Date.now();
    const b = this.ipBuckets.get(ip) ?? { t: this.cfg.ipBurst, ts: now };
    b.t = Math.min(this.cfg.ipBurst, b.t + ((now - b.ts) / 1000) * this.cfg.ipRatePerSec);
    b.ts = now;
    if (this.ipBuckets.size > 5000) this.ipBuckets.clear();
    this.ipBuckets.set(ip, b);
    if (b.t < 1) return false;
    b.t -= 1;
    return true;
  }
  private key(req: IncomingMessage): string {
    const a = req.headers['authorization'];
    if (typeof a === 'string' && a.startsWith('Bearer ')) return a.slice(7).trim();
    const k = req.headers['x-api-key'];
    return typeof k === 'string' ? k : '';
  }
  private body(req: IncomingMessage): Promise<unknown> {
    return new Promise((ok, no) => {
      let n = 0;
      const ch: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        n += c.length;
        if (n > MAX_BODY) {
          no(new Error('body too large'));
          req.destroy();
        } else ch.push(c);
      });
      req.on('end', () => {
        try {
          ok(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}'));
        } catch {
          no(new Error('invalid JSON'));
        }
      });
      req.on('error', no);
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!this.ipOk(ip))
      return this.send(
        res,
        429,
        { ok: false, code: 'RATE_LIMITED', message: 'too many requests from this address' },
        { 'retry-after': '1' },
      );
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const m = req.method ?? 'GET';
    const key = this.key(req);
    // ---- public
    if (m === 'GET' && path === '/v1/health') return this.send(res, 200, { ok: true });
    if (m === 'GET' && path === '/v1/markets')
      return this.send(res, 200, { ok: true, markets: this.svc.listMarkets() });
    let mt = /^\/v1\/markets\/([0-9a-f]{64})\/book$/.exec(path);
    if (m === 'GET' && mt) {
      const lv = Math.min(50, Math.max(1, Number(url.searchParams.get('levels') ?? 10) || 10));
      return this.result(res, this.svc.book(mt[1]!, lv));
    }
    if (m === 'GET' && path === '/v1/stream') return this.stream(req, res, url, key);
    // ---- authenticated
    try {
      if (m === 'POST' && path === '/v1/orders') {
        const r = await this.svc.submit(key, decodeSubmit({ ...((await this.body(req)) as object) }));
        return this.result(res, r);
      }
      if (m === 'POST' && path === '/v1/orders/cancel') {
        const b = (await this.body(req)) as Record<string, unknown>;
        if (typeof b.marketId !== 'string' || typeof b.sig !== 'string') throw new Error('marketId and sig required');
        return this.result(
          res,
          await this.svc.cancel(key, {
            marketId: b.marketId,
            ...(typeof b.hash === 'string' ? { hash: b.hash } : {}),
            ...(typeof b.clientOrderId === 'string' ? { clientOrderId: b.clientOrderId } : {}),
            sig: b.sig,
          }),
        );
      }
      if (m === 'POST' && path === '/v1/orders/replace') {
        const b = (await this.body(req)) as Record<string, unknown>;
        if (typeof b.marketId !== 'string' || typeof b.cancelHash !== 'string' || typeof b.cancelSig !== 'string')
          throw new Error('marketId, cancelHash, cancelSig required');
        return this.result(
          res,
          await this.svc.replace(key, {
            marketId: b.marketId,
            cancelHash: b.cancelHash,
            cancelSig: b.cancelSig,
            next: decodeSubmit(b.next),
          }),
        );
      }
      if (m === 'GET' && path === '/v1/orders')
        return this.result(res, this.svc.openOrders(key, url.searchParams.get('marketId') ?? undefined));
      mt = /^\/v1\/orders\/([0-9a-f]{64})$/.exec(path);
      if (m === 'GET' && mt) return this.result(res, this.svc.orderStatus(key, mt[1]!));
      if (m === 'GET' && path === '/v1/balances') return this.result(res, this.svc.balances(key));
      if (m === 'GET' && path === '/v1/positions') return this.result(res, this.svc.positions(key));
      if (m === 'GET' && path === '/v1/balances/provisional')
        return this.result(res, this.svc.provisionalBalances(key));
      if (m === 'GET' && path === '/v1/withdrawable') return this.result(res, this.svc.withdrawableCash(key));
      if (m === 'GET' && path === '/v1/fills') return this.result(res, this.svc.accountFills(key));
      mt = /^\/v1\/fills\/([0-9a-f]{1,128})$/.exec(path);
      if (m === 'GET' && mt) return this.result(res, this.svc.settlementStatus(key, mt[1]!));
    } catch (e) {
      return this.send(res, 400, {
        ok: false,
        code: 'BAD_REQUEST',
        message: String((e as Error).message).slice(0, 200),
      });
    }
    this.send(res, 404, { ok: false, code: 'NOT_FOUND', message: 'unknown endpoint' });
  }

  /** Server-sent events: public `book` + `market` events for the requested markets; with an API key also that account's own `order` and `fill` events. */
  private stream(req: IncomingMessage, res: ServerResponse, url: URL, key: string) {
    if (this.streams >= this.cfg.maxStreams)
      return this.send(res, 503, { ok: false, code: 'BUSY', message: 'too many streams' });
    const who = key ? this.svc.whoami(key) : null;
    if (key && !who) return this.send(res, 401, { ok: false, code: 'UNAUTHENTICATED', message: 'invalid API key' });
    const want = new Set((url.searchParams.get('markets') ?? '').split(',').filter((x) => /^[0-9a-f]{64}$/.test(x)));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': connected\n\n');
    this.streams++;
    let id = 0;
    const write = (ev: string, data: unknown) => {
      if (!res.writableEnded) res.write(`id: ${++id}\nevent: ${ev}\ndata: ${ser(data)}\n\n`);
    };
    const sink = (e: SvcEvent) => {
      if (e.type === 'book' || e.type === 'market') {
        if (want.size && !want.has(e.marketId)) return;
        write(e.type, e);
      } else if (who) {
        if (e.type === 'order' && e.accountId === who.accountId) write('order', e);
        else if (e.type === 'fill' && e.accountIds.includes(who.accountId)) write('fill', e);
      }
    };
    this.sinks.add(sink);
    const hb = setInterval(() => {
      if (!res.writableEnded) res.write(': hb\n\n');
    }, this.cfg.heartbeatMs);
    const done = () => {
      clearInterval(hb);
      this.sinks.delete(sink);
      this.streams--;
    };
    let closed = false;
    req.on('close', () => {
      if (!closed) {
        closed = true;
        done();
      }
    });
    // initial snapshots so a late joiner is consistent
    for (const mk of this.svc.listMarkets())
      if (!want.size || want.has(mk.id)) {
        const b = this.svc.book(mk.id, 20);
        if (b.ok) write('book', { type: 'book', ...b });
      }
  }
}
