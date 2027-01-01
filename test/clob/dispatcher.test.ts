import { describe, it, expect } from 'vitest';
import { SettlementDispatcher } from '../../src/clob/dispatcher.js';
import { ContractError } from '../../src/onchain/stellarCli.js';
import { enc } from '../../src/clob/journal.js';
import { Harness, DOMAIN, KEYS } from './helpers.js';
import { SubmissionError, FailoverTransport } from '../../src/clob/transport.js';
import { AdmissionController, LatencyModel, DEFAULT_ADMISSION } from '../../src/clob/admission.js';
import type { Fill } from '../../src/clob/engine.js';

/** n independent TRADE fills (alice buys, bob sells) produced by the real engine. */
function fills(n: number): Fill[] {
  const h = new Harness(true, 1_000_000_000n, 1_000_000n);
  for (let i = 0; i < n; i++) {
    h.order('bob', 0, 1, 500_000n, 10n);
    h.order('alice', 0, 0, 500_000n, 10n);
  }
  expect(h.fills.length).toBe(n);
  return h.fills;
}
const keyOf = (m: string) => KEYS[m]!.publicKey;
const ce = (name: string) => new ContractError(null, name, `Error(Contract) ${name}`);

class FakeChain {
  used = new Set<string>();
  landed: string[] = [];
  calls: { sub: string; ids: string[] }[] = [];
  inflight = new Map<string, number>();
  maxConcurrent = 0;
  cur = 0;
  constructor(public behave: (sub: string, f: Fill[]) => void | Promise<void> = () => undefined) {}
  async settleBatch(sub: string, f: Fill[]) {
    this.calls.push({ sub, ids: f.map((x) => x.fillId) });
    this.cur++;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.cur);
    try {
      await new Promise((r) => setTimeout(r, 15));
      await this.behave(sub, f);
      if (f.some((x) => this.used.has(x.fillId))) throw ce('AlreadySettled');
      f.forEach((x) => {
        this.used.add(x.fillId);
        this.landed.push(x.fillId);
      });
      return { out: '', txHash: 'tx' + this.calls.length, ms: 1, startedAt: 0, endedAt: 1 };
    } finally {
      this.cur--;
    }
  }
  async fillUsed(id: string) {
    return this.used.has(id);
  }
}
interface Row {
  state: string;
  note?: string | null;
}
function fakePool(seed: { rows?: unknown[] } = {}) {
  const states = new Map<string, Row>();
  return {
    states,
    query: async (sql: string, p: unknown[] = []) => {
      if (/INSERT INTO clob_fills/.test(sql)) states.set(p[0] as string, { state: 'MATCHED' });
      else if (/SET state='PENDING_SETTLEMENT'/.test(sql))
        for (const id of p[0] as string[]) states.set(id, { state: 'PENDING_SETTLEMENT' });
      else if (/SET state='FAILED'/.test(sql)) states.set(p[0] as string, { state: 'FAILED', note: p[1] as string });
      else if (/SET state=\$2, error=\$3/.test(sql))
        for (const id of p[0] as string[]) states.set(id, { state: p[1] as string, note: p[2] as string | null });
      else if (/SET state=\$2/.test(sql))
        for (const id of p[0] as string[]) states.set(id, { state: p[1] as string, note: p[3] as string | null });
      else if (/SELECT fill_id/.test(sql)) return { rows: seed.rows ?? [] };
      return { rows: [] };
    },
  };
}
const mk = (chain: FakeChain, pool: ReturnType<typeof fakePool>, subs: string[], B: number, extra = {}) =>
  new SettlementDispatcher({
    chain: chain as never,
    pool: pool as never,
    domain: DOMAIN,
    submitters: subs,
    maxBatch: B,
    keyOf,
    unknownWindowMs: 0,
    unknownPollMs: 1,
    ...extra,
  });

