// Settlement transport that runs SdkTransport in a worker thread. Building, signing and encoding Stellar transactions is the largest CPU cost of the service (Phase 4.4.1 profile); on the main thread it delays order intake.
// Safety rule: if the worker dies while a call is open, nobody knows whether its transaction was sent, so every open settlement is reported as an UNKNOWN outcome. The dispatcher then asks the chain and never resubmits blindly.
// Same contract as SdkTransport: one in-flight transaction per submitter (enforced inside the worker), same error types, same stage timings.
import { Worker } from 'node:worker_threads';
import type { SdkCfg, StageTiming } from './sdkTransport.js';
import type { InvokeResult } from './stellarCli.js';
import { ContractError } from './stellarCli.js';
import { SubmissionError, type SettlementTransport } from '../clob/transport.js';
import type { Fill } from '../clob/engine.js';
import { log } from '../redact.js';
import { listedId, type ListedRules } from '../market/listed.js';

export type WorkerCfg = Omit<SdkCfg, 'keySource'> & {
  /** key name -> secret; stays in memory, passed once to the worker */
  keys?: Record<string, string>;
};
export type WireError =
  | { t: 'submission'; code: string; msg: string; outcome: 'not-submitted' | 'unknown'; sentAtMs?: number }
  | { t: 'contract'; code: number | null; name2: string; msg: string }
  | { t: 'other'; msg: string };
export type WorkerReq =
  | { id: 0; op: 'registerListed'; market: string; rules: ListedRules }
  | { id: number; op: 'settleBatch'; slot: string; fills: Fill[] }
  | { id: number; op: 'fillUsed'; fillId: string };
export type WorkerRes =
  | { id: number; ok: true; value: unknown; timing?: StageTiming; stats: Record<string, number> }
  | { id: number; ok: false; err: WireError; timing?: StageTiming; stats: Record<string, number> };
/** Rebuilds the typed error the dispatcher decides on. An error of unknown shape during a settlement is treated as an unknown outcome (fail safe), never as "not sent". */
export function fromWire(e: WireError, settling: boolean): Error {
  if (e.t === 'submission') return new SubmissionError(e.code, e.msg, e.outcome, e.sentAtMs);
  if (e.t === 'contract') return new ContractError(e.code, e.name2, e.msg);
  return settling ? new SubmissionError('Worker:Error', e.msg, 'unknown') : new Error(e.msg); // sentAt = now: the longest possible safety window
}
interface Open {
  ok: (v: never) => void;
  bad: (e: Error) => void;
  settling: boolean;
}
export class WorkerTransport implements SettlementTransport {
  readonly name = 'direct-sdk-worker';
  readonly timings: StageTiming[] = [];
  stats: Record<string, number> = {};
  restarts = 0;
  private readonly listed = new Map<string, ListedRules>();
  private w!: Worker;
  private seq = 0;
  private readonly open = new Map<number, Open>();
  private closed = false;
  constructor(
    private readonly cfg: WorkerCfg,
    private readonly entry: URL = new URL(
      import.meta.url.endsWith('.ts') ? './sdkWorker.ts' : './sdkWorker.js',
      import.meta.url,
    ),
    private readonly restartWaitMs = 12_000,
  ) {
    this.start();
  }
  private start() {
    const w = (this.w = new Worker(this.entry, {
      workerData: this.cfg,
      ...(this.entry.pathname.endsWith('.ts') ? { execArgv: ['--import', 'tsx'] } : {}),
    }));
    let gone = false;
    const died = (why: string) => {
      if (gone) return;
      gone = true;
      const lost = [...this.open.values()];
      this.open.clear();
      if (this.closed) {
        for (const o of lost) o.bad(new SubmissionError('Worker:Closed', 'transport closed', 'unknown'));
        return;
      }
      this.restarts++;
      log(
        'error',
        `settlement worker stopped (${why}); ${lost.length} open call(s) become unknown outcomes, restarting`,
      );
      setTimeout(
        () => {
          if (!this.closed) this.start();
        },
        Math.min(1000 * this.restarts, 10_000),
      );
      this.down = true;
      for (const o of lost)
        o.bad(
          o.settling
            ? new SubmissionError('Worker:Died', `settlement worker stopped: ${why}`, 'unknown')
            : new Error('settlement worker stopped'),
        );
    };
    this.down = false;
    for (const [market, rules] of this.listed)
      w.postMessage({ id: 0, op: 'registerListed', market, rules } satisfies WorkerReq); // a new worker knows nothing
    w.on('message', (m: WorkerRes) => {
      const o = this.open.get(m.id);
      this.stats = m.stats;
      if (m.timing) this.timings.push(m.timing);
      if (!o) return;
      this.open.delete(m.id);
      if (m.ok) o.ok(m.value as never);
      else o.bad(fromWire(m.err, o.settling));
    });
    w.on('error', (e) => died(String((e as Error).message ?? e).slice(0, 160)));
    w.on('exit', (c) => died(`exit ${c}`));
  }
  private down = false;
  private async call<T>(
    req: { op: 'settleBatch'; slot: string; fills: Fill[] } | { op: 'fillUsed'; fillId: string },
  ): Promise<T> {
    const settling = req.op === 'settleBatch';
    // a short restart must not burn settlement attempts (attempts are limited and an exhausted fill is voided): wait for the new worker first
    for (const until = Date.now() + this.restartWaitMs; this.down && !this.closed && Date.now() < until;)
      await new Promise((z) => setTimeout(z, 50));
    if (this.down || this.closed)
      throw settling
        ? new SubmissionError('Worker:Down', 'settlement worker is restarting', 'not-submitted')
        : new Error('settlement worker is restarting'); // never handed to a worker: provably not sent
    return new Promise<T>((ok, bad) => {
      const id = ++this.seq;
      this.open.set(id, { ok: ok as never, bad, settling });
      this.w.postMessage({ id, ...req } satisfies WorkerReq);
    });
  }
  registerListed(id: string, rules: ListedRules): void {
    if (listedId(rules) !== id) throw new Error(`rules do not belong to market ${id}`);
    this.listed.set(id, rules);
    if (!this.down) this.w.postMessage({ id: 0, op: 'registerListed', market: id, rules } satisfies WorkerReq);
  }
  /** the market is finished: a restarted worker need not learn it again */
  forgetListed(id: string): void {
    this.listed.delete(id);
  }
  settleBatch(slot: string, fills: Fill[]): Promise<InvokeResult> {
    return this.call<InvokeResult>({ op: 'settleBatch', slot, fills });
  }
  fillUsed(fillId: string): Promise<boolean> {
    return this.call<boolean>({ op: 'fillUsed', fillId });
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.w.terminate();
  }
}
