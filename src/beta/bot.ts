// The market maker of the beta: an ordinary account (same order door, limits, fees and settlement as everybody) that always offers both sides and follows the live prices. Test dollars only; no promise of profit.
import { log, redact } from '../redact.js';
import { signCancel, signOrder, type Domain, type KeyPair, type Order } from '../clob/message.js';
import { maxPossibleFee } from '../clob/fees.js';
import type { Market } from './markets.js';
import { TAKER_BPS, type BetaApp, type Round, type TimedRound } from './app.js';
import { DEFAULT_QUOTES, EST, fairYes, quotes, RelVol, type QuoteCfg } from './fair.js';
export interface BotCfg {
  app: BetaApp;
  /** a series of rounds, or (sports, politics) one market with the price to follow; null = nothing to offer */
  market:
    | Market
    | (() => {
        round: Round;
        p: number;
        /** part of the normal size, e.g. for one of many dates */
        scale?: number;
      } | null);
  domain: Domain;
  accountId: string;
  address: string;
  key: KeyPair;
  quotes?: Partial<QuoteCfg>;
  /** stops for the day after losing this much */
  maxDayLossUsd: number;
  /** two bots of one account must never use the same number for an order: 0 or 1 */
  lane?: 0 | 1 | 2;
  /** many bots on one account: they share this counter instead of lanes */
  counter?: { n: number };
  /** long rounds: the volatility of the last hours or days instead of the last minutes, fewer changes of the offers, and the next round only shortly before it starts */
  long?: {
    /** measured factor on that volatility (scripts/beta-long-check.ts) */
    scale: number;
    sigma: () => number | null;
    move: number;
    minMs: number;
    keepMs: number;
    nextLeadS: number;
  };
  /** quotes are pulled when the newest price of either coin is older than this */
  maxAgeMs?: number;
}
interface Live {
  hash: string;
  outcome: 0 | 1;
  price: number;
  shares: number;
}
export class Bot {
  vol = new RelVol();
  private live = new Map<string, { mid: number; at: number; net: bigint; orders: Live[] }>();
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  private seq = 0;
  private stopped = '';
  private readonly q: QuoteCfg;
  readonly stats = { placed: 0, refused: 0, cancelled: 0, pulled: 0 };
  private lastWhy = '';
  constructor(private readonly c: BotCfg) {
    this.q = { ...DEFAULT_QUOTES, ...c.quotes };
  }
  get status(): { quoting: boolean; reason: string; sigma: number } {
    const n = [...this.live.values()].reduce((a, x) => a + x.orders.length, 0);
    return { quoting: n > 0, reason: this.stopped || this.lastWhy, sigma: this.sigma() ?? 0 };
  }
  private sigma(): number | null {
    return this.c.long ? this.c.long.sigma() : this.vol.ready ? this.vol.sigma : null;
  }
  start(everyMs = 250): void {
    this.timer = setInterval(() => void this.step(), everyMs);
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const id of [...this.live.keys()]) await this.pull(id);
  }
  dayLoss(lossUsd: number): void {
    this.stopped = lossUsd >= this.c.maxDayLossUsd ? 'daily loss limit reached' : '';
  }
  private async pull(id: string): Promise<boolean> {
    const l = this.live.get(id);
    if (!l) return true;
    const key = this.c.app.apiKey(this.c.accountId)!;
    const left: Live[] = [];
    for (const o of l.orders) {
      const r = await this.c.app.svc.cancel(key, { marketId: id, hash: o.hash, sig: signCancel(this.c.key, o.hash) });
      if (r.ok) this.stats.cancelled++;
      else if (r.code === 'RATE_LIMITED')
        left.push(o); /* every other refusal means the order is no longer in the book */
    }
    if (left.length) {
      l.orders = left;
      return false;
    }
    this.live.delete(id);
    return true;
  }
  async step(): Promise<void> {
    if (typeof this.c.market === 'function') return this.stepEvent(this.c.market);
    if (this.busy) return;
    this.busy = true;
    try {
      const { app } = this.c,
        now = app.now(),
        P = app.c.prices,
        m = this.c.market as Market,
        y = P.now(m.pair[0]),
        n = P.now(m.pair[1]);
      if (!this.vol.ready) {
        const past = RelVol.from((t) => {
          const a = P.close(m.pair[0], t),
            b = P.close(m.pair[1], t);
          return a && b ? Math.log(a) - Math.log(b) : undefined;
        }, now / 1000);
        if (past.ready) this.vol = past;
      }
      if (y && n) this.vol.update(now / 1000, Math.log(y.price) - Math.log(n.price));
      const stale = !P.usable(now, this.c.maxAgeMs ?? 3000, 20_000, m.pair);
      const why =
        this.stopped ||
        (stale || app.minuteAge(m) > 100 ? 'no fresh prices' : this.sigma() === null ? 'learning the market' : '');
      this.lastWhy = why;
      const cur = app.current(m),
        next = app.roundOf(m, cur.endS);
      for (const id of [...this.live.keys()])
        if (why || (id !== cur.id && id !== next.id)) {
          if (this.live.get(id)!.orders.length) this.stats.pulled++;
          await this.pull(id);
        }
      if (why) return;
      await this.quote(cur);
      if (!this.c.long || cur.endS - now / 1000 <= this.c.long.nextLeadS) await this.quote(next);
    } catch (e) {
      log('warn', `bot: ${redact(e).slice(0, 160)}`);
    } finally {
      this.busy = false;
    }
  }
  private async stepEvent(get: () => { round: Round; p: number; scale?: number } | null): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const e = get(),
        { app } = this.c,
        now = app.now();
      const why = this.stopped || (e && app.rounds.has(e.round.id) ? '' : 'no price to follow');
      this.lastWhy = why;
      for (const id of [...this.live.keys()])
        if (why || id !== e!.round.id) {
          if (this.live.get(id)!.orders.length) this.stats.pulled++;
          await this.pull(id);
        }
      if (why) return;
      const r = e!.round,
        st = { left: r.endS - now / 1000, lead: 0, known: 0 };
      const p0 = app.position(r.id, this.c.address),
        pos = { yes: Number(p0.yes) / 1e7, no: Number(p0.no) / 1e7, spent: Number(p0.paid) / 1e7 },
        k = e!.scale ?? 1,
        want = quotes(
          e!.p,
          0,
          0,
          st,
          pos,
          k === 1 ? this.q : { ...this.q, sizeUsd: this.q.sizeUsd * k, maxRoundLossUsd: this.q.maxRoundLossUsd * k },
        );
      await this.place(r, want, p0.yes - p0.no, 600_000, BigInt(Math.min(r.endS, Math.floor(now / 1000) + 3600)));
    } catch (x) {
      log('warn', `bot: ${redact(x).slice(0, 160)}`);
    } finally {
      this.busy = false;
    }
  }
  private async quote(r: TimedRound): Promise<void> {
    const { app } = this.c,
      st = app.state(r);
    if (!st || !app.rounds.has(r.id)) {
      await this.pull(r.id);
      return;
    }
    const p0 = app.position(r.id, this.c.address),
      U = 1e7,
      sigma = this.sigma() ?? 0,
      L = this.c.long;
    if (!sigma) {
      await this.pull(r.id);
      return;
    }
    const f = fairYes(st, sigma, L ? { ...EST, scale: L.scale } : EST),
      pos = { yes: Number(p0.yes) / U, no: Number(p0.no) / U, spent: Number(p0.paid) / U };
    await this.place(
      r,
      quotes(f.p, f.sd, sigma, st, pos, this.q),
      p0.yes - p0.no,
      L?.keepMs ?? 20_000,
      L ? BigInt(Math.min(r.endS, Math.floor(app.now() / 1000) + 3600)) : BigInt(r.endS),
      L?.move,
      L?.minMs,
    );
  }
  /** replaces our offers when the price or our position has changed, at the latest after `keepMs` */
  private async place(
    r: Round,
    want: ReturnType<typeof quotes>,
    net: bigint,
    keepMs: number,
    expiry: bigint,
    move = 0.003,
    minMs = 400,
  ): Promise<void> {
    const { app } = this.c,
      have = this.live.get(r.id),
      now = app.now();
    if (
      have &&
      want.quotes.length &&
      have.net === net &&
      now - have.at < keepMs &&
      (Math.abs(want.mid - have.mid) < move || now - have.at < minMs)
    )
      return;
    if (!(await this.pull(r.id)) || !want.quotes.length) return;
    const l = { mid: want.mid, at: now, net, orders: [] as Live[] };
    this.live.set(r.id, l);
    const key = app.apiKey(this.c.accountId)!;
    for (const x of want.quotes) {
      const nonce = this.c.counter
        ? BigInt((this.c.counter.n = Math.max(this.c.counter.n + 1, now * 1000)))
        : BigInt(now) * 1000n + BigInt((this.c.lane ?? 0) * 300 + (this.seq++ % 300));
      const o: Order = {
        marketId: r.id,
        maker: this.c.address,
        outcome: x.outcome,
        side: 0,
        price: BigInt(Math.round(x.price * 1e6)),
        qty: BigInt(x.shares) * 10_000_000n,
        expiry,
        nonce,
        maxFee: maxPossibleFee(TAKER_BPS, BigInt(x.shares) * 10_000_000n),
      };
      const res = await app.svc.submit(key, {
        clientOrderId: `mm-${nonce}`,
        signed: signOrder(this.c.domain, this.c.key, o),
        tif: 'GTC',
        postOnly: true,
      });
      if (res.ok) {
        this.stats.placed++;
        l.orders.push({ hash: res.hash, outcome: x.outcome, price: x.price, shares: x.shares });
      } else {
        this.stats.refused++;
        this.lastWhy = res.code;
        if (res.code === 'RATE_LIMITED') {
          l.at = now - keepMs + 3000;
          /* too many offers at once: try again in three seconds */
          break;
        }
      }
    }
  }
}
