// Automatic up/down rounds (contract v6.7): when a round ends, prove the result, record it on-chain and pay every winner; raise an alarm when that does not happen. No price or outcome is ever decided here: the
// result comes only from a stored, re-checked proof (src/oracle/proof.ts). All state is rebuilt from the chain at start, so a restart cannot forget a round. Every step is safe to repeat: the contract
// refuses a second result and never pays twice.
import { checkProof, type Asset, type Proof } from '../oracle/proof.js';
import { roundId } from '../oracle/series.js';
/** What a round is about: one coin (up/down) or a battle of two. */
export type Subject = Asset | (string & {});
/** The part of a proof the runner needs. */
export interface ProofLike {
  verdict: { status: 'CONFIRMED' | 'CLOSE' | 'TIE' | 'HOLD'; outcome: string | null; reasons: string[] };
}
export interface RunnerSeries {
  series: number;
  asset: Subject;
  lengthS: number;
  keepDays: number;
  firstStartS: number;
  /** v6.8: reused storage slots (0 or absent = none) */
  slots?: number;
}
/** On-chain state of a traded round; null = never traded (nothing stored). */
export interface RoundView {
  status: 'ACTIVE' | 'RESOLVED' | 'VOID';
  locked: bigint;
  paid: bigint;
  /** result on the chain, once there is one */
  payoutYes?: number;
}
export interface RunnerDeps<P extends ProofLike = Proof> {
  now(): number;
  readRounds(ids: string[]): Promise<Map<string, RoundView>>;
  resolve(results: { id: string; payoutYes: number }[]): Promise<void>;
  payOut(id: string, users: string[]): Promise<void>;
  holders(id: string): Promise<string[]>;
  prove(asset: Asset, startS: number, endS: number): Promise<P>;
  loadProof(id: string): Promise<P | null>;
  /** must be durable before it returns */
  saveProof(id: string, p: P): Promise<void>;
  /** how to check a proof against its round and read the result from it; absent = up/down rounds (src/oracle/proof.ts) */
  judge?: {
    problems(p: P, r: { id: string; startS: number; endS: number }): string[];
    payoutYes(p: P): number;
  };
  /** up/down round on HOLD: ask the owner and read the answer; never used when the proof gives a result */
  askOwner?(
    r: { id: string; asset: Asset; startS: number; endS: number },
    reason: string,
    waiting: bigint,
  ): Promise<void>;
  ownerDecision?(id: string): Promise<number | null>;
  alarm(kind: AlarmKind, r: { id: string; asset: Asset; startS: number; endS: number }, detail: string): void;
  event?(
    kind: 'RESOLVED' | 'PAID',
    r: { id: string; asset: Asset; startS: number; endS: number },
    secondsAfterEnd: number,
  ): void;
}
export type AlarmKind = 'UNPAID' | 'HOLD' | 'BAD_PROOF' | 'STEP_FAILED';
export interface RunnerCfg {
  series: RunnerSeries[];
  /** seconds after the end before an unfinished round raises the alarm (owner: 10 minutes) */
  alarmAfterS?: number;
  alarmRepeatS?: number;
  /** how far back a restart searches; must cover the storage lifetime */
  lookbackS?: number;
}
interface W {
  id: string;
  s: RunnerSeries;
  startS: number;
  endS: number;
  lastAlarm: Map<AlarmKind, number>;
  resolvedSeen: boolean;
}
export const RESOLVE_BATCH = 20,
  PAY_BATCH = 40,
  READ_BATCH = 200;
/** Rounding on a 50/50 result can leave a few base units (1e-7 USDC) that belong to nobody. Anything above this is somebody's money. */
export const DUST = 1_000n;
/** An untraded round is forgotten only after the network's clock has certainly passed its end. */
const FORGET_AFTER_S = 120;