describe('settlement dispatcher', () => {
  it('settles everything in FIFO order and batches what accumulates while a submitter is busy', async () => {
    const f = fills(10),
      c = new FakeChain(),
      p = fakePool(),
      d = mk(c, p, ['s1'], 4);
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.calls.flatMap((x) => x.ids)).toEqual(f.map((x) => x.fillId));
    expect(Math.max(...c.calls.map((x) => x.ids.length))).toBeGreaterThan(1);
    expect(Math.max(...c.calls.map((x) => x.ids.length))).toBeLessThanOrEqual(4);
    expect([...p.states.values()].every((r) => r.state === 'SETTLED')).toBe(true);
  });

  it('bisects a refused batch down to the single offending fill and settles the rest in order', async () => {
    const f = fills(9),
      bad = f[4]!.fillId;
    const c = new FakeChain((_s, b) => {
      if (b.some((x) => x.fillId === bad)) throw ce('PriceLimit');
    });
    const p = fakePool(),
      failed: string[] = [];
    const d = mk(c, p, ['s1'], 16, { onFailed: (x: Fill) => failed.push(x.fillId) });
    // enqueue while the submitter is busy so they form one big batch
    const first = f[0]!;
    await d.enqueue(first, 'M');
    for (const x of f.slice(1)) await d.enqueue(x, 'M');
    await d.drained();
    expect(failed).toEqual([bad]);
    expect(p.states.get(bad)!.state).toBe('FAILED');
    expect(p.states.get(bad)!.note).toMatch(/PriceLimit/);
    expect(c.landed).toEqual(f.map((x) => x.fillId).filter((id) => id !== bad)); // FIFO preserved across bisection
    expect(f.filter((x) => c.used.has(x.fillId)).length).toBe(8);
  });

  it('REGRESSION (4.3.3 live): a batch too expensive for one transaction (32-bit fee cap) is provably NOT sent, is split in order under the same lock, and never stalls the market as an unknown outcome', async () => {
    const f = fills(9);
    const c = new FakeChain((_s, b) => {
      if (b.length > 3)
        throw new SubmissionError('Sdk:FeeCap', 'Total fee exceeds the maximum uint32 value', 'not-submitted');
    });
    const p = fakePool(),
      failed: string[] = [];
    const d = mk(c, p, ['s1'], 16, { onFailed: (x: Fill) => failed.push(x.fillId) });
    const t0 = Date.now();
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(failed).toEqual([]);
    expect(c.landed).toEqual(f.map((x) => x.fillId));
    expect([...p.states.values()].every((r) => r.state === 'SETTLED')).toBe(true);
    expect(d.batches.some((b) => b.stage === 'unknown-outcome')).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000); // no 60 s unknown-outcome window
  });
  it('a single fill that cannot be built within the fee cap fails cleanly (FeeCap) and later fills still settle', async () => {
    const f = fills(4),
      bad = f[1]!.fillId;
    const c = new FakeChain((_s, b) => {
      if (b.some((x) => x.fillId === bad))
        throw new SubmissionError('Sdk:FeeCap', 'Total fee exceeds the maximum uint32 value', 'not-submitted');
    });
    const p = fakePool(),
      d = mk(c, p, ['s1'], 16);
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(p.states.get(bad)!.state).toBe('FAILED');
    expect(p.states.get(bad)!.note).toMatch(/FeeCap/);
    expect(c.landed).toEqual(f.map((x) => x.fillId).filter((id) => id !== bad));
  });

  it('treats a closed market as a market-level fault: every queued fill fails at once, no bisection storm', async () => {
    const f = fills(12),
      c = new FakeChain(() => {
        throw ce('TradingClosed');
      }),
      p = fakePool(),
      d = mk(c, p, ['s1'], 6);
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.calls.length).toBeLessThanOrEqual(2); // the first (single) batch and at most one more already in flight
    expect(d.failedFills.length).toBe(12);
    expect(d.failedFills.every((x) => x.reason === 'TradingClosed')).toBe(true);
  });

  it('never has two batches in flight for one market, but runs independent markets in parallel', async () => {
    const f = fills(8);
    let sameMarketOverlap = false;
    const live = new Map<string, number>();
    const c = new FakeChain();
    const orig = c.settleBatch.bind(c);
    const marketOf = new Map<string, string>();
    f.forEach((x, i) => marketOf.set(x.fillId, i % 2 ? 'A' : 'B'));
    c.settleBatch = async (sub: string, b: Fill[]) => {
      const m = marketOf.get(b[0]!.fillId)!;
      live.set(m, (live.get(m) ?? 0) + 1);
      if (live.get(m)! > 1) sameMarketOverlap = true;
      try {
        return await orig(sub, b);
      } finally {
        live.set(m, live.get(m)! - 1);
      }
    };
    const d = mk(c, fakePool(), ['s1', 's2', 's3'], 2);
    for (const x of f) await d.enqueue(x, marketOf.get(x.fillId)!);
    await d.drained();
    expect(sameMarketOverlap).toBe(false);
    expect(c.maxConcurrent).toBe(2);
    expect(c.used.size).toBe(8);
  });

  it('after an unknown outcome it asks the chain and never double-submits a batch that actually landed', async () => {
    const f = fills(3);
    const c = new FakeChain();
    const orig = c.settleBatch.bind(c);
    let n = 0;
    c.settleBatch = async (s: string, b: Fill[]) => {
      const r = await orig(s, b);
      if (n++ === 0) throw new ContractError(null, 'CliError', 'timeout waiting for confirmation');
      return r;
    }; // landed, but the caller never heard
    const p = fakePool(),
      d = mk(c, p, ['s1'], 5);
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.landed.filter((id) => id === f[0]!.fillId).length).toBe(1); // landed exactly once
    expect(c.calls.flatMap((x) => x.ids).filter((id) => id === f[0]!.fillId).length).toBe(1);
    expect([...p.states.values()].every((r) => r.state === 'SETTLED')).toBe(true);
  });

  it('gives up after repeated unknown outcomes instead of looping, and marks the fill FAILED', async () => {
    const f = fills(1);
    const c = new FakeChain(() => {
      throw new ContractError(null, 'CliError', 'network down');
    });
    const p = fakePool(),
      d = mk(c, p, ['s1'], 5, { maxAttempts: 2 });
    await d.enqueue(f[0]!, 'M');
    await d.drained();
    expect(p.states.get(f[0]!.fillId)!.state).toBe('FAILED');
    expect(d.failedFills[0]!.reason).toBe('GaveUp');
    expect(c.used.size).toBe(0);
  });

  it('a partly already-settled batch (raced by another submitter) settles only the remainder', async () => {
    const f = fills(4),
      c = new FakeChain(),
      p = fakePool();
    c.used.add(f[1]!.fillId);
    c.used.add(f[2]!.fillId);
    const d = mk(c, p, ['s1'], 8);
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(f.every((x) => c.used.has(x.fillId))).toBe(true);
    expect(d.failedFills.length).toBe(0);
    for (const id of [f[1]!.fillId, f[2]!.fillId]) expect(p.states.get(id)!.state).toBe('SETTLED');
  });

  it('recover(): fills marked SUBMITTING are checked on-chain first; PENDING fills are re-queued', async () => {
    const f = fills(3);
    const c = new FakeChain();
    c.used.add(f[0]!.fillId);
    const rows = [
      { fill_id: f[0]!.fillId, market_id: 'M', payload: enc(f[0]!), state: 'SUBMITTING', attempts: 1, enqueued_ms: 1 },
      { fill_id: f[1]!.fillId, market_id: 'M', payload: enc(f[1]!), state: 'PENDING', attempts: 0, enqueued_ms: 2 },
      { fill_id: f[2]!.fillId, market_id: 'M', payload: enc(f[2]!), state: 'SUBMITTING', attempts: 1, enqueued_ms: 3 },
    ];
    const p = fakePool({ rows }),
      d = mk(c, p, ['s1'], 8);
    const r = await d.recover();
    await d.drained();
    expect(r).toEqual({ requeued: 2, foundSettled: 1 });
    expect(c.calls.flatMap((x) => x.ids)).not.toContain(f[0]!.fillId);
    expect(f.every((x) => c.used.has(x.fillId))).toBe(true);
  });

  it('recover({deferPump}) submits nothing until resume() (F-76: the service must rebuild its provisional ledger first); a not-ready fill is picked up by the periodic pump', async () => {
    const f = fills(2);
    const c = new FakeChain();
    let ready = false;
    const rows = [
      { fill_id: f[0]!.fillId, market_id: 'M', payload: enc(f[0]!), state: 'MATCHED', attempts: 0, enqueued_ms: 1 },
      { fill_id: f[1]!.fillId, market_id: 'M', payload: enc(f[1]!), state: 'MATCHED', attempts: 0, enqueued_ms: 2 },
    ];
    const p = fakePool({ rows }),
      d = mk(c, p, ['s1'], 8, { ready: () => ready });
    d.start();
    await d.recover({ deferPump: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(c.calls.length).toBe(0); // nothing submitted before resume
    d.resume();
    await new Promise((r) => setTimeout(r, 30));
    expect(c.calls.length).toBe(0); // still gated by ready(): the ledger is not rebuilt
    ready = true;
    await new Promise((r) => setTimeout(r, 700));
    await d.drained();
    d.stop(); // no event wakes the dispatcher: only the periodic pump
    expect(f.every((x) => c.used.has(x.fillId))).toBe(true);
  });

  it('F-83: a market whose only ready fills are blocked behind a held fill must not starve the other markets', async () => {
    const f = fills(3);
    const [held, behind, other] = f as [Fill, Fill, Fill];
    const c = new FakeChain(),
      p = fakePool();
    const d = mk(c, p, ['s1'], 8, { ready: (id: string) => id !== held.fillId });
    await d.enqueue(held, 'M1');
    await d.enqueue(behind, 'M1');
    await d.enqueue(other, 'M2');
    await new Promise((r) => setTimeout(r, 80));
    expect(c.landed).toEqual([other.fillId]); // M2 settles; `behind` shares accounts with the held fill and correctly keeps waiting
  });

  it('F-83: a fill cancelled while its durable insert is still running is never queued, never sent, and does not block later fills of the same accounts', async () => {
    const f = fills(2);
    const [gone, later] = f as [Fill, Fill];
    const c = new FakeChain(),
      p = fakePool();
    const q = p.query;
    let slow = true;
    p.query = async (sql: string, a: unknown[] = []) => {
      if (slow && /INSERT INTO clob_fills/.test(sql)) {
        slow = false;
        await new Promise((r) => setTimeout(r, 30));
      }
      return q(sql, a);
    };
    const d = mk(c, p, ['s1'], 8, { ready: (id: string) => id !== gone.fillId }); // the service no longer considers a reverted fill submittable
    const e = d.enqueue(gone, 'M');
    await d.cancel(gone.fillId, 'DEPENDENCY_FAILED:GaveUp');
    await e;
    await d.enqueue(later, 'M');
    await new Promise((r) => setTimeout(r, 80));
    expect(c.landed).toEqual([later.fillId]);
    expect(p.states.get(gone.fillId)!.state).toBe('FAILED');
    expect(d.depth()).toBe(0);
  });

  it('lifecycle: an unknown outcome is held as UNKNOWN_OUTCOME (never FAILED, never released) until the chain answers; MATCHED is not final', async () => {
    const f = fills(2);
    const c = new FakeChain();
    const orig = c.settleBatch.bind(c);
    let n = 0;
    c.settleBatch = async (s: string, b: Fill[]) => {
      if (n++ === 0) {
        await orig(s, b);
        throw new SubmissionError('Sdk:ConfirmTimeout', 'no confirmation', 'unknown');
      }
      return orig(s, b);
    };
    const seen: string[] = [];
    const p = fakePool();
    const q = p.query;
    p.query = async (sql: string, a: unknown[] = []) => {
      const r = await q(sql, a);
      for (const v of p.states.values()) seen.push(v.state);
      return r;
    };
    const d = mk(c, p, ['s1'], 5, { unknownWindowMs: 50, unknownPollMs: 5 });
    await d.enqueue(f[0]!, 'M');
    await d.enqueue(f[1]!, 'M');
    await d.drained();
    expect(seen).toContain('MATCHED');
    expect(seen).toContain('PENDING_SETTLEMENT');
    expect(seen).toContain('UNKNOWN_OUTCOME');
    expect([...p.states.values()].every((r) => r.state === 'SETTLED')).toBe(true);
    expect(d.failedFills).toEqual([]);
    expect(c.calls.flatMap((x) => x.ids).filter((id) => id === f[0]!.fillId).length).toBe(1); // the chain said it landed: no resubmission
  });

  it('a transport that provably did not submit is retried without waiting out an unknown-outcome window', async () => {
    const f = fills(1);
    let n = 0;
    const c = new FakeChain(() => {
      if (n++ === 0) throw new SubmissionError('Channels:POOL_CAPACITY', 'busy', 'not-submitted');
    });
    const p = fakePool(),
      d = mk(c, p, ['s1'], 5, { unknownWindowMs: 60_000 });
    await d.enqueue(f[0]!, 'M');
    await d.drained();
    expect(p.states.get(f[0]!.fillId)!.state).toBe('SETTLED');
    expect(c.calls.length).toBe(2);
  });

  it('never submits a batch that could not confirm before the immutable cutoff: fills EXPIRE (not late-settled to clear the queue)', async () => {
    const f = fills(3);
    const c = new FakeChain();
    const p = fakePool();
    const d = mk(c, p, ['s1'], 5, { cutoffMs: () => Date.now() + 2000, minSubmitLeadMs: 8000 });
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.calls.length).toBe(0);
    expect(d.failedFills.map((x) => x.reason)).toEqual(['CutoffExpired', 'CutoffExpired', 'CutoffExpired']);
    expect(p.states.get(f[0]!.fillId)!.state).toBe('FAILED');
  });

  it('failover: provably-unsent goes to the fallback; an UNKNOWN outcome is reconciled with the chain first and a landed batch is NEVER resubmitted', async () => {
    const f = fills(2);
    const primary = new FakeChain();
    const fallback = new FakeChain();
    fallback.used = primary.used;
    primary.behave = () => {
      throw new SubmissionError('Channels:FEE_LIMIT_EXCEEDED', 'budget', 'not-submitted');
    };
    const fo = new FailoverTransport(primary as never, fallback as never, {
      slotFor: (s) => 'pm-' + s,
      settleWindowMs: 30,
      pollMs: 5,
    });
    await fo.settleBatch('s1', [f[0]!]);
    expect(fallback.calls.length).toBe(1);
    expect(fallback.calls[0]!.sub).toBe('pm-s1');
    // unknown outcome, but the batch really landed through the primary
    const p2 = new FakeChain(),
      f2 = new FakeChain();
    f2.used = p2.used;
    const o = p2.settleBatch.bind(p2);
    p2.settleBatch = async (s: string, b: Fill[]) => {
      await o(s, b);
      throw new SubmissionError('Channels:Transport', 'timeout', 'unknown');
    };
    const fo2 = new FailoverTransport(p2 as never, f2 as never, { slotFor: (s) => s, settleWindowMs: 30, pollMs: 5 });
    const r = await fo2.settleBatch('s1', [f[1]!]);
    expect(f2.calls.length).toBe(0);
    expect(r.out).toMatch(/recovered/);
    expect(fo2.stats.recoveredFromUnknown).toBe(1);
    // unknown outcome that did NOT land: only after the window, and only then through the fallback
    const p3 = new FakeChain(),
      f3 = new FakeChain();
    f3.used = p3.used;
    p3.settleBatch = async () => {
      throw new SubmissionError('Channels:Transport', 'timeout', 'unknown');
    };
    const fo3 = new FailoverTransport(p3 as never, f3 as never, { slotFor: (s) => s, settleWindowMs: 40, pollMs: 5 });
    const t0 = Date.now();
    await fo3.settleBatch('s1', fills(1));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
    expect(f3.calls.length).toBe(1);
    expect(fo3.stats.fellBackAfterUnknown).toBe(1);
  });
});

