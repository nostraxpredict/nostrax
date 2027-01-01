// Settlement admission control (Phase 3.2, F-21). Decides BEFORE the matching engine sees a new order whether the chain can still settle the resulting fills
// before the immutable on-chain cutoff. Pure and clock-injected: every decision is a function of measured latency, queue depth and time-to-cutoff.
// The on-chain cutoff is never moved; this only stops us from creating fills we cannot settle in time.
export type SoftCloseMode = 'fixed' | 'dynamic';
export interface AdmissionCfg {
  mode: SoftCloseMode;
  fixedLeadMs: number; // 'fixed': no new match this close to the cutoff (initial 30 s). Also the FLOOR is minLeadMs in 'dynamic'.
  minLeadMs: number; // 'dynamic': never closer than this to cutoff (covers ledger-clock skew + one confirmation)
  marginMs: number; // safety margin added to the ETA
  maxBatch: number; // fills per batch
  slots: number; // concurrent submitters/channels
  ledgerCapFps: number; // network-wide ceiling measured/derived (fills/s); never assume more
  maxQueueDelayMs: number; // congestion throttle: reject when this market's queue alone would take longer than this to drain
  /** Batches of ONE market that may be in flight at the same time (the dispatcher's marketConcurrency). Default 1. */
  marketParallel?: number;
  priorBatchMs: number; // latency assumed before enough samples exist
  window: number; // samples kept
}
export const DEFAULT_ADMISSION: AdmissionCfg = {
  mode: 'fixed',
  fixedLeadMs: 30_000,
  minLeadMs: 6_000,
  marginMs: 3_000,
  maxBatch: 40,
  slots: 8,
  ledgerCapFps: 15,
  maxQueueDelayMs: 25_000,
  priorBatchMs: 15_000,
  window: 64,
};

export class LatencyModel {
  private samples: number[] = [];
  constructor(
    private readonly window = 64,
    private readonly prior = 15_000,
  ) {}
  observe(ms: number) {
    this.samples.push(ms);
    if (this.samples.length > this.window) this.samples.shift();
  }
  get n() {
    return this.samples.length;
  }
  /** p95 of the recent confirmed-batch latencies (conservative on purpose); prior until 5 samples exist. */
  p95(): number {
    if (this.samples.length < 5) return Math.max(this.prior, ...this.samples);
    const s = [...this.samples].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!;
  }
  mean(): number {
    return this.samples.length ? this.samples.reduce((a, b) => a + b, 0) / this.samples.length : this.prior;
  }
}

export interface MarketLoad {
  backlog: number; /* queued + in-flight fills of this market */
}
export type Decision =
  | { ok: true; etaMs: number; leadMs: number }
  | { ok: false; reason: 'SOFT_CLOSE' | 'CONGESTED' | 'CUTOFF_UNREACHABLE'; etaMs: number; leadMs: number };

export class AdmissionController {
  readonly rejected: Record<string, number> = { SOFT_CLOSE: 0, CONGESTED: 0, CUTOFF_UNREACHABLE: 0 };
  admitted = 0;
  constructor(
    readonly cfg: AdmissionCfg,
    readonly model: LatencyModel,
    private readonly load: {
      market: (m: string) => MarketLoad;
      totalBacklog: () => number;
      activeMarkets: () => number;
    },
  ) {}

  /** Fills/s ONE market can settle: batches of one market are strictly sequential (per-market ordering), so it is B / L. */
  perMarketCapacityFps(): number {
    return (this.cfg.maxBatch * 1000 * (this.cfg.marketParallel ?? 1)) / this.model.p95();
  }
  /** Fills/s the whole system can settle: parallel only across markets, never beyond slots or the network ceiling. Estimate, validated against measurements in the evidence. */
  globalCapacityFps(): number {
    const par = Math.max(1, Math.min(this.cfg.slots, this.load.activeMarkets()));
    return Math.min(this.cfg.ledgerCapFps, par * this.perMarketCapacityFps());
  }

  /** Estimated time until a fill matched NOW in market `m` would be confirmed on-chain. */
  etaMs(m: string): number {
    const L = this.model.p95();
    const backlog = this.load.market(m).backlog;
    const batchesAhead = Math.ceil((backlog + 1) / (this.cfg.maxBatch * (this.cfg.marketParallel ?? 1))); // this market's own FIFO
    const globalBatches = Math.ceil(this.load.totalBacklog() / this.cfg.maxBatch);
    const contention = Math.max(1, globalBatches / Math.max(1, this.cfg.slots)); // more ready batches than slots => everyone waits
    const rate = this.globalCapacityFps(); // the network ceiling also bounds how fast any backlog can drain
    const drainMs = ((this.load.totalBacklog() + 1) / Math.max(rate, 0.01)) * 1000;
    return Math.max(batchesAhead * L * contention, Math.min(drainMs, 10 * L)) + this.cfg.marginMs;
  }

  admit(market: string, nowMs: number, cutoffMs: number): Decision {
    const remaining = cutoffMs - nowMs;
    const eta = this.etaMs(market);
    const lead = this.cfg.mode === 'fixed' ? this.cfg.fixedLeadMs : Math.max(this.cfg.minLeadMs, eta);
    let d: Decision;
    if (this.cfg.mode === 'fixed' && remaining <= this.cfg.fixedLeadMs)
      d = { ok: false, reason: 'SOFT_CLOSE', etaMs: eta, leadMs: lead };
    else if (this.cfg.mode === 'dynamic' && remaining <= lead)
      d = { ok: false, reason: eta > remaining ? 'CUTOFF_UNREACHABLE' : 'SOFT_CLOSE', etaMs: eta, leadMs: lead };
    else if (eta > remaining)
      d = { ok: false, reason: 'CUTOFF_UNREACHABLE', etaMs: eta, leadMs: lead }; // even a fixed window never admits a fill we expect to miss the cutoff
    else if (
      (this.load.market(market).backlog / Math.max(this.perMarketCapacityFps(), 0.01)) * 1000 >
      this.cfg.maxQueueDelayMs
    )
      d = { ok: false, reason: 'CONGESTED', etaMs: eta, leadMs: lead };
    else d = { ok: true, etaMs: eta, leadMs: lead };
    if (d.ok) this.admitted++;
    else this.rejected[d.reason]!++;
    return d;
  }
}