export class RoundRunner<P extends ProofLike = Proof> {
  private watch = new Map<string, W>();
  private scanned = new Map<number, number>();
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { resolved: 0, paidRounds: 0, alarms: 0, ticks: 0 };
  constructor(
    private d: RunnerDeps<P>,
    private c: RunnerCfg,
  ) {
    for (const s of c.series)
      if (s.lengthS % 300 !== 0 || s.firstStartS % 300 !== 0) throw new Error('rounds must lie on 5-minute marks');
  }
  get pending(): number {
    return this.watch.size;
  }
  start(everyMs = 2000): void {
    this.timer ??= setInterval(() => void this.tick(), everyMs);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private collectEnded(now: number): void {
    for (const s of this.c.series) {
      const lastEnd = s.firstStartS + Math.floor((now - s.firstStartS) / s.lengthS) * s.lengthS;
      const from =
        this.scanned.get(s.series) ??
        Math.max(s.firstStartS, lastEnd - Math.floor((this.c.lookbackS ?? 33 * 86_400) / s.lengthS) * s.lengthS);
      for (let st = from; st + s.lengthS <= now; st += s.lengthS) {
        const id = roundId(s.series, st, s.keepDays, { slots: s.slots ?? 0, lengthS: s.lengthS });
        this.watch.set(id, { id, s, startS: st, endS: st + s.lengthS, lastAlarm: new Map(), resolvedSeen: false });
      }
      if (lastEnd >= from) this.scanned.set(s.series, lastEnd);
    }
  }
  private info(w: W) {
    return { id: w.id, asset: w.s.asset as Asset, startS: w.startS, endS: w.endS };
  }
  private raise(w: W, kind: AlarmKind, detail: string): void {
    const now = this.d.now(),
      last = w.lastAlarm.get(kind);
    if (last !== undefined && now - last < (this.c.alarmRepeatS ?? 600)) return;
    w.lastAlarm.set(kind, now);
    this.stats.alarms++;
    this.d.alarm(kind, this.info(w), detail);
  }

  /** The proof that decides a round, or null while it cannot be decided yet. A saved proof is always reused, so one round can never get two different answers. */
  private async verdict(w: W): Promise<P | null> {
    const usable = (x: P) => {
      if (this.d.judge) return this.d.judge.problems(x, w);
      const p = x as unknown as Proof;
      const bad = checkProof(p);
      if (p.input.asset !== w.s.asset || p.input.startS !== w.startS || p.input.endS !== w.endS)
        bad.push('PROOF_OF_ANOTHER_ROUND');
      return bad;
    };
    const old = await this.d.loadProof(w.id);
    if (old) {
      const bad = usable(old);
      if (bad.length) {
        this.raise(w, 'BAD_PROOF', bad.join('+'));
        return null;
      }
      return old;
    }
    const p = await this.d.prove(w.s.asset as Asset, w.startS, w.endS);
    if (p.verdict.status === 'HOLD' && p.verdict.reasons.every((r) => r === 'REFLECTOR_MISSING')) return null; // Reflector publishes some time after the mark: ask again on the next tick, the 10-minute alarm covers an outage
    const bad = usable(p);
    if (bad.length) {
      this.raise(w, 'BAD_PROOF', bad.join('+'));
      return null;
    }
    await this.d.saveProof(w.id, p);
    return p;
  }
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.stats.ticks++;
    try {
      const now = this.d.now();
      this.collectEnded(now);
      const all = [...this.watch.values()];
      const view = new Map<string, RoundView>();
      let readOk = true;
      for (let i = 0; i < all.length; i += READ_BATCH)
        try {
          for (const [k, v] of await this.d.readRounds(all.slice(i, i + READ_BATCH).map((w) => w.id))) view.set(k, v);
        } catch (e) {
          readOk = false;
          for (const w of all.slice(i, i + READ_BATCH))
            if (now - w.endS >= (this.c.alarmAfterS ?? 600) && now - w.endS < 86_400) {
              this.raise(w, 'STEP_FAILED', `chain cannot be read: ${String((e as Error).message).slice(0, 120)}`);
              break;
            }
        }
      const ready: { w: W; payoutYes: number }[] = [];
      const pay: W[] = [];
      await Promise.all(
        all.map(async (w) => {
          const v = view.get(w.id);
          if (!v) {
            if (readOk && now - w.endS > FORGET_AFTER_S) this.watch.delete(w.id);
            return;
          } // nobody traded it
          if (v.status !== 'ACTIVE') {
            if (!w.resolvedSeen) {
              w.resolvedSeen = true;
            }
            if (v.locked - v.paid <= DUST) {
              this.watch.delete(w.id);
              this.stats.paidRounds++;
              this.d.event?.('PAID', this.info(w), this.d.now() - w.endS);
            } else pay.push(w);
            return;
          }
          try {
            const p = await this.verdict(w);
            if (!p) return;
            const o = p.verdict;
            if (o.status === 'HOLD') {
              const y = await this.d.ownerDecision?.(w.id).catch(() => null);
              if (y != null) {
                ready.push({ w, payoutYes: y });
                return;
              }
              this.raise(w, 'HOLD', o.reasons.join('+'));
              await this.d.askOwner?.(this.info(w), o.reasons.join('+'), v.locked - v.paid).catch(() => undefined);
              return;
            }
            ready.push({
              w,
              payoutYes: this.d.judge
                ? this.d.judge.payoutYes(p)
                : o.status === 'TIE'
                  ? 500_000
                  : o.outcome === 'UP'
                    ? 1_000_000
                    : 0,
            });
          } catch {
            /* source unreachable: retried on the next tick, covered by the 10-minute alarm */
          }
        }),
      );
      for (let i = 0; i < ready.length; i += RESOLVE_BATCH) {
        const part = ready.slice(i, i + RESOLVE_BATCH);
        try {
          await this.d.resolve(part.map((x) => ({ id: x.w.id, payoutYes: x.payoutYes })));
          for (const { w } of part) {
            w.resolvedSeen = true;
            this.stats.resolved++;
            this.d.event?.('RESOLVED', this.info(w), this.d.now() - w.endS);
            pay.push(w);
          }
        } catch (e) {
          for (const { w } of part)
            if (now - w.endS >= 60)
              this.raise(w, 'STEP_FAILED', `result: ${String((e as Error).message).slice(0, 160)}`);
        }
      }
      for (const w of pay)
        try {
          const users = [...new Set(await this.d.holders(w.id))];
          for (let i = 0; i < users.length; i += PAY_BATCH) await this.d.payOut(w.id, users.slice(i, i + PAY_BATCH));
        } catch (e) {
          if (now - w.endS >= 60) this.raise(w, 'STEP_FAILED', `payout: ${String((e as Error).message).slice(0, 160)}`);
        }
      for (const w of this.watch.values()) {
        const v = view.get(w.id);
        if (
          v &&
          this.d.now() - w.endS >= (this.c.alarmAfterS ?? 600) &&
          (v.status === 'ACTIVE' || v.locked - v.paid > DUST)
        )
          this.raise(
            w,
            'UNPAID',
            `${v.status}, ${(v.locked - v.paid).toString()} base units not paid out ${this.d.now() - w.endS} s after the end`,
          );
      }
    } finally {
      this.busy = false;
    }
  }
}