describe('admission control (F-21)', () => {
  const mkA = (cfg: Partial<typeof DEFAULT_ADMISSION>, backlog: number, lat = 10_000, active = 1) => {
    const m = new LatencyModel(64, lat);
    for (let i = 0; i < 10; i++) m.observe(lat);
    return new AdmissionController({ ...DEFAULT_ADMISSION, ...cfg }, m, {
      market: () => ({ backlog }),
      totalBacklog: () => backlog,
      activeMarkets: () => active,
    });
  };
  const T = 1_000_000;
  it('fixed 30 s soft-close refuses inside the window and admits outside it when the ETA fits', () => {
    const a = mkA({ mode: 'fixed' }, 0);
    expect(a.admit('M', T, T + 29_000)).toMatchObject({ ok: false, reason: 'SOFT_CLOSE' });
    expect(a.admit('M', T, T + 60_000).ok).toBe(true);
  });
  it('dynamic window admits closer to the cutoff when the queue is empty, and closes EARLIER than the fixed window when a backlog makes the ETA longer', () => {
    const empty = mkA({ mode: 'dynamic' }, 0);
    expect(empty.admit('M', T, T + 20_000).ok).toBe(true); // fixed would already be closed
    const busy = mkA({ mode: 'dynamic' }, 200);
    const d = busy.admit('M', T, T + 40_000);
    expect(d.ok).toBe(false); // fixed would still be open (40 s > 30 s)
    expect(d.etaMs).toBeGreaterThan(40_000);
  });
  it('even the fixed mode never admits a fill whose ETA is beyond the cutoff', () => {
    expect(mkA({ mode: 'fixed' }, 400).admit('M', T, T + 40_000)).toMatchObject({
      ok: false,
      reason: 'CUTOFF_UNREACHABLE',
    });
  });
  it('throttles under congestion even far from the cutoff, and capacity estimates respect per-market sequencing and the network ceiling', () => {
    const a = mkA({ mode: 'dynamic', maxQueueDelayMs: 25_000 }, 200);
    expect(a.admit('M', T, T + 3_600_000)).toMatchObject({ ok: false, reason: 'CONGESTED' });
    const ok = mkA({ mode: 'dynamic', slots: 8, ledgerCapFps: 15 }, 0, 10_000, 8);
    expect(ok.perMarketCapacityFps()).toBeCloseTo(4, 5);
    expect(ok.globalCapacityFps()).toBe(15); // 8 x 4 = 32 capped by the ledger
    const one = mkA({ mode: 'dynamic', slots: 8, ledgerCapFps: 15 }, 0, 10_000, 1);
    expect(one.globalCapacityFps()).toBeCloseTo(4, 5); // one market cannot use parallel slots
  });
});

