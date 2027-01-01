// Live sources around an oracle round: (1) Reflector's published prices, read from its contract on Stellar; (2) the finished minutes of its ten exchanges, collected with Reflector's own code. (2) is only for the running estimate.
import { Worker } from 'node:worker_threads';
import {
  Account,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { FEEDS, ONE_USD, type Coin, type Feed, type Pair } from './coins.js';
import { WINDOW_S, type Minute, type Part } from './window.js';
/** Reads one price of exactly this mark; null = not published (or no longer kept, after a day). */
export async function readMark(server: rpc.Server, contract: string, coin: Feed, atS: number): Promise<string | null> {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      new Contract(contract).call(
        'price',
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(coin)]),
        nativeToScVal(BigInt(atS), { type: 'u64' }),
      ),
    )
    .setTimeout(60)
    .build();
  const r = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(r)) throw new Error(`oracle: ${r.error.slice(0, 100)}`);
  const p = scValToNative((r as rpc.Api.SimulateTransactionSuccessResponse).result!.retval) as
    { price: bigint; timestamp: bigint } | null | undefined;
  return p && Number(p.timestamp) === atS && p.price > 0n ? p.price.toString() : null;
}
/** Published prices, each read from the chain once. */
export class Marks {
  private known = new Map<string, string>();
  private asking = new Map<string, Promise<string | null>>();
  constructor(private readonly read: (c: Feed, atS: number) => Promise<string | null>) {}
  private one(c: Coin, atS: number): Promise<string | null> {
    if (c === 'USD') return Promise.resolve(ONE_USD);
    const id = `${c}${atS}`,
      k = this.known.get(id);
    if (k) return Promise.resolve(k);
    let p = this.asking.get(id);
    if (!p) {
      p = this.read(c, atS)
        .then((v) => {
          if (v) {
            this.known.set(id, v);
            if (this.known.size > 1200) this.known.delete(this.known.keys().next().value!);
          }
          return v;
        })
        .finally(() => this.asking.delete(id));
      this.asking.set(id, p);
    }
    return p;
  }
  /** both prices of a mark, already read; null = at least one is missing */
  peek(pair: Pair, atS: number): [string, string] | null {
    const f = (c: Coin) => (c === 'USD' ? ONE_USD : this.known.get(`${c}${atS}`));
    const y = f(pair[0]),
      n = f(pair[1]);
    return y && n ? [y, n] : null;
  }
  /** as numbers, for display */
  value(pair: Pair, atS: number): [number, number] | null {
    const m = this.peek(pair, atS);
    return m ? [Number(m[0]) / 1e14, Number(m[1]) / 1e14] : null;
  }
  async get(pair: Pair, atS: number): Promise<[string, string] | null> {
    const [y, n] = await Promise.all([this.one(pair[0], atS), this.one(pair[1], atS)]);
    return y && n ? [y, n] : null;
  }
}
export interface MinuteSource {
  readonly minutes: ReadonlyMap<number, Minute>;
  /** the running minute, a few seconds old */
  readonly part?: Part | null;
  fetch(from: number, count: number): Promise<Minute[]>;
}
export class MinuteFeed implements MinuteSource {
  readonly minutes = new Map<number, Minute>();
  part: Part | null = null;
  readonly stats = {
    calls: 0,
    errors: 0,
    restarts: 0,
    /** exchanges that answered for the newest minute */
    exchanges: 0,
  };
  private w: Worker | null = null;
  private n = 0;
  private wait = new Map<number, { ok: (m: Minute[]) => void; no: (e: Error) => void }>();
  private timer: NodeJS.Timeout | null = null;
  private done = new Set<string>();
  constructor(private readonly log: (s: string) => void = () => undefined) {}
  private worker(): Worker {
    if (this.w) return this.w;
    const w = new Worker(new URL('./collector.worker.cjs', import.meta.url), {
      stdout: true,
      stderr: true,
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 160 },
    });
    w.stdout.resume();
    w.stderr.resume();
    w.unref();
    w.on('message', (m: { id: number; minutes?: Minute[]; error?: string }) => {
      const p = this.wait.get(m.id);
      this.wait.delete(m.id);
      if (m.minutes) p?.ok(m.minutes);
      else p?.no(new Error(m.error));
    });
    const gone = (e: unknown) => {
      if (this.w !== w) return;
      this.w = null;
      this.stats.restarts++;
      this.log(`price collector stopped: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      for (const p of this.wait.values()) p.no(new Error('collector stopped'));
      this.wait.clear();
    };
    w.on('error', gone);
    w.on('exit', gone);
    return (this.w = w);
  }
  /** any finished minutes, also old ones (about 12 hours back) */
  fetch(from: number, count: number): Promise<Minute[]> {
    this.stats.calls++;
    const id = ++this.n;
    return new Promise<Minute[]>((ok, no) => {
      const t = setTimeout(() => {
        if (this.wait.delete(id)) no(new Error('collector did not answer'));
      }, 30_000);
      t.unref();
      this.wait.set(id, {
        ok: (m) => {
          clearTimeout(t);
          ok(m);
        },
        no: (e) => {
          clearTimeout(t);
          no(e);
        },
      });
      this.worker().postMessage({ id, from, count });
    }).catch((e) => {
      this.stats.errors++;
      throw e;
    });
  }
  private async load(from: number, count: number): Promise<void> {
    for (const m of await this.fetch(from, count)) {
      /* per coin the answer with more exchanges is kept, so trouble with one coin never touches the others */
      const size = (x: Minute | undefined, c: Feed) => Object.keys(x?.ex[c] ?? {}).length,
        old = this.minutes.get(m.t);
      const ex: Minute['ex'] = {};
      for (const c of FEEDS) {
        const best = size(old, c) > size(m, c) ? old : m;
        if (size(best, c)) ex[c] = best!.ex[c]!;
      }
      if (!Object.keys(ex).length) continue;
      this.minutes.set(m.t, { t: m.t, ex });
      this.stats.exchanges = Math.min(...FEEDS.map((c) => size(m, c)));
    }
    for (const t of this.minutes.keys()) if (t < from + count * 60 - 1800) this.minutes.delete(t);
  }
  /** Each minute is read twice: shortly after it ends (for the page) and at 15 seconds, when Reflector's own nodes read it (exact). */
  start(): void {
    const run = (k: string, from: number, count: number) => {
      if (this.done.has(k)) return;
      this.done.add(k);
      if (this.done.size > 200) this.done.delete(this.done.values().next().value!);
      void this.load(from, count).catch((e) =>
        this.log(`price collector: ${String((e as Error).message).slice(0, 120)}`),
      );
    };
    const step = () => {
      const s = Date.now() / 1000,
        m = Math.floor(s / 60) * 60;
      run(`first`, m - 15 * 60, 15);
      if (s - m >= 2.5) run(`a${m}`, m - 60, 1);
      if (s - m >= 16) run(`b${m}`, m - WINDOW_S, 5);
      const k = Math.floor((s - m) / 6) * 6;
      if (k >= 6 && !this.done.has(`c${m + k}`)) {
        this.done.add(`c${m + k}`);
        const atS = Date.now() / 1000;
        void this.fetch(m, 1)
          .then(([x]) => {
            if (x && FEEDS.every((c) => Object.keys(x.ex[c] ?? {}).length >= 4) && (!this.part || atS > this.part.atS))
              this.part = { atS, minute: x };
          })
          .catch(() => undefined); /* only a refinement: without it Binance's seconds are used */
      }
    };
    step();
    this.timer = setInterval(step, 250);
  }
  /** seconds since the end of the newest known minute */
  ageS(nowS: number): number {
    let x = 0;
    for (const t of this.minutes.keys()) if (t > x) x = t;
    return x ? nowS - x - 60 : Infinity;
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    const w = this.w;
    this.w = null;
    void w?.terminate();
  }
}
