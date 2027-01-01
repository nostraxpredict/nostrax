// Two network connections behind one: the main one (public) and a backup (provider with a key). Sits under the Stellar library, where every request passes, so trades, results, payouts and sign-ups all use it.
//  * reads: a failed or refused request is asked again at the other connection at once; after several failures in a row the main one is left alone for a while, then tried again
//  * sending: only the SAME signed transaction is handed to the other connection (the network executes it at most once). Anything unclear is reported as an error, so the caller treats the outcome as unknown, as with one connection
//  * old answers: connections are not equally up to date. An answer from before a ledger we have already seen is not used
import { rpc } from '@stellar/stellar-sdk';
type Body = { method: string; [k: string]: unknown };
type Answer = { data: any };
export type Post = (body: Body) => Promise<Answer>;
export interface FailoverOpts {
  /** failures in a row before the main connection is left alone */
  maxFails?: number;
  /** first pause (ms), doubled up to maxPauseMs */
  pauseMs?: number;
  maxPauseMs?: number;
  /** wait between two tries for a newer answer */
  staleWaitMs?: number;
  staleTries?: number;
  /** a "newest ledger" nobody confirms for this long is given up (a node with a wrong number must not block everything) */
  forgetMs?: number;
  now?: () => number;
  onSwitch?: (to: 'main' | 'backup', why: string) => void;
}
const FRESH = new Set(['getLedgerEntries', 'simulateTransaction']);
const BUSY = new Set([-32004, 429, -32005]);
const why = (e: unknown): string => {
  const x = e as { response?: { status?: number }; code?: string; message?: string };
  return x.response?.status ? `HTTP ${x.response.status}` : (x.code ?? 'no answer');
};
export class FailoverClient {
  readonly stats = { main: 0, backup: 0, mainFailed: 0, backupFailed: 0, old: 0, switches: 0 };
  private fails = 0;
  private until = 0;
  private pause = 0;
  private newest = 0;
  private newestAt = 0;
  private readonly o: Required<Omit<FailoverOpts, 'onSwitch'>> & Pick<FailoverOpts, 'onSwitch'>;
  constructor(
    private readonly main: Post,
    private readonly backup: Post,
    o: FailoverOpts = {},
  ) {
    this.o = {
      maxFails: 3,
      pauseMs: 30_000,
      maxPauseMs: 300_000,
      staleWaitMs: 500,
      staleTries: 4,
      forgetMs: 60_000,
      now: Date.now,
      ...o,
    };
  }
  get using(): 'main' | 'backup' {
    return this.o.now() < this.until ? 'backup' : 'main';
  }
  private async ask(w: 'main' | 'backup', b: Body): Promise<Answer> {
    this.stats[w]++;
    try {
      const a = await (w === 'main' ? this.main : this.backup)(b);
      const c = a.data?.error?.code;
      if (c !== undefined && BUSY.has(Number(c)))
        throw Object.assign(new Error(`busy (${c})`), { code: `busy ${c}`, answer: a });
      if (a.data === null || typeof a.data !== 'object') throw new Error('not a valid answer');
      if (w === 'main') {
        this.fails = 0;
        if (this.pause && this.o.now() >= this.until) {
          this.pause = 0;
          this.o.onSwitch?.('main', 'answers again');
        }
      }
      return a;
    } catch (e) {
      this.stats[w === 'main' ? 'mainFailed' : 'backupFailed']++;
      if (w === 'main' && this.o.now() >= this.until && (++this.fails >= this.o.maxFails || this.pause)) {
        const first = !this.pause;
        this.pause = Math.min(this.pause ? this.pause * 2 : this.o.pauseMs, this.o.maxPauseMs);
        this.until = this.o.now() + this.pause;
        this.fails = 0;
        if (first) {
          this.stats.switches++;
          this.o.onSwitch?.('backup', why(e));
        }
      }
      throw e;
    }
  }
  private saw(a: Answer): number | null {
    const l = Number(a.data?.result?.latestLedger);
    if (!Number.isFinite(l) || l <= 0) return null;
    if (l >= this.newest) {
      this.newest = l;
      this.newestAt = this.o.now();
    }
    return l;
  }
  private async read(b: Body): Promise<Answer> {
    const first = this.using;
    try {
      return await this.ask(first, b);
    } catch (e) {
      try {
        return await this.ask(first === 'main' ? 'backup' : 'main', b);
      } catch {
        throw e;
      }
    }
  }
  private async send(b: Body): Promise<Answer> {
    const first = this.using;
    try {
      return await this.ask(first, b);
    } catch (e) {
      let a: Answer;
      try {
        a = await this.ask(first === 'main' ? 'backup' : 'main', b);
      } catch {
        throw e;
      }
      const s = a.data?.result?.status;
      if (s === 'PENDING' || s === 'DUPLICATE') return a;
      throw e;
    } // the first connection may have passed it on before it failed: a refusal by the second one proves nothing
  }
  async post(b: Body): Promise<Answer> {
    if (b.method === 'sendTransaction') {
      const a = await this.send(b);
      this.saw(a);
      return a;
    }
    let a = await this.read(b),
      l = this.saw(a);
    if (!FRESH.has(b.method)) return a;
    for (let i = 0; l !== null && l < this.newest; i++) {
      if (this.o.now() - this.newestAt > this.o.forgetMs) {
        this.newest = l;
        this.newestAt = this.o.now();
        break;
      }
      this.stats.old++;
      if (i >= this.o.staleTries)
        throw new Error(`the network connection is behind (ledger ${l}, already seen ${this.newest})`);
      await new Promise((r) => setTimeout(r, this.o.staleWaitMs));
      const other = this.using === 'main' ? 'backup' : 'main';
      a = i >= 1 ? await this.ask(other, b).catch(() => this.read(b)) : await this.read(b);
      l = this.saw(a);
    }
    return a;
  }
}
/** A normal Stellar RPC server object that uses both connections. The addresses never appear in messages. */
export function failoverServer(
  mainUrl: string,
  backupUrl: string,
  o: FailoverOpts & { mainTimeoutMs?: number; backupTimeoutMs?: number; /** tests only */ allowHttp?: boolean } = {},
): { server: rpc.Server; client: FailoverClient } {
  const via = (url: string, timeout: number): Post => {
    const s = new rpc.Server(url, { timeout, allowHttp: o.allowHttp ?? false }),
      h = s.httpClient;
    return (b) => h.post(url, b) as unknown as Promise<Answer>;
  };
  const client = new FailoverClient(
    via(mainUrl, o.mainTimeoutMs ?? 6000),
    via(backupUrl, o.backupTimeoutMs ?? 15_000),
    o,
  );
  const server = new rpc.Server(mainUrl, { allowHttp: o.allowHttp ?? false });
  (server as unknown as { httpClient: unknown }).httpClient = { post: (_url: string, b: Body) => client.post(b) };
  return { server, client };
}