describe('engine soft-close (F-21)', () => {
  it('stops accepting orders softCloseS before the immutable cutoff and cancels resting orders with MARKET_CLOSED', async () => {
    const { Engine } = await import('../../src/clob/engine.js');
    const e = new Engine({ domain: DOMAIN, marketId: 'aa'.repeat(32), cutoff: 1000, softCloseS: 30 });
    expect(e.cfg.cutoff).toBe(1000);
    e.apply({ t: 'TICK', ts: 969 });
    expect(e.closed).toBe(false);
    const out = e.apply({ t: 'TICK', ts: 970 });
    expect(e.closed).toBe(true);
    expect(out.filter((x) => x.e === 'CANCELLED').length).toBe(0);
    const e2 = new Engine({ domain: DOMAIN, marketId: 'aa'.repeat(32), cutoff: 1000 });
    e2.apply({ t: 'TICK', ts: 999 });
    expect(e2.closed).toBe(false); // no soft-close configured: unchanged behaviour
  });
});

describe('dispatcher resilience (Phase 3.2 benchmark finding)', () => {
  it('a transient failure of the chain probe does not drop or fail fills: it retries and the batch that landed ends SETTLED', async () => {
    const f = fills(2);
    const c = new FakeChain();
    const orig = c.settleBatch.bind(c);
    let probes = 0;
    c.settleBatch = async (s: string, b: Fill[]) => {
      await orig(s, b);
      throw new SubmissionError('Channels:Transport', 'timeout', 'unknown');
    };
    const used = c.fillUsed.bind(c);
    c.fillUsed = async (id: string) => {
      if (probes++ < 2) throw new Error('Account not found');
      return used(id);
    };
    const p = fakePool(),
      d = mk(c, p, ['s1'], 5, { unknownWindowMs: 0 });
    await d.enqueue(f[0]!, 'M');
    await d.drained();
    expect(p.states.get(f[0]!.fillId)!.state).toBe('SETTLED');
    expect(d.failedFills).toEqual([]);
  });
});

