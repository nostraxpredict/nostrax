// Results and payouts of listed markets (sports): watches the provider, decides with the fail-closed resolver (src/resolver/evaluate.ts), records the result, pays every holder, closes the book when a game starts early, and raises the alarm.
// The result follows the market's OWN rules as resolved by the provider (e.g. an NBA game that is cancelled pays 50-50); anything contradictory is never paid automatically. State is rebuilt from the chain, every step may be repeated.
import { evaluateMarket, twinOf, type Decision, type Evidence } from '../resolver/evaluate.js';
import type { MarketSpec } from '../market/model.js';
import type { ProviderCategory } from '../provider/schemas.js';
import type { RoundView } from './runner.js';
import { DUST, PAY_BATCH, READ_BATCH, RESOLVE_BATCH } from './runner.js';
export interface ListedMarket {
  id: string;
  spec: MarketSpec;
  metadataHash: string;
  cutoffS: number;
  resolveNotBeforeS: number;
  voidAfterS: number;
  /** sports with trading during the game: when it starts. Trading then ends with the game, not with its start */
  inGameFromS?: number;
}
export interface StoredDecision {
  payoutYes: number;
  evidence: Evidence;
}
export type ListedAlarm = 'UNPAID' | 'QUARANTINE' | 'NO_RESULT' | 'STEP_FAILED';
export interface ListedDeps {
  now(): number;
  /** through the shared RequestScheduler only */
  category(slug: string): Promise<ProviderCategory>;
  readMarkets(ids: string[]): Promise<Map<string, RoundView>>;
  resolve(v: { id: string; payoutYes: number }[]): Promise<void>;
  payOut(id: string, users: string[]): Promise<void>;
  holders(id: string): Promise<string[]>;
  loadDecision(id: string): Promise<StoredDecision | null>;
  /** must be durable before it returns */
  saveDecision(id: string, d: StoredDecision): Promise<void>;
  closeEarly(id: string): void;
  /** true when no matched trade of this market still waits for settlement; a result recorded before that would void those trades */
  drained(id: string): Promise<boolean>;
  alarm(kind: ListedAlarm, m: ListedMarket, detail: string): void;
  /** ask the owner about a result the checks refuse, and read the answer (payout of side one in millionths). Used ONLY while there is no automatic result. */
  askOwner?(m: ListedMarket, reason: string, providerYes: number | null, waiting: bigint): Promise<void>;
  ownerDecision?(id: string): Promise<number | null>;
  event?(kind: 'RESOLVED' | 'PAID', m: ListedMarket): void;
}
export interface ListedCfg {
  alarmAfterS?: number;
  alarmRepeatS?: number;
  /** alarm when there is no result this long after the nominal end (default 6 h) */
  noResultAfterS?: number;
  /** seconds between provider reads per game: before the start / after it */
  pollBeforeS?: number;
  pollAfterS?: number;
  /** provider reads per tick (default 5) */
  readsPerTick?: number;
  /** politics: alarm when there is no result this long after the end of trading (default 7 days) */
  politicsNoResultAfterS?: number;
}
/** the records a market is decided from */
export const slugsOf = (s: MarketSpec): string[] => {
  const t = twinOf(s);
  return t ? [s.providerCategorySlug, t.spec.providerCategorySlug] : [s.providerCategorySlug];
};
interface W {
  m: ListedMarket;
  decidedAtS: number | null;
  closed: boolean;
  lastAlarm: Map<ListedAlarm, number>;
  gone: number;
}
export class ListedRunner {
  private readonly w = new Map<string, W>();
  private readonly cats = new Map<string, { at: number; c: ProviderCategory | null }>();
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { resolved: 0, paid: 0, untraded: 0, alarms: 0, earlyClosed: 0 };
  constructor(
    private readonly d: ListedDeps,
    private readonly c: ListedCfg = {},
  ) {}
  add(m: ListedMarket): void {
    if (!this.w.has(m.id)) this.w.set(m.id, { m, decidedAtS: null, closed: false, lastAlarm: new Map(), gone: 0 });
  }
  /** an untraded market was taken off the page */
  drop(id: string): void {
    this.w.delete(id);
  }
  get pending(): number {
    return this.w.size;
  }
  start(everyMs = 5000): void {
    this.timer ??= setInterval(() => void this.tick(), everyMs);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  private raise(x: W, k: ListedAlarm, detail: string): void {
    const now = this.d.now(),
      l = x.lastAlarm.get(k);
    if (l !== undefined && now - l < (this.c.alarmRepeatS ?? 600)) return;
    x.lastAlarm.set(k, now);
    this.stats.alarms++;
    this.d.alarm(k, x.m, detail);
  }
  /** Refreshes at most a few provider records per tick (games in play first), so that hundreds of quiet political markets can never delay a payout. */
  private async refresh(all: W[]): Promise<void> {
    const now = this.d.now(),
      due = new Map<string, number>();
    for (const { m } of all)
      for (const slug of slugsOf(m.spec)) {
        const h = this.cats.get(slug);
        const live = m.spec.category === 'SPORTS' && now >= (m.inGameFromS ?? m.cutoffS) - 900;
        const every = live ? (this.c.pollAfterS ?? 30) : (this.c.pollBeforeS ?? 600);
        if (!h || now - h.at >= every) due.set(slug, Math.min(due.get(slug) ?? 1e15, (live ? 0 : 1e12) + (h?.at ?? 0)));
      }
    await Promise.all(
      [...due]
        .sort((a, b) => a[1] - b[1])
        .slice(0, this.c.readsPerTick ?? 5)
        .map(async ([slug]) => {
          let c: ProviderCategory | null = null;
          try {
            c = await this.d.category(slug);
          } catch {
            c = null;
          }
          this.cats.set(slug, { at: now, c });
        }),
    );
  }
  /** A result ends a market at once on-chain, so every matched trade must be settled first. Trading is stopped before asking. */
  private async settled(x: W, now: number): Promise<boolean> {
    if (!x.closed && now < x.m.cutoffS) {
      x.closed = true;
      this.stats.earlyClosed++;
      this.d.closeEarly(x.m.id);
    }
    const ok = await this.d.drained(x.m.id).catch(() => false);
    if (!ok && now - (x.decidedAtS ?? now) >= 300)
      this.raise(x, 'STEP_FAILED', 'matched trades are still not settled 5 minutes after the decision');
    return ok;
  }
  /** Must trading stop, according to this record? A question that is answered or closed, a game that has started (with trading during the game: that is over). */
  private over(m: ListedMarket, spec: MarketSpec, c: ProviderCategory | null, now: number): boolean {
    if (!c) return false;
    const pm = c.markets.find((q) => String(q.id) === spec.providerMarketId);
    if (m.spec.category !== 'SPORTS') return !!pm && (pm.status === 'RESOLVED' || pm.tradingStatus === 'CLOSED');
    const live = (
      c.variantDetails as { sports?: { scoreboard?: { isLive?: boolean; finished?: boolean } } } | null | undefined
    )?.sports?.scoreboard;
    if (m.inGameFromS !== undefined)
      return (
        live?.finished === true ||
        c.status === 'RESOLVED' ||
        pm?.status === 'RESOLVED' ||
        pm?.tradingStatus === 'CLOSED'
      );
    const st = Math.floor(Date.parse(c.startsAt) / 1000);
    return (
      (Number.isFinite(st) && st < m.cutoffS && now >= st) ||
      live?.isLive === true ||
      live?.finished === true ||
      c.status === 'RESOLVED' ||
      (spec.provider === 'polymarket' && pm?.tradingStatus === 'CLOSED')
    );
  }
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.d.now(),
        all = [...this.w.values()];
      await this.refresh(all);
      const catOf = (x: W): ProviderCategory | null => this.cats.get(x.m.spec.providerCategorySlug)?.c ?? null;
      const twinCat = (x: W): ProviderCategory | null => {
        const t = twinOf(x.m.spec);
        return t ? (this.cats.get(t.spec.providerCategorySlug)?.c ?? null) : null;
      };
      const provider = (x: W) => catOf(x)?.markets.find((q) => String(q.id) === x.m.spec.providerMarketId);
      const early = (x: W) => x.m.resolveNotBeforeS < x.m.cutoffS;
      const lateAt = (x: W) =>
        x.m.inGameFromS !== undefined
          ? x.m.cutoffS + (this.c.noResultAfterS ?? 21_600)
          : early(x)
            ? x.m.cutoffS + (this.c.politicsNoResultAfterS ?? 7 * 86_400)
            : x.m.resolveNotBeforeS + (this.c.noResultAfterS ?? 21_600);
      // 1. a game that starts earlier than its cutoff: stop trading now. (A later start changes nothing: the on-chain cutoff is part of the market's rules.)
      for (const x of all) {
        if (x.closed || now >= x.m.cutoffS) continue;
        const t = twinOf(x.m.spec);
        if (this.over(x.m, x.m.spec, catOf(x), now) || (t && this.over(x.m, t.spec, twinCat(x), now))) {
          x.closed = true;
          this.stats.earlyClosed++;
          this.d.closeEarly(x.m.id);
        }
      }
      // 2. what does the chain say?
      const due = all.filter(
        (x) =>
          now >= x.m.resolveNotBeforeS &&
          (!early(x) ||
            now >= x.m.cutoffS ||
            x.decidedAtS !== null ||
            provider(x)?.status === 'RESOLVED' ||
            twinCat(x)?.status === 'RESOLVED'),
      );
      /* open political markets need no chain read */
      const view = new Map<string, RoundView>();
      let readOk = true;
      for (let i = 0; i < due.length; i += READ_BATCH)
        try {
          for (const [k, v] of await this.d.readMarkets(due.slice(i, i + READ_BATCH).map((x) => x.m.id)))
            view.set(k, v);
        } catch (e) {
          readOk = false;
          this.raise(due[i]!, 'STEP_FAILED', `chain cannot be read: ${String((e as Error).message).slice(0, 120)}`);
        }
      const ready: { x: W; payoutYes: number }[] = [],
        pay: W[] = [];
      for (const x of due) {
        const v = view.get(x.m.id);
        if (!v) {
          if (
            readOk &&
            ++x.gone >= 3 &&
            (now > x.m.cutoffS + 300 || (x.closed && early(x) && (await this.d.drained(x.m.id).catch(() => false))))
          ) {
            this.w.delete(x.m.id);
            this.stats.untraded++;
          }
          continue;
        }
        x.gone = 0; // never traded: it cost nothing and needs nothing
        if (v.status !== 'ACTIVE') {
          x.decidedAtS ??= now;
          if (v.locked - v.paid <= DUST) {
            this.w.delete(x.m.id);
            this.stats.paid++;
            this.d.event?.('PAID', x.m);
          } else pay.push(x);
          continue;
        }
        const saved = await this.d.loadDecision(x.m.id).catch(() => undefined);
        if (saved === undefined) continue;
        if (saved) {
          x.decidedAtS ??= now;
          if (await this.settled(x, now)) ready.push({ x, payoutYes: saved.payoutYes });
          continue;
        } // the first decision is final
        const c = catOf(x);
        if (!c) {
          if (now >= lateAt(x)) this.raise(x, 'NO_RESULT', 'the provider cannot be reached');
          continue;
        }
        const r: Decision = evaluateMarket(
          { id: x.m.id, spec: x.m.spec, metadata_hash: x.m.metadataHash },
          c,
          twinCat(x),
          now * 1000,
        );
        const held =
          r.kind === 'QUARANTINE'
            ? `${r.code}: ${r.reason}`.slice(0, 220)
            : r.kind === 'WAIT' && now >= lateAt(x)
              ? r.reason
              : null;
        if (r.kind === 'WAIT' && !held) continue;
        let dec: StoredDecision;
        if (r.kind === 'RESOLVE') dec = { payoutYes: r.payout[0]!, evidence: r.evidence };
        else {
          const y = held ? await this.d.ownerDecision?.(x.m.id).catch(() => null) : null;
          if (y == null) {
            this.raise(x, r.kind === 'QUARANTINE' ? 'QUARANTINE' : 'NO_RESULT', held!);
            const p1 = provider(x)?.outcomes.find((q) => q.indexSet === 1)?.payoutPerShare;
            await this.d
              .askOwner?.(
                x.m,
                held!,
                typeof p1 === 'number' && p1 >= 0 && p1 <= 1 ? Math.round(p1 * 1e6) : null,
                v.locked - v.paid,
              )
              .catch(() => undefined);
            continue;
          }
          dec = {
            payoutYes: y,
            evidence: {
              evidenceHash: '',
              providerResolvedAt: provider(x)?.resolvedAt ?? '',
              providerPayout: [],
              independent: { type: 'OWNER_DECISION', why: held! },
            },
          };
        }
        try {
          await this.d.saveDecision(x.m.id, dec);
        } catch (e) {
          this.raise(x, 'STEP_FAILED', `decision not saved: ${String((e as Error).message).slice(0, 120)}`);
          continue;
        }
        x.decidedAtS = now;
        if (await this.settled(x, now)) ready.push({ x, payoutYes: dec.payoutYes });
      }
      for (let i = 0; i < ready.length; i += RESOLVE_BATCH) {
        const p = ready.slice(i, i + RESOLVE_BATCH);
        try {
          await this.d.resolve(p.map((y) => ({ id: y.x.m.id, payoutYes: y.payoutYes })));
          for (const { x } of p) {
            this.stats.resolved++;
            this.d.event?.('RESOLVED', x.m);
            pay.push(x);
          }
        } catch (e) {
          for (const { x } of p)
            if (now - (x.decidedAtS ?? now) >= 60)
              this.raise(x, 'STEP_FAILED', `result: ${String((e as Error).message).slice(0, 160)}`);
        }
      }
      for (const x of pay)
        try {
          const u = [...new Set(await this.d.holders(x.m.id))];
          for (let i = 0; i < u.length; i += PAY_BATCH) await this.d.payOut(x.m.id, u.slice(i, i + PAY_BATCH));
        } catch (e) {
          if (now - (x.decidedAtS ?? now) >= 60)
            this.raise(x, 'STEP_FAILED', `payout: ${String((e as Error).message).slice(0, 160)}`);
        }
      // 3. the owner's alarm: money still inside 10 minutes after the result was known
      for (const x of this.w.values()) {
        const v = view.get(x.m.id);
        if (v && x.decidedAtS !== null && now - x.decidedAtS >= (this.c.alarmAfterS ?? 600))
          this.raise(
            x,
            'UNPAID',
            `${v.status}, ${(v.locked - v.paid).toString()} base units not paid out ${now - x.decidedAtS} s after the result`,
          );
      }
    } finally {
      this.busy = false;
    }
  }
}