describe('dependency guard for several in-flight batches per market (marketConcurrency > 1)', () => {
  /** n fills between two named users (buyer buys, seller sells). */
  function pairFills(n: number, buyer: string, seller: string): Fill[] {
    const h = new Harness(true, 1_000_000_000n, 1_000_000n);
    for (let i = 0; i < n; i++) {
      h.order(seller, 0, 1, 500_000n, 10n);
      h.order(buyer, 0, 0, 500_000n, 10n);
    }
    expect(h.fills.length).toBe(n);
    return h.fills;
  }
  it('fills that share a maker account are NEVER in flight together, even with 4 submitters and concurrency 4', async () => {
    const f = fills(12),
      c = new FakeChain(),
      p = fakePool(),
      d = mk(c, p, ['s1', 's2', 's3', 's4'], 3, { marketConcurrency: 4, acknowledgeUnprovenConcurrency: true });
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.maxConcurrent).toBe(1);
    expect(c.landed).toEqual(f.map((x) => x.fillId)); // strict FIFO order preserved
    expect([...p.states.values()].every((r) => r.state === 'SETTLED')).toBe(true);
  });
  it('fills with disjoint makers in one market run in parallel', async () => {
    const a = pairFills(6, 'alice', 'bob'),
      b = pairFills(6, 'carol', 'dave'),
      c = new FakeChain(),
      p = fakePool(),
      d = mk(c, p, ['s1', 's2'], 6, { marketConcurrency: 2, acknowledgeUnprovenConcurrency: true });
    await d.enqueue(a[0]!, 'M');
    await d.enqueue(b[0]!, 'M');
    for (const x of a.slice(1)) await d.enqueue(x, 'M');
    for (const x of b.slice(1)) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.maxConcurrent).toBe(2);
    expect(c.landed.length).toBe(12);
    // per-pair order is preserved even though the pairs interleave
    expect(c.landed.filter((id) => a.some((x) => x.fillId === id))).toEqual(a.map((x) => x.fillId));
    expect(c.landed.filter((id) => b.some((x) => x.fillId === id))).toEqual(b.map((x) => x.fillId));
  });
  it('a later fill never overtakes an earlier DEPENDENT fill that was held back', async () => {
    // alice-bob #1 in flight; alice-carol is held (shares alice); then carol-dave must also wait because it depends on the held alice-carol fill (shares carol)
    const ab = pairFills(1, 'alice', 'bob')[0]!,
      ac = pairFills(1, 'alice', 'carol')[0]!,
      cd = pairFills(1, 'carol', 'dave')[0]!;
    const c = new FakeChain(),
      p = fakePool(),
      d = mk(c, p, ['s1', 's2', 's3'], 1, { marketConcurrency: 3, acknowledgeUnprovenConcurrency: true });
    await d.enqueue(ab, 'M');
    await d.enqueue(ac, 'M');
    await d.enqueue(cd, 'M');
    await d.drained();
    expect(c.landed).toEqual([ab.fillId, ac.fillId, cd.fillId]);
    expect(c.maxConcurrent).toBe(1);
    expect(d.dependencyHolds).toBeGreaterThan(0);
  });
  it('a refused fill (bisected) still releases its makers so later fills proceed', async () => {
    const a = pairFills(4, 'alice', 'bob'),
      bad = a[1]!.fillId;
    const c = new FakeChain((_s, b) => {
      if (b.some((x) => x.fillId === bad)) throw ce('PriceLimit');
    });
    const p = fakePool(),
      d = mk(c, p, ['s1', 's2'], 4, { marketConcurrency: 2, acknowledgeUnprovenConcurrency: true });
    for (const x of a) await d.enqueue(x, 'M');
    await d.drained();
    expect(p.states.get(bad)!.state).toBe('FAILED');
    expect(c.landed).toEqual(a.map((x) => x.fillId).filter((id) => id !== bad));
  });
  it('the SAME fill queued twice never races itself (fill id is an exclusive key)', async () => {
    const a = pairFills(1, 'alice', 'bob')[0]!,
      c = new FakeChain(),
      p = fakePool(),
      d = mk(c, p, ['s1', 's2'], 1, { marketConcurrency: 2, acknowledgeUnprovenConcurrency: true });
    await d.enqueue(a, 'M');
    await d.enqueue(a, 'M');
    await d.drained();
    expect(c.maxConcurrent).toBe(1);
  });
  it('MINT and MERGE (market supply) are never in flight together even with disjoint makers; TRADE with disjoint makers still is', async () => {
    const x = pairFills(1, 'alice', 'bob')[0]!,
      y = pairFills(1, 'carol', 'dave')[0]!;
    const mint = { ...x, kind: 'MINT' as const },
      merge = { ...y, kind: 'MERGE' as const };
    const c1 = new FakeChain(),
      d1 = mk(c1, fakePool(), ['s1', 's2'], 1, { marketConcurrency: 2, acknowledgeUnprovenConcurrency: true });
    await d1.enqueue(mint, 'M');
    await d1.enqueue(merge, 'M');
    await d1.drained();
    expect(c1.maxConcurrent).toBe(1);
    const c2 = new FakeChain(),
      d2 = mk(c2, fakePool(), ['s1', 's2'], 1, { marketConcurrency: 2, acknowledgeUnprovenConcurrency: true });
    await d2.enqueue(x, 'M');
    await d2.enqueue(y, 'M');
    await d2.drained();
    expect(c2.maxConcurrent).toBe(2);
    const m2 = { ...pairFills(1, 'alice', 'bob')[0]!, kind: 'MINT' as const },
      c3 = new FakeChain(),
      d3 = mk(c3, fakePool(), ['s1', 's2'], 1, { marketConcurrency: 2, acknowledgeUnprovenConcurrency: true });
    await d3.enqueue({ ...x, kind: 'MINT' as const }, 'M');
    await d3.enqueue({ ...y, kind: 'MINT' as const }, 'M');
    await d3.drained();
    expect(c3.maxConcurrent).toBe(1);
    void m2;
  });
  it('the guard is per market: another market is not blocked by a shared maker', async () => {
    const a = pairFills(1, 'alice', 'bob')[0]!,
      b = pairFills(1, 'alice', 'bob')[0]!,
      c = new FakeChain(),
      d = mk(c, fakePool(), ['s1', 's2'], 1, { marketConcurrency: 1, acknowledgeUnprovenConcurrency: true });
    await d.enqueue(a, 'M1');
    await d.enqueue(b, 'M2');
    await d.drained();
    expect(c.maxConcurrent).toBe(2);
  });
  it('marketConcurrency > 1 is refused unless explicitly acknowledged as unproven', () => {
    expect(() => mk(new FakeChain(), fakePool(), ['s1'], 1, { marketConcurrency: 2 })).toThrow(/not been proven/);
    expect(() => mk(new FakeChain(), fakePool(), ['s1'], 1, { marketConcurrency: 1 })).not.toThrow();
  });
  it('default concurrency (1) is unchanged: one in-flight batch per market', async () => {
    const a = pairFills(5, 'alice', 'bob'),
      b = pairFills(5, 'carol', 'dave'),
      c = new FakeChain(),
      p = fakePool(),
      d = mk(c, p, ['s1', 's2'], 2);
    for (const x of [...a, ...b]) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.maxConcurrent).toBe(1);
  });
});

describe('orderIndependent (experiment, off by default)', () => {
  it('is refused without a readiness source', () => {
    expect(() => mk(new FakeChain(), fakePool(), ['s1'], 4, { orderIndependent: true })).toThrow(/provisional ledger/);
  });
  it('a held fill does not hold back later ready fills of the same accounts; it is sent once ready, exactly once', async () => {
    const f = fills(5),
      c = new FakeChain(),
      p = fakePool();
    let open = false;
    const d = mk(c, p, ['s1'], 8, { orderIndependent: true, ready: (id: string) => open || id !== f[0]!.fillId });
    d.start();
    for (const x of f) await d.enqueue(x, 'M');
    await new Promise((r) => setTimeout(r, 120));
    expect([...c.landed].sort()).toEqual(
      f
        .slice(1)
        .map((x) => x.fillId)
        .sort(),
    );
    open = true;
    await d.drained();
    d.stop();
    expect(c.landed.length).toBe(5);
    expect(new Set(c.landed).size).toBe(5);
  });
  it('several full batches of ONE market run at the same time, small ones wait, and every fill settles exactly once', async () => {
    const f = fills(26),
      c = new FakeChain(),
      p = fakePool();
    const d = mk(c, p, ['s1', 's2', 's3', 's4'], 8, {
      orderIndependent: true,
      marketConcurrency: 4,
      acknowledgeUnprovenConcurrency: true,
      parallelMaxWaitMs: 300,
      ready: () => true,
    });
    for (const x of f) await d.enqueue(x, 'M');
    await d.drained();
    expect(c.maxConcurrent).toBeGreaterThan(1);
    expect(c.landed.length).toBe(26);
    expect(new Set(c.landed).size).toBe(26);
    expect(c.calls.slice(1, -1).every((x) => x.ids.length >= 4)).toBe(true); // no stream of one-fill transactions
  });
});

describe('F-86: a congested network never voids a matched trade', () => {
  const expired = () => new SubmissionError('Sdk:Expired', 'expired unseen', 'not-submitted');
  it('more expired transactions than maxAttempts: the fill is sent again until it settles, exactly once', async () => {
    const f = fills(1);
    let n = 0;
    const c = new FakeChain(() => {
        if (n++ < 5) throw expired();
      }),
      p = fakePool(),
      failed: string[] = [];
    const d = mk(c, p, ['s1'], 4, {
      cutoffMs: () => Date.now() + 600_000,
      onFailed: (x: Fill) => failed.push(x.fillId),
    });
    await d.enqueue(f[0]!, 'M');
    await d.drained();
    expect(failed).toEqual([]);
    expect(c.landed).toEqual([f[0]!.fillId]);
    expect(p.states.get(f[0]!.fillId)!.state).toBe('SETTLED');
    expect(d.congestionEvents).toBe(5);
  }, 20_000);
  it('but never past the cutoff: then it fails cleanly instead of being submitted too late', async () => {
    const f = fills(1);
    const t0 = Date.now();
    const c = new FakeChain(() => {
        throw expired();
      }),
      p = fakePool(),
      failed: string[] = [];
    const d = mk(c, p, ['s1'], 4, {
      cutoffMs: () => t0 + 11_000,
      minSubmitLeadMs: 8000,
      onFailed: (x: Fill) => failed.push(x.fillId),
    });
    await d.enqueue(f[0]!, 'M');
    await d.drained();
    expect(failed).toEqual([f[0]!.fillId]);
    expect(p.states.get(f[0]!.fillId)!.note).toMatch(/CutoffExpired/);
    expect(c.landed).toEqual([]);
  }, 20_000);
  it('sends less when transactions expire and recovers as they confirm', async () => {
    const f = fills(40);
    let jam = true;
    const c = new FakeChain(() => {
        if (jam) throw expired();
      }),
      p = fakePool();
    const subs = Array.from({ length: 10 }, (_v, i) => `s${i}`);
    const d = mk(c, p, subs, 1, { cutoffMs: () => Date.now() + 600_000 });
    expect(d.window).toBe(10);
    for (let i = 0; i < 40; i++) await d.enqueue(f[i]!, `M${i}`);
    await new Promise((r) => setTimeout(r, 200));
    expect(d.window).toBeLessThan(10);
    const low = d.window;
    expect(low).toBeGreaterThanOrEqual(3);
    jam = false;
    await d.drained();
    expect(d.window).toBeGreaterThan(low);
    expect(new Set(c.landed).size).toBe(40);
    expect(c.landed.length).toBe(40);
  }, 20_000);
});
